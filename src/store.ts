import { readFileSync, renameSync, writeFileSync } from "node:fs";

/** `text` es lo que pidió la persona al mencionar al bot; sin mención, el pedido vino por etiqueta. */
export type Mention = { id: number; by: string; at: string; text: string };
export type Job = { repo: string; number: number; pull: boolean; mention?: Mention; /** El commit del bot que dejó el CI en rojo: nadie lo pidió, lo retoma solo. */ ci?: string; tries?: number; notBefore?: number; told?: boolean; /** El proceso murió al empezarlo: puede que ya lo haya dicho en GitHub. */ cut?: boolean };

export const keyOf = (j: Job) => `${j.repo}#${j.number}${j.mention ? `@${j.mention.id}` : j.ci ? `!${j.ci}` : ""}`;

type Data = { day: string; used: number; seen: Record<string, number>; /** Salió de la cola y todavía no se ve en GitHub. */ starting?: Job[]; jobs: Job[]; /** Por PR: el último commit en rojo ya atendido y cuántas veces lo intentó. */ ci: Record<string, { sha: string; tries: number }> };

/** Cola, tope diario y último comentario leído. En disco, para que un reinicio no pierda pedidos ni regale intentos. */
export class Store {
  /** Lo que está en curso. */
  private active: Job[] = [];
  private d: Data = { day: "", used: 0, seen: {}, jobs: [], ci: {} };

  constructor(private max: number, private file: string | null, private now = () => new Date()) {
    if (!file) return;
    try {
      this.d = { ...this.d, ...JSON.parse(readFileSync(file, "utf8")) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`no pude leer ${file}: ${e}`);
    }
    // Hasta que pudo haber varios a la vez, se guardaba uno solo, sin lista.
    const starting = [this.d.starting ?? []].flat();
    if (starting.length === 0) return;
    this.d.starting = undefined;
    this.add(starting.map((j) => ({ ...j, cut: true })));
  }

  private save() {
    if (!this.file) return;
    writeFileSync(`${this.file}.new`, JSON.stringify(this.d));
    renameSync(`${this.file}.new`, this.file);
  }

  left(): number {
    const today = this.now().toISOString().slice(0, 10);
    if (today !== this.d.day) [this.d.day, this.d.used] = [today, 0];
    return Math.max(0, this.max - this.d.used);
  }

  /** Se cobra antes de empezar: un reinicio en bucle no regala intentos. */
  spend(n = 1) {
    this.left();
    this.d.used = Math.max(0, this.d.used + n);
    this.save();
  }

  seen(repo: string): number | undefined {
    return this.d.seen[repo];
  }

  /** Marca lo leído y encola en una sola escritura: ni se pierde un pedido ni se repite. */
  add(jobs: Job[], seen?: { repo: string; id: number }) {
    this.d.jobs.push(...jobs.filter((j) => !this.has(j)));
    if (seen) this.d.seen[seen.repo] = seen.id;
    this.save();
  }

  has(job: Job): boolean {
    return [...this.active, ...this.d.jobs].some((j) => keyOf(j) === keyOf(job));
  }

  /** ¿Hay algo en curso o en cola para este número? */
  busy(repo: string, number: number): boolean {
    return [...this.active, ...this.d.jobs].some((j) => j.repo === repo && j.number === number);
  }

  red(repo: string, number: number): { sha: string; tries: number } {
    return this.d.ci[`${repo}#${number}`] ?? { sha: "", tries: 0 };
  }

  /** Anota el commit en rojo y, si queda intento, lo encola: todo en una escritura, para no repetirlo tras un reinicio. */
  addRed(repo: string, number: number, sha: string, again: boolean) {
    const { tries } = this.red(repo, number);
    this.d.ci[`${repo}#${number}`] = { sha, tries: again ? tries + 1 : tries };
    this.add(again ? [{ repo, number, pull: true, ci: sha }] : []);
  }

  get jobs(): readonly Job[] {
    return this.d.jobs;
  }

  get running(): readonly Job[] {
    return this.active;
  }

  /** Dos del mismo número no van a la vez, ni en repos distintos: pisarían sus etiquetas, o sus VMs, que se llaman por el número. */
  next(skip: (j: Job) => boolean = () => false): Job | undefined {
    return this.d.jobs.find((j) => !skip(j) && !this.active.some((a) => a.number === j.number) && (j.notBefore ?? 0) <= this.now().getTime());
  }

  /** Sale de la cola al empezar. Si el proceso muere antes de `began`, vuelve a entrar; después ya no se repite solo: se avisa en el issue. */
  start(job: Job) {
    this.active.push(job);
    this.d.starting = [...(this.d.starting ?? []), job];
    this.drop(job);
  }

  began(job: Job) {
    this.d.starting = this.d.starting?.filter((j) => keyOf(j) !== keyOf(job));
    this.save();
  }

  finish(job: Job) {
    this.active = this.active.filter((j) => keyOf(j) !== keyOf(job));
    this.began(job);
  }

  /** Lo cortado de este número ya se contó como fallido: no se repite. */
  dropCut(repo: string, number: number) {
    for (const j of this.d.jobs.filter((j) => j.cut && j.repo === repo && j.number === number)) this.drop(j);
  }

  drop(job: Job) {
    this.d.jobs = this.d.jobs.filter((j) => keyOf(j) !== keyOf(job));
    this.save();
  }

  /** Falló antes de empezar (GitHub o el servidor de VMs caídos): vuelve a la cola cada vez más tarde. */
  retry(job: Job) {
    job.tries = (job.tries ?? 0) + 1;
    if (job.mention && job.tries > 6) return this.drop(job);
    this.d.jobs = [...this.d.jobs.filter((j) => keyOf(j) !== keyOf(job)), job];
    job.notBefore = this.now().getTime() + Math.min(60, 2 ** (job.tries - 1)) * 60_000;
    this.save();
  }

  tell(job: Job) {
    job.told = true;
    this.save();
  }
}
