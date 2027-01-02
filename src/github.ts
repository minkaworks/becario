import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Mention } from "./store.ts";
import { type Approval, approvedRemarks, canWrite, type Change, type Remark, visibleText } from "./policy.ts";

const API = "https://api.github.com";
type Json = any;
export type Comment = { id: number; number: number; by: string; bot: boolean; at: string; body: string };

/** Permiso para clonar repos privados. Entra en la VM, así que solo lee, nombra cada repo y se revoca apenas se usa. */
export type Lease = { token: string; revoke(): Promise<void> };
export type Access = (only?: string[]) => Promise<Lease>;

export type Auth = {
  token(repo: string): Promise<string>;
  /** Para leer `repo`, o solo los que diga `only`, de la misma cuenta. */
  lease?(repo: string, only?: string[]): Promise<Lease>;
  /** Para leer el CI. Va aparte: si la App no tiene esos permisos, GitHub niega el token entero. */
  checks?(repo: string): Promise<string>;
  /** Repos donde está instalada, solo en las cuentas permitidas. */
  installed(owners: string[]): Promise<string[]>;
};

/** Token fijo para pruebas locales, o los de la GitHub App (duran una hora y se renuevan solos). */
export function authFrom(env = process.env): Auth {
  if (env.GITHUB_TOKEN) return { token: async () => env.GITHUB_TOKEN!, installed: async () => [] };
  const id = env.GITHUB_APP_ID;
  const file = env.GITHUB_APP_PRIVATE_KEY_FILE;
  const key = file ? readFileSync(file, "utf8") : env.GITHUB_APP_PRIVATE_KEY;
  if (!id || !key) throw new Error("GITHUB_TOKEN is missing, or GITHUB_APP_ID and GITHUB_APP_PRIVATE_KEY_FILE");
  const cache = new Map<string, { token: string; until: number }>();
  const jwt = () => {
    const b64 = (v: object) => Buffer.from(JSON.stringify(v)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const body = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat: now - 60, exp: now + 540, iss: id })}`;
    return `${body}.${createSign("RSA-SHA256").update(body).sign(key.replaceAll("\\n", "\n"), "base64url")}`;
  };
  const cached = async (name: string, make: () => Promise<string>) => {
    const hit = cache.get(name);
    if (hit && hit.until > Date.now()) return hit.token;
    const token = await make();
    cache.set(name, { token, until: Date.now() + 50 * 60_000 });
    return token;
  };
  const issue = async (installation: number, scope: object) =>
    (await request(jwt(), "POST", `/app/installations/${installation}/access_tokens`, scope)).token as string;
  let owner: string | null = null;

  const installation = async (repo: string): Promise<number> => (await request(jwt(), "GET", `/repos/${repo}/installation`)).id;

  return {
    async lease(repo, only = [repo]) {
      const token = await issue(await installation(repo), { repositories: only.map((r) => r.split("/")[1]), permissions: { contents: "read" } });
      return { token, revoke: () => request(token, "DELETE", "/installation/token") };
    },
    checks: (repo) => cached(`checks:${repo}`, async () => issue(await installation(repo), { repositories: [repo.split("/")[1]], permissions: { checks: "read", actions: "read" } })),
    token: (repo) => cached(repo, async () => issue(await installation(repo), {
      repositories: [repo.split("/")[1]],
      permissions: { contents: "write", issues: "write", pull_requests: "write" },
    })),
    async installed(owners) {
      owner ??= ((await request(jwt(), "GET", "/app")).owner.login as string).toLowerCase();
      const allowed = new Set([owner, ...owners]);
      const names: string[] = [];
      for (const i of await request(jwt(), "GET", "/app/installations?per_page=100")) {
        if (i.suspended_at || !allowed.has(i.account.login.toLowerCase())) continue;
        const token = await cached(`installation:${i.id}`, () => issue(i.id, { permissions: { metadata: "read" } }));
        for (let page = 1; ; page++) {
          const { repositories } = await request(token, "GET", `/installation/repositories?per_page=100&page=${page}`);
          names.push(...repositories.filter((r: Json) => !r.archived).map((r: Json) => r.full_name));
          if (repositories.length < 100) break;
        }
      }
      return names;
    },
  };
}

/** Se repite si GitHub falla lo que da igual hacer dos veces: leer, borrar y poner etiquetas. Crear algo no, porque puede haber entrado. */
async function request(token: string, method: string, path: string, body?: object): Promise<Json> {
  for (let left = ["GET", "DELETE", "PUT"].includes(method) || path === "/graphql" ? 2 : 0; ; left--) {
    try {
      return await requestOnce(token, method, path, body);
    } catch (e) {
      if (left === 0 || (e instanceof HttpError && e.status < 500 && e.status !== 429)) throw e;
      await Bun.sleep(retryMs);
    }
  }
}

let retryMs = 2000;
export const setRetryMs = (ms: number) => void (retryMs = ms);

export class HttpError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function requestOnce(token: string, method: string, path: string, body?: object): Promise<Json> {
  const res = await send(token, method, path, body);
  return res.status === 204 ? null : res.json();
}

async function send(token: string, method: string, path: string, body?: object, extra: Record<string, string> = {}): Promise<Response> {
  const res = await fetch(API + path, {
    method,
    headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": "becario", ...extra },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok && res.status !== 304) throw new HttpError(res.status, `GitHub ${method} ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

