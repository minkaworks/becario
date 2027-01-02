import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { config } from "../../src/config.ts";
import { Health } from "../../src/health.ts";
import { addSandboxes, orphans } from "../../src/sandbox.ts";
import type { Job } from "../../src/store.ts";
import { forget } from "../../src/work.ts";
import { fake, isAgent, vm } from "../fake.ts";

// El bot de verdad (bot.ts, con sus dos bucles) contra un GitHub y unas VMs de mentira.
// Las pausas, el reloj y la red los maneja la prueba; «reiniciar» es importar bot.ts otra vez con el mismo archivo.

export type Accion =
  | { op: "etiqueta" | "quita" | "menciona"; n: number }
  | { op: "ronda" | "trabaja" | "arranca" }
  | { op: "termina"; bien: boolean }
  | { op: "espera"; min: number }
  /** La petición número `en`, contando desde ahora, falla `veces` seguidas. */
  | { op: "falla"; en: number; veces: number }
  /** El proceso muere justo antes de la petición número `en`. */
  | { op: "muere"; en: number };

/** Un pedido que el bot aceptó: le puso 👀. */
type Pedido = { clave: string; n: number; empezo: boolean; contestado: boolean; retirado: boolean;
  /** Qué le pasó por el camino: sirve para separar un fallo de otro. */
  cortado: boolean; borrado: boolean };
export type Foto = {
  vivo: boolean; libre: boolean; listo: boolean; conoce: boolean; activo: string | null; cola: string[]; pedidos: Pedido[]; etiquetas: Record<number, string[]>;
  vms: number; turnos: Record<string, number>; puestas: Record<number, number>; usado: number; cobrable: number; turnosHoy: number;
};

export const TOPE = 2;
const REPO = "o/r";
const nunca = () => new Promise<never>(() => {});
const claveRsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;

let m: Mundo;
addSandboxes({ tear: {
  ...fake,
  async create(name) {
    const mio = m, vida = m.vida, clave = m.activo!;
    await mio.paso(vida);
    const real = await fake.create(name);
    mio.vms++;
    mio.conVm = true;
    return {
      ...real,
      async exec(script, seconds, env) {
        if (!isAgent(script)) return real.exec(script, seconds, env);
        mio.turnos[clave] = (mio.turnos[clave] ?? 0) + 1;
        mio.turnosHoy++;
        const bien = await new Promise<boolean>((r) => (mio.agente = r));
        if (vida !== mio.vida) return nunca();
        vm.plan = bien
          ? { agent: [{ say: "listo" }], changes: [[{ path: "src/a.ts", mode: "100644", content: "x" }]], suite: [0] }
          : { agent: [{ fail: 124 }], changes: [[]], suite: [0] };
        return real.exec(script, seconds, env);
      },
      remove: async () => void mio.vms--,
    };
  },
  sweep: async () => void (m.vms = 0),
} });
Object.assign(config, { sandbox: "tear", maxPerDay: TOPE, models: config.models.slice(0, 1), phases: { reproduce: false, review: false } });
Object.assign(process.env, { GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: claveRsa });
delete process.env.GITHUB_TOKEN;

const Fecha = Date, pausa = Bun.sleep, red = globalThis.fetch, empieza = Health.prototype.start, acaba = Health.prototype.finish;

export class Mundo {
  private dir = mkdtempSync(join(tmpdir(), "becario-tear-"));
  private ahora = Fecha.parse("2026-01-01T10:00:00Z");
  vida = 0;
  private vivo = false;
  /** Terminó de buscar repos, y leyó el archivo del nuestro. */
  private busco = false;
  private conoce = false;
  /** El trabajador dio una vuelta entera, ya con los repos y sin que nada fallara. */
  private vuelta = { empezo: false, conoce: false, tropezo: false };
  private listo = false;
  private vigia: (() => void) | null = null;
  private trabajador: (() => void) | null = null;
  agente: ((bien: boolean) => void) | null = null;
  activo: string | null = null;
  vms = 0;
  conVm = false;
  turnos: Record<string, number> = {};
  turnosHoy = 0;
  private cobrable = 0;
  private cobrado = false;
  private ids = 100;
  private etiquetas: Record<number, string[]> = { 7: [], 8: [] };
  private puestas: Record<number, number> = { 7: 0, 8: 0 };
  private comentarios: { id: number; n: number; humano: boolean; body: string; at: string }[] = [];
  private prs: { n: number; ref: string }[] = [];
  private pedidos: Pedido[] = [];
  private falla = { en: 0, veces: 0 };
  private muere = 0;

  static async abre() {
    m = new Mundo();
    await m.instala();
    return m;
  }

