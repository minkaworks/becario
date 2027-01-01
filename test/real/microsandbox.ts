// Prueba con microVMs de verdad, sin modelo ni llaves reales: `make real`. Necesita msb y KVM (o una Mac con Apple Silicon).
import { microsandbox as provider } from "../../src/microsandbox.ts";

const KEY = "sk-de-mentira-pero-secreta";
process.env.OPENROUTER_API_KEY = KEY;
const NAME = "becario-real-1";
const ours = (n: string | null | undefined) => /^becario-real-\d+(-\d+)?$/.test(n ?? "");
const left = () => {
  const out = (args: string[]) => Bun.spawnSync(["msb", ...args]).stdout.toString();
  return [...JSON.parse(out(["ls", "--format", "json"])).map((s: { name: string }) => s.name), ...out(["snapshot", "ls", "-q"]).split("\n").map((s) => s.trim())].filter(ours);
};
const started = Date.now();
let failed = 0;
const check = (what: string, ok: boolean, detail = "") => {
  if (!ok) failed++;
  console.log(`${ok ? "✓" : "✗"} ${what} (${Math.round((Date.now() - started) / 1000)} s)${ok ? "" : `\n    ${detail}`}`);
};

await provider.sweep(ours);
check("hay memoria para una VM", await provider.hasRoom());
const vm = await provider.create(NAME);
try {
  const say = async (script: string) => {
    const r = await vm.exec(script, 60);
    return { ...r, all: `${r.code} ${r.stdout} ${r.stderr}`.trim() };
  };
  const open = (url: string) => say(`curl -sS -m 15 -o /dev/null ${url}`);

  const code = await say("echo hola; exit 7");
  check("devuelve la salida y el código del comando", code.code === 7 && code.stdout.trim() === "hola", code.all);
  const before = await open("https://github.com");
  check("antes de cerrar hay internet", before.code === 0, before.all);
  await say("echo sigue > /root/marca");

  await vm.close("openrouter.ai", "OPENROUTER_API_KEY");
  const blocked = await open("https://github.com");
  check("cerrada: no llega a GitHub", blocked.code !== 0 && blocked.code !== 127, blocked.all);
  const model = await open("https://openrouter.ai/api/v1/models");
  check("cerrada: llega al proveedor del modelo", model.code === 0, model.all);
  const kept = await say("cat /root/marca; opencode --version");
  check("conserva el disco y OpenCode", kept.code === 0 && kept.stdout.startsWith("sigue"), kept.all);
  const seen = await say("env; cat /proc/1/environ | tr '\\0' '\\n'");
  check("la VM no ve la llave", seen.stdout.includes("OPENROUTER_API_KEY=") && !seen.stdout.includes(KEY), "la llave real está en el entorno, o no hay ninguna");

  // Otra copia, como cuando entra el modelo de respaldo. Este sitio repite lo que recibe: así se ve qué llave salió.
  await say("echo sucio > /root/marca");
  await vm.close("postman-echo.com", "OPENROUTER_API_KEY");
  const clean = await say("cat /root/marca");
  check("el modelo de respaldo parte de limpio", clean.stdout.trim() === "sigue", clean.all);
  const echo = await say(`curl -sS -m 20 -H "authorization: Bearer $OPENROUTER_API_KEY" https://postman-echo.com/headers`);
  check("afuera la llave falsa se cambia por la real", echo.stdout.includes(KEY), echo.all);
} finally {
  await vm.remove();
}
check("no deja nada al terminar", left().length === 0, left().join(" "));
await provider.create(NAME);
await provider.sweep(ours);
check("barre lo que dejó una corrida cortada", left().length === 0, left().join(" "));
process.exit(failed ? 1 : 0);