export type Review = { title: string; branch: string; sha: string; ours: boolean; approval: Approval; remarks: Remark[] };
export type Issue = { number: number; title: string; body: string; note?: string; /** Lo que el bot preguntó antes. */ asked?: string };
/** Encabeza las preguntas del bot, y sirve para volver a encontrarlas. */
export const ASKED = "I need an answer before I can fix this:";

export type Check = { id: number; name: string; actions: boolean };

export class GitHub {
  constructor(private repo: string, private token: (repo: string) => Promise<string>, private reader?: Auth["lease"], private checker?: Auth["checks"]) {}
  private etags = new Map<string, { tag: string; data: Json }>();

  /** Lectura repetida: si no cambió nada, GitHub responde 304 y no descuenta cupo. */
  private async poll(path: string, token = this.token): Promise<Json> {
    const hit = this.etags.get(path);
    const res = await send(await token(this.repo), "GET", path, undefined, hit && { "if-none-match": hit.tag });
    if (res.status === 304) return hit!.data;
    const data = await res.json();
    const tag = res.headers.get("etag");
    if (tag) this.etags.set(path, { tag, data });
    return data;
  }

  async labeled(label: string): Promise<{ number: number; pull: boolean }[]> {
    const list = await this.poll(`/repos/${this.repo}/issues?state=open&labels=${encodeURIComponent(label)}&sort=created&direction=asc&per_page=100`);
    return list.map((i: Json) => ({ number: i.number, pull: Boolean(i.pull_request) }));
  }

  async latestComments(): Promise<Comment[]> {
    const list = await this.poll(`/repos/${this.repo}/issues/comments?sort=created&direction=desc&per_page=100`);
    return list.map((c: Json) => ({ id: c.id, number: Number(c.issue_url.split("/").at(-1)), by: c.user?.login ?? "", bot: c.user?.type !== "User", at: c.updated_at, body: c.body ?? "" }));
  }

  async target(number: number): Promise<{ open: boolean; pull: boolean }> {
    const i = await this.call("GET", `/repos/${this.repo}/issues/${number}`);
    return { open: i.state === "open" && !i.locked, pull: Boolean(i.pull_request) };
  }

  /** 👀: ya lo vi. Si falla, el trabajo sigue igual. */
  async eyes(on: string) {
    await this.call("POST", `/repos/${this.repo}/${on}/reactions`, { content: "eyes" }).catch((e) => console.error("no pude reaccionar:", e.message));
  }

