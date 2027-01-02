/** Estado del proceso, para quien lo vigile: /healthz responde 200 o 503, y /status da el detalle. Sin acciones: solo lectura. */
export class Health {
  private lastOk = 0;
  private jobs: { issue: string; since: string }[] = [];
  recent: { issue: string; result: string; at: string }[] = [];

  constructor(private maxSilenceMs: number, private now = Date.now) {
    this.lastOk = now();
  }

  ok() {
    this.lastOk = this.now();
  }

  start(issue: string) {
    this.jobs.push({ issue, since: new Date(this.now()).toISOString() });
  }

  finish(issue: string, result: string) {
    this.recent = [{ issue, result, at: new Date(this.now()).toISOString() }, ...this.recent].slice(0, 20);
    this.jobs = this.jobs.filter((j) => j.issue !== issue);
  }

  /** null si no hay nada en curso. */
  get working() {
    return this.jobs.length > 0 ? this.jobs : null;
  }

  /** Sano si hace poco terminó una ronda de vigilancia y ningún trabajo en curso se pasó del tiempo. */
  healthy(jobMs: number): boolean {
    if (this.jobs.some((j) => this.now() - Date.parse(j.since) >= jobMs)) return false;
    return this.now() - this.lastOk < this.maxSilenceMs;
  }

  serve(listen: string, jobMs: number, more: () => object = () => ({})) {
    const [hostname, port] = listen.split(":");
    return Bun.serve({
      hostname,
      port: Number(port),
      fetch: (req) => {
        const path = new URL(req.url).pathname;
        const healthy = this.healthy(jobMs);
        if (path === "/healthz") return new Response(healthy ? "ok" : "atascado", { status: healthy ? 200 : 503 });
        if (path === "/status") return Response.json({ healthy, working: this.working, recent: this.recent, ...more() });
        return new Response("no existe", { status: 404 });
      },
    });
  }
}
