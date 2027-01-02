import type { Out, Provider } from "../src/machine.ts";

type Turn = { say?: string; fail?: number; err?: string; /** Lo que escribe el agente, tal cual. */ raw?: string };
/** Lo que responde la VM, en orden; lo último de cada lista se repite. */
export type Plan = { agent: Turn[]; changes: object[][]; suite: number[] };

/** Un proveedor de mentira que anota cada llamada. Entra por el mismo sitio que uno de verdad. */
export const vm = { log: [] as string[][], limits: [] as { script: string; seconds: number }[], plan: { agent: [], changes: [], suite: [] } as Plan };

export const isAgent = (script: string) => /opencode run|claude -p/.test(script) && !script.startsWith("pkill");
const next = <T>(list: T[]): T => (list.length > 1 ? list.shift()! : list[0]!);
const out = (code: number, stdout = "", stderr = ""): Out => ({ code, stdout, stderr });

function answer(script: string): Out {
  if (script.includes("curl -s -m 5")) return out(7);
  if (isAgent(script)) {
    const a = next(vm.plan.agent);
    if (a.raw) return out(a.fail ?? 0, a.raw);
    if (!a.fail && script.includes("claude -p")) return out(0, JSON.stringify({ type: "result", is_error: false, result: a.say }));
    return a.fail ? out(a.fail, "", a.err) : out(0, JSON.stringify({ type: "text", part: { text: a.say } }));
  }
  if (script.includes("opencode /root/cambios.mjs")) return out(0, JSON.stringify(next(vm.plan.changes)));
  if (/SUITE'?$/.test(script)) {
    const code = next(vm.plan.suite);
    return out(code, code ? "prueba rota" : "");
  }
  return out(0);
}

export const fake: Provider = {
  bindsTokens: true,
  async create(name, _image, tokens = []) {
    vm.log.push(["create", name, ...tokens.map((t) => `${t.name}@${t.host}`)]);
    return {
      async exec(script, seconds, env = {}) {
        vm.limits.push({ script, seconds });
        vm.log.push(["exec", ...Object.entries(env).map(([k, v]) => `${k}=${v}`), script]);
        return answer(script);
      },
      close: async (host, secret = "") => void vm.log.push(["close", secret, host]),
      remove: async () => void vm.log.push(["remove", name]),
    };
  },
  hasRoom: async () => true,
  sweep: async () => {},
};