  /** Un archivo de la rama principal, o null si no existe. */
  async file(path: string): Promise<string | null> {
    try {
      const f = await this.poll(`/repos/${this.repo}/contents/${path}`);
      return Buffer.from(f.content, "base64").toString("utf8");
    } catch (e) {
      if (e instanceof HttpError && e.status === 404) return null;
      throw e;
    }
  }

  private async call(method: string, path: string, body?: object) {
    return request(await this.token(this.repo), method, path, body);
  }

  /** Texto y aprobación salen de una sola consulta, para que nadie los cambie entre una y otra. */
  async read(number: number, label: string, mention?: Mention, bot = ""): Promise<{ issue: Issue; approval: Approval; otherPull: string | null }> {
    const [owner, name] = this.repo.split("/");
    const { data, errors } = await this.call("POST", "/graphql", {
      query: `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){issue(number:$n){
        title body lastEditedAt comments(last:30){nodes{author{login} body}} closedByPullRequestsReferences(first:20){nodes{url state headRefName isCrossRepository}} timelineItems(last:100,itemTypes:[LABELED_EVENT,RENAMED_TITLE_EVENT]){nodes{__typename
        ... on LabeledEvent{createdAt actor{login} label{name}} ... on RenamedTitleEvent{createdAt}}}}}}`,
      variables: { owner, name, n: number },
    });
    if (errors) throw new Error(`GraphQL: ${JSON.stringify(errors).slice(0, 300)}`);
    const i = data.repository.issue;
    const nodes: Json[] = i.timelineItems.nodes;
    const labeled = nodes.findLast((e) => e.__typename === "LabeledEvent" && e.label.name === label);
    const renamed = nodes.findLast((e) => e.__typename === "RenamedTitleEvent");
    const by = mention?.by ?? labeled?.actor?.login ?? null;
    const permission = by ? await this.permission(by) : "none";
    const edits = [i.lastEditedAt, renamed?.createdAt].filter(Boolean).sort();
    // Una respuesta suelta («sí, las dos») no se entiende sin la pregunta que contesta.
    const asked = mention && i.comments?.nodes.findLast((c: Json) => c.author?.login === bot && c.body.includes(ASKED))?.body.split(ASKED)[1].split("<sub>")[0].trim();
    const other = i.closedByPullRequestsReferences.nodes.find((p: Json) => p.state === "OPEN" && !isOurs(p));
    return {
      otherPull: other?.url ?? null,
      issue: { number, title: visibleText(i.title), body: visibleText(i.body ?? ""), ...(mention && { note: mention.text }), ...(asked && { asked }) },
      approval: { labeledBy: by, labeledAt: mention?.at ?? labeled?.createdAt ?? null, permission, lastEditedAt: edits.at(-1) ?? null },
    };
  }

  async permission(login: string): Promise<string> {
    return (await this.call("GET", `/repos/${this.repo}/collaborators/${login}/permission`)).permission;
  }

  async review(number: number, label: string, mention?: Mention): Promise<Review> {
    const [owner, name] = this.repo.split("/");
    const { data, errors } = await this.call("POST", "/graphql", {
      query: `query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){
        title headRefName headRefOid isCrossRepository
        commits(last:1){nodes{commit{committedDate}}}
        timelineItems(last:100,itemTypes:[LABELED_EVENT]){nodes{... on LabeledEvent{createdAt actor{login} label{name}}}}
        comments(last:50){nodes{author{login} body createdAt lastEditedAt}}
        reviews(last:30){nodes{author{login} body submittedAt lastEditedAt comments(first:50){nodes{author{login} body createdAt lastEditedAt path line}}}}}}}`,
      variables: { owner, name, n: number },
    });
    if (errors) throw new Error(`GraphQL: ${JSON.stringify(errors).slice(0, 300)}`);
    const p = data.repository.pullRequest;
    const labeled = p.timelineItems.nodes.findLast((e: Json) => e.label?.name === label);
    const by = mention?.by ?? labeled?.actor?.login ?? null;
    const at = mention?.at ?? labeled?.createdAt ?? null;
    const remark = (c: Json, at: string): Remark => ({ author: c.author?.login ?? "", body: c.body, at, editedAt: c.lastEditedAt, ...(c.path && { where: c.line ? `${c.path}:${c.line}` : c.path }) });
    const all: Remark[] = [
      ...p.comments.nodes.map((c: Json) => remark(c, c.createdAt)),
      // Un comentario de línea se publica al enviar la revisión, no al escribirlo.
      ...p.reviews.nodes.filter((r: Json) => r.submittedAt).flatMap((r: Json) => [remark(r, r.submittedAt), ...r.comments.nodes.map((c: Json) => remark(c, r.submittedAt))]),
    ];
    const writers = new Set<string>();
    for (const login of new Set([by, ...all.map((r) => r.author)])) if (login && canWrite(await this.permission(login).catch(() => "none"))) writers.add(login);
    return {
      title: p.title, branch: p.headRefName, sha: p.headRefOid,
      ours: isOurs(p),
      approval: { labeledBy: by, labeledAt: at, permission: by && writers.has(by) ? "write" : "none", lastEditedAt: null },
      remarks: at ? approvedRemarks(all, writers, p.commits.nodes[0].commit.committedDate, at) : [],
    };
  }

