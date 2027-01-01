import { config } from "./config.ts";
import { authFrom, GitHub } from "./github.ts";
import { Health } from "./health.ts";
import { localRepos } from "./repos.ts";
import { type Job, keyOf, Store } from "./store.ts";
import { isOurs, orphans, provider } from "./sandbox.ts";
import { Watcher } from "./watch.ts";
import { limitNote, recover, run, settleAll, settling } from "./work.ts";

const vms = provider();
const auth = authFrom();
// Hasta cinco turnos por modelo (reproducir, arreglar y revisar, con reintentos), preparar, las corridas de la suite y margen.
const jobMs = (5 * config.models.length * config.agentSeconds + 60 * 60) * 1000;
const health = new Health(10 * 60_000);
const store = new Store(config.maxPerDay, config.stateFile);
const clients = new Map<string, GitHub>();
const client = (repo: string) => clients.get(repo) ?? clients.set(repo, new GitHub(repo, auth.token, auth.lease, auth.checks)).get(repo)!;
const watcher = new Watcher(auth, client, store, localRepos(config.reposFile));
const recovered = new Set<string>();
const message = (e: unknown) => (e instanceof Error ? e.message : e);

/** Uno a la vez: hay memoria para una sola VM grande. Devuelve false si no había nada que hacer. */
async function work(): Promise<boolean> {
  const job = store.next(settling);
  if (!job) return false;
  // Recién arrancado aún no sabe qué repos hay: soltar la cola aquí perdería los pedidos guardados.
  if (!watcher.ready) return false;
  const repo = watcher.repos.get(job.repo);
  if (!repo) {
    // Si solo no se pudo leer su configuración, el repo sigue ahí y el pedido también.
    if (watcher.problems[job.repo]) store.retry(job);
    else store.drop(job);
    return true;
  }
  // Antes hay que saber si llegó a decir que empezaba.
  if (job.cut && !recovered.has(job.repo)) return false;
  const gh = client(job.repo);
  try {
    if (store.left() === 0) {
      for (const j of store.jobs.filter((j) => !j.told)) {
        const gh = client(j.repo);
        await gh.comment(j.number, limitNote(await gh.hidden()));
        store.tell(j);
      }
      return false;
    }
    if (!(await vms.hasRoom())) return false;
  } catch (e) {
    console.error(`${keyOf(job)}: no pude empezar:`, message(e));
    store.retry(job);
    return true;
  }
  await attempt(gh, repo, job);
  return true;
}

async function attempt(gh: GitHub, repo: Parameters<typeof run>[1], job: Job) {
  health.start(keyOf(job));
  store.spend();
  store.start(job);
  let result = "error";
  try {
    result = await run(gh, repo, job, () => store.began());
    // Lo que no llegó a abrir una VM no cuenta para el tope.
    if (result === "gone" || result === "rejected") store.spend(-1);
  } catch (e) {
    console.error(`${keyOf(job)}:`, message(e));
    store.spend(-1);
    store.retry(job);
  } finally {
    store.finish();
    health.finish(result);
  }
}

/** Una ronda y todo lo que encuentre, para probar a mano. */
export async function once(): Promise<boolean> {
  const ok = await watcher.tick();
  while (await work());
  return ok;
}

async function watch() {
  while (true) {
    try {
      if (await watcher.tick()) health.ok();
    } catch (e) {
      console.error("ronda fallida:", message(e));
    }
    await Bun.sleep(config.pollSeconds * 1000);
  }
}

async function worker() {
  while (true) {
    let busy = false;
    try {
      // Entre un trabajo y otro no hay ninguna VM en uso: todas las nuestras sobran.
      if (orphans.maybe) {
        await vms.sweep((name) => isOurs(name));
        orphans.maybe = false;
      }
      for (const [name, repo] of watcher.repos) {
        if (recovered.has(name)) continue;
        await recover(client(name), repo, (n) => store.dropCut(name, n));
        recovered.add(name);
      }
      await settleAll();
      busy = await work();
    } catch (e) {
      console.error("trabajador:", message(e));
    }
    if (!busy) await Bun.sleep(3000);
  }
}

export async function serve() {
  if (config.listen) health.serve(config.listen, jobMs, () => ({ queue: store.jobs.map(keyOf), left: store.left(), repos: [...watcher.repos.keys()], problems: watcher.problems }));
  await Promise.all([watch(), worker()]);
}
