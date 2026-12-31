import { readFileSync, renameSync, writeFileSync } from "node:fs";

/** `text` es lo que pidió la persona al mencionar al bot; sin mención, el pedido vino por etiqueta. */
export type Mention = { id: number; by: string; at: string; text: string };
export type Job = { repo: string; number: number; pull: boolean; mention?: Mention; tries?: number; notBefore?: number; told?: boolean };

export const keyOf = (j: Job) => `${j.repo}#${j.number}${j.mention ? `@${j.mention.id}` : ""}`;

type Data = { day: string; used: number; seen: Record<string, number>; jobs: Job[] };

/** Cola, tope diario y último comentario leído. En disco, para que un reinicio no pierda pedidos ni regale intentos. */
export class Store {
  private active: string | null = null;
  private d: Data = { day: "", used: 0, seen: {}, jobs: [] };

  constructor(private max: number, private file: string | null, private now = () => new Date()) {
    if (!file) return;
    try {
      this.d = { ...this.d, ...JSON.parse(readFileSync(file, "utf8")) };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`no pude leer ${file}: ${e}`);
    }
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
    return this.active === keyOf(job) || this.d.jobs.some((j) => keyOf(j) === keyOf(job));
  }

  get jobs(): readonly Job[] {
    return this.d.jobs;
  }

  next(): Job | undefined {
    return this.d.jobs.find((j) => (j.notBefore ?? 0) <= this.now().getTime());
  }

  /** Sale de la cola al empezar: si el proceso muere a medias se avisa en el issue, no se repite solo. */
  start(job: Job) {
    this.active = keyOf(job);
    this.drop(job);
  }

  finish() {
    this.active = null;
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