  private async instala() {
    const yo = this;
    globalThis.Date = class extends Fecha {
      constructor(...a: any[]) { super(...((a.length ? a : [yo.ahora]) as [number])); }
      static override now() { return yo.ahora; }
    } as DateConstructor;
    globalThis.fetch = ((url: string, init: any) => (String(url).startsWith("https://api.github.com") ? this.github(String(url).slice(22), init) : red(url, init))) as any;
    Bun.sleep = ((ms: number) => {
      const vida = this.vida;
      if (!this.vivo) return nunca();
      if (ms === config.pollSeconds * 1000) return new Promise<void>((r) => (this.vigia = r));
      if (ms === 3000) {
        this.listo ||= this.vuelta.empezo && !this.vuelta.tropezo;
        return new Promise<void>((r) => (this.trabajador = r));
      }
      return Promise.resolve().then(() => (vida === this.vida && this.vivo ? undefined : nunca()));
    }) as any;
    // Solo mira: dice qué trabajo está en curso y cómo acabó.
    Health.prototype.start = function (clave) {
      if (yo.activo) throw new Error("dos trabajos a la vez");
      [yo.activo, yo.conVm, yo.cobrado] = [clave, false, true];
      yo.cobrable++;
      for (const p of yo.pedidos) if (p.clave === clave) p.empezo = true;
      return empieza.call(this, clave);
    };
    Health.prototype.finish = function (clave, r) {
      // «Lo que no llegó a abrir una VM no cuenta para el tope».
      if (yo.cobrado && !yo.conVm) yo.cobrable--;
      yo.activo = null;
      return acaba.call(this, clave, r);
    };
    config.stateFile = join(this.dir, "estado.json");
    await this.arranca();
  }

  cierra() {
    this.mata();
    [globalThis.Date, Bun.sleep, globalThis.fetch] = [Fecha, pausa, red];
    [Health.prototype.start, Health.prototype.finish] = [empieza, acaba];
    rmSync(this.dir, { recursive: true, force: true });
  }

  private async arranca() {
    this.vida++;
    this.vivo = true;
    for (const p of this.pedidos) if (p.clave === this.activo) p.cortado = true;
    this.activo = null;
    orphans.maybe = true;
    forget();
    const bot: string = `../../src/bot.ts?vida=${++arranques}`;
    void (await import(bot)).serve();
    await this.quieto();
  }

  private mata() {
    this.vivo = this.busco = this.conoce = this.listo = false;
    this.vuelta = { empezo: false, conoce: false, tropezo: false };
    this.vida++;
    this.vigia = this.trabajador = this.agente = null;
    this.falla = { en: 0, veces: 0 };
    this.muere = 0;
  }

  /** Cada salida del proceso pasa por aquí: es donde puede morir. */
  async paso(vida: number) {
    if (vida !== this.vida) return nunca();
    if (this.muere > 0 && --this.muere === 0) {
      this.mata();
      return nunca();
    }
  }

  private async quieto() {
    do await new Promise((r) => setImmediate(r));
    while (this.vivo && !(this.vigia && (this.trabajador || this.agente)));
  }

  async haz(a: Accion) {
    if (a.op === "etiqueta") {
      this.etiquetas[a.n]!.push("becario");
      this.puestas[a.n]!++;
    } else if (a.op === "quita") {
      // Quitar la de «working» es la forma de parar lo que empezó, aunque viniera por mención o el proceso esté muerto.
      if (this.etiquetas[a.n]!.includes("becario-working")) for (const p of this.pedidos) if (p.empezo && !p.contestado && p.n === a.n) p.retirado = true;
      this.etiquetas[a.n] = this.etiquetas[a.n]!.filter((l) => l !== "becario" && l !== "becario-working");
      for (const p of this.pedidos) if (p.clave === `${REPO}#${a.n}`) p.retirado = true;
    } else if (a.op === "menciona") this.comentarios.push({ id: ++this.ids, n: a.n, humano: true, body: "@becario arregla", at: new Date().toISOString() });
    else if (a.op === "ronda") suelta(this.vigia, () => (this.vigia = null));
    else if (a.op === "trabaja") {
      if (this.trabajador) this.vuelta = { empezo: this.busco && Boolean(this.vigia), conoce: this.conoce, tropezo: false };
      suelta(this.trabajador, () => (this.trabajador = null));
    }
    else if (a.op === "termina") {
      const r = this.agente;
      this.agente = null;
      r?.(a.bien);
    } else if (a.op === "espera") {
      const dia = this.hoy();
      this.ahora += a.min * 60_000;
      if (dia !== this.hoy()) [this.cobrable, this.turnosHoy, this.cobrado] = [0, 0, false];
    } else if (a.op === "falla") this.falla = { en: a.en, veces: a.veces };
    else if (a.op === "muere") this.muere = this.vivo ? a.en : 0;
    // Dos «arranca» en el mismo turno son un solo arranque.
    else if (!this.vivo) await this.arranca();
    await this.quieto();
  }

  private hoy = () => new Fecha(this.ahora).toISOString().slice(0, 10);

  foto(): Foto {
    let d = { day: "", used: 0, jobs: [] as Job[] };
    try { d = { ...d, ...JSON.parse(readFileSync(config.stateFile!, "utf8")) }; } catch {}
    return structuredClone({
      vivo: this.vivo, libre: Boolean(this.trabajador), listo: this.listo, conoce: this.vuelta.conoce, activo: this.vivo ? this.activo : null,
      cola: d.jobs.map((j) => `${j.repo}#${j.number}${j.mention ? `@${j.mention.id}` : ""}`),
      pedidos: this.pedidos, etiquetas: this.etiquetas, vms: this.vms, turnos: this.turnos, puestas: this.puestas,
      usado: d.day === this.hoy() ? d.used : 0, cobrable: this.cobrable, turnosHoy: this.turnosHoy,
    });
  }