  /** Deja una sola etiqueta de estado y quita la de aprobación: volver a ponerla es pedir un reintento. `keep`: es de otro pedido, que sigue en la cola. */
  async setState(number: number, label: string, state: string, keep = false) {
    const path = `/repos/${this.repo}/issues/${number}/labels`;
    const names: string[] = (await this.call("GET", `${path}?per_page=100`)).map((l: Json) => l.name);
    await this.call("PUT", path, { labels: nextLabels(names, label, state, keep) });
  }

  /** ¿Sigue abierto y con esta etiqueta? */
  async wanted(number: number, label: string): Promise<boolean> {
    const i = await this.call("GET", `/repos/${this.repo}/issues/${number}`);
    return i.state === "open" && i.labels.some((l: Json) => l.name === label);
  }

  /** El PR abierto que el bot ya hizo para este issue. */
  async pullFor(number: number): Promise<string | null> {
    const list = await this.call("GET", `/repos/${this.repo}/pulls?state=open&per_page=100`);
    return list.find((p: Json) => issueOf(p.head.ref) === number && p.head.repo?.full_name === this.repo)?.html_url ?? null;
  }

  async comment(number: number, body: string): Promise<number> {
    return (await this.call("POST", `/repos/${this.repo}/issues/${number}/comments`, { body })).id;
  }

  async editComment(id: number, body: string) {
    await this.call("PATCH", `/repos/${this.repo}/issues/comments/${id}`, { body });
  }

  async base(): Promise<{ branch: string; sha: string }> {
    const { default_branch: branch } = await this.call("GET", `/repos/${this.repo}`);
    return { branch, sha: (await this.call("GET", `/repos/${this.repo}/git/ref/heads/${branch}`)).object.sha };
  }

  /** Los PR abiertos del bot. */
  async ownPulls(): Promise<{ number: number; title: string; branch: string; sha: string }[]> {
    const list = await this.poll(`/repos/${this.repo}/pulls?state=open&per_page=100`);
    return list.filter((p: Json) => issueOf(p.head.ref) !== null && p.head.repo?.full_name === this.repo)
      .map((p: Json) => ({ number: p.number, title: p.title, branch: p.head.ref, sha: p.head.sha }));
  }

  /** Lo que falló en un commit, o null mientras algo siga corriendo. Sin permiso para leer el CI, `unreadable`. */
  async failures(ref: string): Promise<Check[] | null | "unreadable"> {
    if (!this.checker) return "unreadable";
    let list: Json[];
    try {
      list = (await this.poll(`/repos/${this.repo}/commits/${ref}/check-runs?filter=latest&per_page=100`, this.checker)).check_runs;
    } catch (e) {
      if (e instanceof HttpError && [403, 404, 422].includes(e.status)) return "unreadable";
      throw e;
    }
    if (list.some((c) => c.status !== "completed")) return null;
    return list.filter((c) => ["failure", "timed_out"].includes(c.conclusion)).map((c) => ({ id: c.id, name: c.name, actions: c.app?.slug === "github-actions" }));
  }

