import { config } from "./config.ts";
import { authFrom, GitHub } from "./github.ts";
import { Health } from "./health.ts";
import { localRepos } from "./repos.ts";
import { type Job, keyOf, Store } from "./store.ts";
import { isOrphan, isReady, orphans, provider } from "./sandbox.ts";
import { Watcher } from "./watch.ts";
import { limitNote, recover, run, settleAll, settling } from "./work.ts";

const vms = provider();
const auth = authFrom();
// Hasta cinco turnos por modelo (reproducir, arreglar y revisar, con reintentos), cada uno con su corrida de la suite; preparar, y margen.
const jobMs = (5 * config.models.length * (config.agentSeconds + config.testSeconds) + config.setupSeconds + 60 * 60) * 1000;
const health = new Health(10 * 60_000);
const store = new Store(config.maxPerDay, config.stateFile);
const clients = new Map<string, GitHub>();
const client = (repo: string) => clients.get(repo) ?? clients.set(repo, new GitHub(repo, auth.token, auth.lease, auth.checks)).get(repo)!;
const watcher = new Watcher(auth, client, store, localRepos(config.reposFile));
const recovered = new Set<string>();
const running = new Set<Promise<void>>();
const message = (e: unknown) => (e instanceof Error ? e.message : e);

/** Empieza el siguiente, sin esperar a que acabe. Devuelve false si no había nada que hacer. */
async function work(): Promise<boolean> {
  // Mientras una VM se crea, la memoria que va a ocupar todavía se ve libre.
  if (running.size >= config.maxParallel || !store.running.every((j) => isReady(j.number))) return false;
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
  const going = attempt(gh, repo, job).catch((e) => console.error(`${keyOf(job)}:`, message(e))).finally(() => running.delete(going));
  running.add(going);
  return true;
}

async function attempt(gh: GitHub, repo: Parameters<typeof run>[1], job: Job) {
  health.start(keyOf(job));
  store.spend();
  store.start(job);
  let result = "error";
  try {
    result = await run(gh, repo, job, () => store.began(job));
    // Lo que no llegó a abrir una VM no cuenta para el tope.
    if (result === "gone" || result === "rejected") store.spend(-1);
  } catch (e) {
    console.error(`${keyOf(job)}:`, message(e));
    store.spend(-1);
    store.retry(job);
  } finally {
    store.finish(job);
    health.finish(keyOf(job), result);
  }
}

/** Una ronda y todo lo que encuentre, para probar a mano. */
export async function once(): Promise<boolean> {
  const ok = await watcher.tick();
  while (await work()) await Promise.all(running);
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
      if (orphans.maybe) {
        // Antes de barrer: si mientras tanto otra no se deja borrar, queda para la próxima.
        orphans.maybe = false;
        await vms.sweep(isOrphan).catch((e) => {
          orphans.maybe = true;
          throw e;
        });
      }
      for (const [name, repo] of watcher.repos) {
        // Lo que está en curso también lleva la etiqueta, y no quedó a medias.
        if (recovered.has(name) || store.running.some((j) => j.repo === name)) continue;
        await recover(client(name), repo, (n) => store.dropCut(name, n));
        recovered.add(name);
      }
      await settleAll();
      busy = await work();
    } catch (e) {
      console.error("trabajador:", message(e));
    }
    if (running.size >= config.maxParallel) await Promise.race(running);
    else if (!busy) await Bun.sleep(3000);
  }
}

export async function serve() {
  if (config.listen) health.serve(config.listen, jobMs, () => ({ queue: store.jobs.map(keyOf), left: store.left(), repos: [...watcher.repos.keys()], problems: watcher.problems }));
  await Promise.all([watch(), worker()]);
}