  private acepta(clave: string, n: number) {
    if (this.pedidos.some((p) => p.clave === clave && !p.contestado && !p.retirado)) return;
    this.pedidos.push({ clave, n, empezo: false, contestado: false, retirado: false, cortado: false, borrado: false });
  }

  /** El bot dijo cómo acabó: por el trabajo en curso, o al recuperar lo que se cortó. */
  private contesta(n: number) {
    for (const p of this.pedidos) if (this.activo ? p.clave === this.activo : p.n === n && p.empezo) p.contestado = true;
  }

  private async github(ruta: string, init: any): Promise<Response> {
    const vida = this.vida;
    if (!this.vivo) return nunca();
    await this.paso(vida);
    if (this.falla.veces > 0 && --this.falla.en <= 0) {
      this.falla.veces--;
      this.vuelta.tropezo = true;
      return new Response("caído", { status: 502 });
    }
    const json = this.responde(ruta, init.method, init.body ? JSON.parse(init.body) : null);
    return Response.json(json);
  }

  private responde(ruta: string, metodo: string, body: any): unknown {
    const nombres = (n: number) => this.etiquetas[n]!.map((name) => ({ name }));
    if (ruta === "/app") return { owner: { login: "o" } };
    if (ruta.startsWith("/app/installations?")) return [{ id: 1, account: { login: "o" } }];
    if (ruta.startsWith("/installation/repositories")) {
      this.busco = true;
      return { repositories: [{ full_name: REPO }] };
    }
    if (ruta.endsWith("/access_tokens")) return { token: "t" };
    if (ruta.endsWith("/permission")) return { permission: "write" };
    if (ruta.includes("/contents/")) this.conoce = true;
    if (ruta.includes("/contents/")) return { content: Buffer.from("test: SUITE").toString("base64") };
    if (ruta === "/graphql")
      return { data: { repository: { issue: { title: "Bug", body: "b", lastEditedAt: null, closedByPullRequestsReferences: { nodes: [] }, timelineItems: { nodes: [{ __typename: "LabeledEvent", createdAt: "2026-01-01T00:00:00Z", actor: { login: "ana" }, label: { name: "becario" } }] } } } } };
    const n = Number(ruta.match(/\/issues\/(\d+)/)?.[1]);
    const reaccion = ruta.match(/\/issues\/(?:comments\/(\d+)|\d+)\/reactions$/);
    if (reaccion) {
      const c = this.comentarios.find((c) => c.id === Number(reaccion[1]));
      this.acepta(c ? `${REPO}#${c.n}@${c.id}` : `${REPO}#${n}`, c?.n ?? n);
      return {};
    }
    if (ruta.includes("/labels")) {
      if (metodo === "PUT") {
        if (!body.labels.includes("becario")) for (const p of this.pedidos) if (p.clave === `${REPO}#${n}` && p.clave !== this.activo) p.borrado = true;
        this.etiquetas[n] = body.labels;
        if (!body.labels.includes("becario-working")) this.contesta(n);
      }
      return nombres(n);
    }
    if (ruta.includes("/issues/comments?")) return this.comentarios.toReversed().map((c) => ({ id: c.id, issue_url: `x/${c.n}`, user: { login: "ana", type: c.humano ? "User" : "Bot" }, updated_at: c.at, body: c.body }));
    if (ruta.includes("/issues?")) {
      const l = new URLSearchParams(ruta.split("?")[1]).get("labels")!;
      return [7, 8].filter((n) => this.etiquetas[n]!.includes(l)).map((number) => ({ number }));
    }
    if (metodo === "PATCH" || ruta.endsWith("/comments")) {
      const de = metodo === "PATCH" ? this.comentarios.find((c) => c.id === n || ruta.endsWith(`/${c.id}`))!.n : n;
      const avisa = /I'm working on this|I reached my limit/.test(body.body);
      if (!avisa) this.contesta(de);
      if (metodo === "POST") this.comentarios.push({ id: ++this.ids, n: de, humano: false, body: body.body, at: "" });
      return { id: this.ids };
    }
    if (/\/issues\/\d+$/.test(ruta)) return { state: "open", labels: nombres(n) };
    if (ruta.includes("/pulls?")) return this.prs.map((p) => ({ html_url: `pr-${p.n}`, head: { ref: p.ref, repo: { full_name: REPO } } }));
    if (ruta.endsWith("/pulls")) this.prs.push({ n: Number(body.head.match(/issue-(\d+)/)[1]), ref: body.head });
    return { id: 1, sha: "s", tree: { sha: "t" }, object: { sha: "base" }, default_branch: "main", private: false, html_url: "pr" };
  }
}

let arranques = 0;
function suelta(r: (() => void) | null, limpia: () => void) {
  limpia();
  r?.();
}
