import { config } from "./config.ts";
import type { Auth, GitHub } from "./github.ts";
import { canWrite } from "./policy.ts";
import { parseRepo, readRepoFile, REPO_FILE, type Repo } from "./repos.ts";
import type { Job, Store } from "./store.ts";

/** Cuántas veces retoma solo un PR suyo con el CI en rojo. */
export const MAX_RED = 2;

/** Lo que pide una mención, o null si no lo es. Una cita o un bloque de código que nombre al bot no cuentan. */
export function asked(body: string, name: string): string | null {
  const own = body.replace(/```[\s\S]*?(```|$)/g, "").replace(/`[^`\n]*`/g, "").replace(/^\s*>.*$/gm, "");
  const re = new RegExp(`(^|[^\\w/@.-])@${name}(\\[bot\\])?(?![\\w-])`, "i");
  return re.test(own) ? body.replace(re, "$1").trim().slice(0, 4000) : null;
}

/**
 * Mira GitHub cada pocos segundos y encola. Va aparte del que trabaja, para acusar recibo aunque esté ocupado.
 * Pregunta con ETag: una respuesta sin cambios no gasta cupo.
 */
export class Watcher {
  repos = new Map<string, Repo>();
  problems: Record<string, string> = {};
  private nextLook = 0;

  get ready(): boolean {
    return this.nextLook > 0;
  }

  constructor(private auth: Auth, private client: (repo: string) => GitHub, private store: Store, private local: Repo[], private now = Date.now) {}

  /** Repos donde está instalada la App y que tienen su `.github/becario.yml`, más los del servidor. */
  async discover() {
    if (this.now() < this.nextLook) return;
    const found = new Map(this.local.map((r) => [r.repo, r]));
    const problems: Record<string, string> = {};
    for (const name of await this.auth.installed(config.owners)) {
      if (found.has(name)) continue;
      try {
        const yaml = await readRepoFile(this.client(name));
        if (yaml !== null) found.set(name, parseRepo(name, yaml));
      } catch (e) {
        problems[name] = e instanceof Error ? e.message : String(e);
        // Un tropiezo de GitHub o un archivo a medio escribir no apagan un repo que ya funcionaba.
        const before = this.repos.get(name);
        if (before) found.set(name, before);
        console.error(`${name}: ${REPO_FILE}:`, problems[name]);
      }
    }
    this.repos = found;
    this.problems = problems;
    this.nextLook = this.now() + 5 * 60_000;
  }

  /** Devuelve si pudo hablar con GitHub. Un repo que falla no frena a los demás ni declara enfermo al bot. */
  async tick(): Promise<boolean> {
    await this.discover();
    let ok = this.repos.size === 0;
    for (const repo of this.repos.keys()) {
      try {
        const gh = this.client(repo);
        await this.labels(gh, repo);
        await this.mentions(gh, repo);
        await this.red(gh, repo);
        ok = true;
      } catch (e) {
        console.error(`${repo}:`, e instanceof Error ? e.message : e);
      }
    }
    return ok;
  }

  private async labels(gh: GitHub, repo: string) {
    for (const i of await gh.labeled(config.label)) {
      const job: Job = { repo, number: i.number, pull: i.pull };
      if (this.store.has(job)) continue;
      this.store.add([job]);
      await gh.eyes(`issues/${i.number}`);
    }
  }

  /** Sus propios PR con el CI en rojo. Un commit en rojo se atiende una vez, y uno de otra persona no se toca. */
  private async red(gh: GitHub, repo: string) {
    if (!config.fixCi) return;
    for (const p of await gh.ownPulls()) {
      const before = this.store.red(repo, p.number);
      if (before.sha === p.sha || this.store.busy(repo, p.number)) continue;
      const failed = await gh.failures(p.sha);
      if (failed === "unreadable") return;
      if (!failed?.length) continue;
      const again = before.tries < MAX_RED && (await gh.wrote(p.sha, config.name));
      this.store.addRed(repo, p.number, p.sha, again);
    }
  }

  private async mentions(gh: GitHub, repo: string) {
    const list = await gh.latestComments();
    const newest = Math.max(0, ...list.map((c) => c.id));
    const seen = this.store.seen(repo);
    // La primera vez solo marca dónde va: no revive menciones viejas.
    if (seen === undefined) return this.store.add([], { repo, id: newest });
    if (newest <= seen) return;
    for (const c of list.filter((c) => c.id > seen).sort((a, b) => a.id - b.id)) {
      const text = c.bot ? null : asked(c.body, config.name);
      // A quien no puede escribir en el repo no se le contesta: sería una forma de hacer hablar al bot.
      const mine = text !== null && canWrite(await gh.permission(c.by));
      const target = mine ? await gh.target(c.number) : null;
      this.store.add(target?.open ? [{ repo, number: c.number, pull: target.pull, mention: { id: c.id, by: c.by, at: c.at, text: text! } }] : [], { repo, id: c.id });
      if (target?.open) await gh.eyes(`issues/comments/${c.id}`);
    }
  }
}
