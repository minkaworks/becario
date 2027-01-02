import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const key = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const ids = ["o/r#7", "o/s#7", "o/r#8"];

/** El proceso de verdad con tres pedidos en cola, contra un GitHub y unas VMs de mentira. Cada trabajo falla a los 400 ms de tener su VM. */
async function serve(env: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), "becario-"));
  const jobs = ids.map((id) => ({ repo: id.split("#")[0], number: Number(id.split("#")[1]), pull: false }));
  writeFileSync(join(dir, "estado.json"), JSON.stringify({ day: "", used: 0, seen: { "o/r": 0, "o/s": 0 }, jobs }));
  const p = Bun.spawn(["bun", "-e", `
    import { orphans } from "${import.meta.dir}/../src/sandbox.ts";
    const sleep = Bun.sleep, log = [], labels = {};
    let now = 0, ended = 0;
    const say = (e) => log.push(e);
    globalThis.fetch = async (url, init = {}) => {
      const path = String(url).replace("https://api.github.com", ""), body = init.body ? JSON.parse(init.body) : null;
      const id = path.match(/^\\/repos\\/(o\\/.)\\/issues\\/(\\d+)/), at = id && id[1] + "#" + id[2];
      if (at) labels[at] ??= ["becario"];
      const names = () => labels[at].map((name) => ({ name }));
      const answer = () => {
        if (path === "/app") return { owner: { login: "o" } };
        if (path.startsWith("/app/installations?")) return [{ id: 1, account: { login: "o" } }];
        if (path.startsWith("/installation/repositories")) return { repositories: [{ full_name: "o/r" }, { full_name: "o/s" }] };
        if (path.endsWith("/access_tokens")) return { token: "t" };
        if (path.endsWith("/permission")) return { permission: "write" };
        if (path.includes("/contents/")) return { content: btoa("test: SUITE") };
        if (path === "/graphql") return { data: { repository: { issue: { title: "Bug", body: "b", lastEditedAt: null, closedByPullRequestsReferences: { nodes: [] }, timelineItems: { nodes: [{ __typename: "LabeledEvent", createdAt: "2026-01-01T00:00:00Z", actor: { login: "ana" }, label: { name: "becario" } }] } } } } };
        if (at && path.includes("/labels")) { if (init.method === "PUT") labels[at] = body.labels; return names(); }
        if (path.includes("/issues?") || path.includes("/pulls?") || path.includes("/comments?")) return [];
        if (at && /\\/\\d+$/.test(path)) return { state: "open", labels: names() };
        return { id: 1, sha: "s", tree: { sha: "t" }, object: { sha: "base" }, default_branch: "main", private: false };
      };
      return Response.json(answer());
    };
    Bun.sleep = (ms) => sleep(Math.min(ms, 20));
    const mine = {
      async create(name) {
        say({ creating: name, now: ++now });
        await sleep(100);
        say({ created: name });
        setTimeout(() => (orphans.maybe = true), 50);
        return { exec: async () => (await sleep(400), { code: 1, stdout: "", stderr: "" }), close: async () => {}, remove: async () => void now-- };
      },
      hasRoom: async () => true,
      sweep: async (ours) => void say({ swept: ["becario-7", "becario-7-1", "becario-8", "becario-9", "becario-70"].filter(ours), now }),
    };
    const { start } = await import("${import.meta.dir}/../src/index.ts");
    setInterval(async () => {
      if (Object.values(labels).filter((l) => l.includes("becario-failed")).length < 3) return;
      await Bun.write("${dir}/log.json", JSON.stringify(log));
      process.exit();
    }, 20);
    await start({ sandboxes: { mine } }, ["run"]);`], {
    env: { PATH: process.env.PATH, HOME: dir, BECARIO_HOME: dir, STATE_DIRECTORY: dir, BECARIO_SANDBOX: "mine", BECARIO_MODELS: "openrouter/z-ai/glm-5.3:free", OPENROUTER_API_KEY: "x", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: key, ...env },
    stdout: "ignore", stderr: "pipe", timeout: 15_000,
  });
  const err = await new Response(p.stderr).text();
  await p.exited;
  try {
    return JSON.parse(readFileSync(join(dir, "log.json"), "utf8")) as { creating?: string; created?: string; swept?: string[]; now: number }[];
  } catch {
    throw new Error(err);
  }
}

test("sin pedirlo, va uno a la vez", async () => {
  const log = await serve({});
  expect(log.filter((e) => e.creating).map((e) => e.now)).toEqual([1, 1, 1]);
}, 20_000);

test("con dos a la vez, no junta los del mismo número ni barre lo que está en uso", async () => {
  const log = await serve({ BECARIO_MAX_PARALLEL: "2" });
  const starts = log.filter((e) => e.creating);
  // El 8 se adelanta al otro 7, que espera al primero.
  expect(starts.map((e) => e.creating)).toEqual(["becario-7", "becario-8", "becario-7"]);
  expect(Math.max(...starts.map((e) => e.now))).toBe(2);
  // El segundo no se crea hasta que la primera VM existe.
  expect(log.findIndex((e) => e.created === "becario-7")).toBeLessThan(log.findIndex((e) => e.creating === "becario-8"));
  const during = log.filter((e) => e.swept && e.now > 0);
  expect(during.length).toBeGreaterThan(0);
  for (const { swept } of during) {
    expect(swept).toContain("becario-9");
    expect(swept).toContain("becario-70");
  }
  expect(during.some((e) => !e.swept!.includes("becario-7") && !e.swept!.includes("becario-7-1"))).toBe(true);
}, 20_000);