  /** El final del log de un job de Actions, o null si no se puede leer. */
  async log(check: Check): Promise<string | null> {
    if (!check.actions || !this.checker) return null;
    try {
      const text = await (await send(await this.checker(this.repo), "GET", `/repos/${this.repo}/actions/jobs/${check.id}/logs`)).text();
      // Cada línea trae su hora, y después del error viene la limpieza del runner.
      const lines = text.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z /gm, "").split("\n");
      const last = lines.findLastIndex((l) => l.startsWith("##[error]"));
      return lines.slice(0, last < 0 ? undefined : last + 1).join("\n").trim() || null;
    } catch (e) {
      console.error(`${this.repo}: no pude leer el log de ${check.name}:`, e instanceof Error ? e.message : e);
      return null;
    }
  }

  /** ¿Este commit lo hizo el bot? Si alguien empujó encima, la rama ya es de esa persona. */
  async wrote(sha: string, bot: string): Promise<boolean> {
    return (await this.call("GET", `/repos/${this.repo}/commits/${sha}`)).author?.login === `${bot}[bot]`;
  }

  /** Lo que GitHub no declare público se trata como privado. */
  async hidden(): Promise<boolean> {
    return (await this.call("GET", `/repos/${this.repo}`)).private !== false;
  }

  /** Cómo pedir permiso para clonar un repo privado, o los que se nombren. Null si este es público. */
  async privateClone(): Promise<Access | null> {
    if (!(await this.hidden())) return null;
    const { reader, repo } = this;
    if (!reader) throw new Error("un repo privado necesita la GitHub App: GITHUB_TOKEN no se puede acotar ni revocar");
    return (only) => reader(repo, only);
  }

  /** Crea el commit por API: el contenido no confiable nunca toca un git ni un disco de este servidor. */
  private async commit(parentSha: string, changes: Change[], message: string): Promise<string> {
    const r = `/repos/${this.repo}`;
    const parent = await this.call("GET", `${r}/git/commits/${parentSha}`);
    const tree = await this.call("POST", `${r}/git/trees`, {
      base_tree: parent.tree.sha,
      tree: changes.map((c) => (c.content === null ? { path: c.path, mode: c.mode, type: "blob", sha: null } : { ...c, type: "blob" })),
    });
    return (await this.call("POST", `${r}/git/commits`, { message, tree: tree.sha, parents: [parentSha] })).sha;
  }

  /** Suma un commit a la rama. Sin forzar: si alguien empujó mientras tanto, GitHub lo rechaza. */
  async push(branch: string, parentSha: string, changes: Change[], message: string) {
    const sha = await this.commit(parentSha, changes, message);
    await this.call("PATCH", `/repos/${this.repo}/git/refs/heads/${branch}`, { sha, force: false });
  }

  async openPull(base: { branch: string; sha: string }, branch: string, changes: Change[], title: string, body: string): Promise<string> {
    const r = `/repos/${this.repo}`;
    const commit = await this.commit(base.sha, changes, title);
    await this.call("POST", `${r}/git/refs`, { ref: `refs/heads/${branch}`, sha: commit });
    return (await this.call("POST", `${r}/pulls`, { title, body, head: branch, base: base.branch, draft: true })).html_url;
  }
}

/** El issue de una rama del bot, o null si no es suya. Las `jr/` son de antes de llamarse Becario. */
const issueOf = (branch: string) => Number(branch.match(/^(?:becario|jr)\/issue-(\d+)-[a-z0-9]+$/)?.[1] ?? NaN) || null;
const isOurs = (p: { headRefName: string; isCrossRepository: boolean }) => !p.isCrossRepository && issueOf(p.headRefName) !== null;

export function nextLabels(current: string[], label: string, state: string, keep = false): string[] {
  return [...current.filter((n) => (keep || n !== label) && !n.startsWith(`${label}-`)), `${label}-${state}`];
}
