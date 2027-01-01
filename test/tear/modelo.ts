import { assert, choice, g, generated, host, test, type Choice } from "@anomaly/tear/mbt";
import { type Accion, type Foto, Mundo, TOPE } from "./mundo.ts";

export const bot = host<Mundo, Accion, null, Foto>({
  open: () => Mundo.abre(),
  act: async (m, a) => (await m.haz(a), null),
  observe: (m) => m.foto(),
  close: (m) => m.cierra(),
});

/** Lo que puede hacer una persona y el paso del tiempo. */
function normales(f: Foto): Choice<Accion>[] {
  const c: Choice<Accion>[] = [];
  for (const n of [7, 8]) {
    if (!f.etiquetas[n]!.includes("becario")) c.push(choice<Accion>({ op: "etiqueta", n }, 2));
    if (f.etiquetas[n]!.some((l) => l === "becario" || l === "becario-working")) c.push(choice<Accion>({ op: "quita", n }));
    c.push(choice<Accion>({ op: "menciona", n }, 2));
  }
  if (!f.vivo) return [...c, choice<Accion>({ op: "arranca" }, 12)];
  c.push(choice<Accion>({ op: "ronda" }, 6), choice<Accion>({ op: "trabaja" }, 6));
  if (!f.libre) c.push(choice<Accion>({ op: "termina", bien: true }, 3), choice<Accion>({ op: "termina", bien: false }, 2));
  return [...c, choice<Accion>({ op: "espera", min: 6 }, 2), choice<Accion>({ op: "espera", min: 1440 })];
}

/** La petición que se cae o en la que muere: un trabajo entero son unas 25. */
function tropiezos(f: Foto): Choice<Accion>[] {
  const en = g.int(1, 25);
  return [
    generated("falla", g.object({ op: g.constant("falla" as const), en, veces: g.element([1, 3]) }), 4),
    ...(f.vivo ? [generated("muere", g.object({ op: g.constant("muere" as const), en }), 3)] : []),
  ];
}

type Regla = "pedidos" | "repetidos" | "tope" | "working";

/** Una regla por modelo: así el primer fallo de una no tapa a las demás. */
export const modelo = (regla: Regla) => test<Accion, undefined, { bot: typeof bot }>({
  id: regla,
  maxSteps: 30,
  concurrency: 2,
  hosts: { bot },
  choices: (w) => [...normales(w.snapshots.bot), ...tropiezos(w.snapshots.bot)],
  act: (w, a) => void w.hosts.bot.send(a),
  check(w) {
    const f = w.snapshots.bot;
    assert(f.vms <= 1, "un solo trabajo a la vez", `hay ${f.vms} VMs`);
    // Lo demás se mira con el trabajador en pausa, tras una vuelta sana: entonces no hay nada a medias.
    const quieto = f.vivo && f.libre && f.listo;
    reglas[regla](f, quieto);
    if (quieto) w.collect(f.turnosHoy > 0 ? "trabajó" : "sin trabajo");
  },
});

const reglas: Record<Regla, (f: Foto, quieto: boolean) => void> = {
  pedidos(f, quieto) {
    if (!quieto) return;
    for (const p of f.pedidos) {
      // Con la etiqueta puesta, la próxima ronda que conozca el repo lo encola otra vez.
      const sigue = !p.clave.includes("@") && f.etiquetas[p.n]!.includes("becario");
      // Cortado, pero a la vista: lo cierra `recover`, y de que lo haga responde la regla «working».
      const visible = p.empezo && f.etiquetas[p.n]!.includes("becario-working");
      const causa = p.borrado ? "le quitaron la etiqueta al acabar otro" : p.cortado ? "el proceso murió al empezarlo" : p.empezo ? "empezó" : "nunca empezó";
      assert(p.contestado || p.retirado || sigue || visible || f.cola.includes(p.clave), `no se pierde un pedido: ${causa}`, `${p.clave} tuvo 👀 y desapareció sin respuesta`);
    }
  },
  repetidos(f) {
    for (const [clave, veces] of Object.entries(f.turnos)) {
      const pedido = clave.includes("@") ? 1 : f.puestas[Number(clave.split("#")[1])]!;
      assert(veces <= pedido, "no se trabaja dos veces", `${clave}: ${veces} veces, pedido ${pedido}`);
    }
  },
  tope(f, quieto) {
    assert(f.turnosHoy <= TOPE, "no pasa del tope del día", `${f.turnosHoy} trabajos hoy, el tope es ${TOPE}`);
    if (!quieto) return;
    assert(f.usado <= f.cobrable, "el tope no cobra de más", `cobró ${f.usado}, debía ${f.cobrable}`);
    assert(f.usado >= f.cobrable, "el tope no regala trabajos", `cobró ${f.usado}, debía ${f.cobrable}`);
  },
  working(f, quieto) {
    if (!quieto || !f.conoce) return;
    for (const [n, ls] of Object.entries(f.etiquetas)) {
      const espera = f.cola.some((k) => k.split("#")[1]!.split("@")[0] === n);
      assert(!ls.includes("becario-working") || espera, "nada queda en working", `#${n} sigue en becario-working sin nadie trabajando`);
    }
  },
};
