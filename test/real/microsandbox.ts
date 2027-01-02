// Prueba con microVMs de verdad, sin modelo ni llaves reales: `make real`. Necesita msb y KVM (o una Mac con Apple Silicon).
import { opencodeConfig } from "../../src/agent.ts";
import { command, install, readReply, secrets, source, useGateway } from "../../src/models.ts";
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
  const MODELS = ["claude-api/claude-opus-5-6", "claude-plan/claude-opus-5-6"];
  const installed = await vm.exec(`${install(MODELS)}\nclaude --version`, 300);
  check("instala Claude Code", installed.code === 0 && installed.stdout.includes("Claude Code"), `${installed.code} ${installed.stdout} ${installed.stderr}`);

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

  // `claude -p` tal como lo corre el bot. Con una llave inventada, Anthropic la rechaza: eso prueba que el programa acepta la llave
  // falsa de la VM, confía en el certificado de microsandbox y llega. Con una de verdad en el entorno, tiene que responder.
  for (const model of MODELS) {
    const [secret] = secrets([model]) as [string];
    const real = process.env[secret];
    process.env[secret] ||= secret === "ANTHROPIC_API_KEY" ? "sk-ant-api03-de-mentira" : "sk-ant-oat01-de-mentira";
    await vm.close("api.anthropic.com", secret);
    const r = await vm.exec(`mkdir -p /root/x && cd /root/x && ${command(model, false)}`, 120, { PROMPT: btoa("Create hi.txt with the word hi, then reply DONE") });
    const reply = readReply(r.stdout);
    const wrote = await say("cat /root/x/hi.txt");
    const ok = real ? reply.error === null && wrote.stdout.trim() === "hi" : /401|invalid|authenticat/i.test(reply.error ?? "") && /"api_error_status":401/.test(r.stdout);
    check(`${model}: ${real ? "trabaja" : "llega a Anthropic, que rechaza la llave inventada"}`, ok, `${r.code} ${reply.error} ${r.stdout.slice(-600)} ${r.stderr.slice(-300)}`);
  }

  // OpenRouter hace de gateway: habla los dos idiomas. OpenCode tiene que conocer el proveedor sin bajar nada.
  const key = process.env.GATEWAY_TEST_KEY;
  for (const api of ["openai", "anthropic"]) {
    process.env.BECARIO_GATEWAY_KEY = key || "sk-or-v1-de-mentira";
    useGateway({ BECARIO_GATEWAY_URL: "https://openrouter.ai/api/v1", BECARIO_GATEWAY_KEY: "x", BECARIO_GATEWAY_API: api });
    const model = "gateway/z-ai/glm-5.3:free";
    await vm.close(source(model).host, source(model).secret);
    const r = await vm.exec(`mkdir -p /root/x /root/.config/opencode && echo "$CONFIG" | base64 -d > /root/.config/opencode/opencode.json && cd /root/x && git init -q && ${command(model, false)}`, 180,
      { CONFIG: btoa(opencodeConfig([model])), PROMPT: btoa("Create hi.txt with the word hi, then reply DONE") });
    const reply = readReply(r.stdout);
    const wrote = await say("cat /root/x/hi.txt");
    const ok = key ? reply.error === null && wrote.stdout.trim() === "hi" : /"statusCode":401/.test(r.stdout);
    check(`gateway ${api}: ${key ? "trabaja" : "llega, y rechaza la llave inventada"}`, ok, `${r.code} ${reply.error} ${r.stdout.slice(-600)} ${r.stderr.slice(-300)}`);
  }
} finally {
  await vm.remove();
}

// La llave de un registro: el `setup` la usa sin verla. Este servidor repite lo que recibe.
const TOKEN = "token-de-registro-secreto";
process.env.ECHO_TOKEN = TOKEN;
// GitHub Packages pide entrar hasta para un paquete público, así que sirve de registro privado.
const packages = process.env.PACKAGES_TEST_TOKEN;
process.env.NODE_AUTH_TOKEN = packages || "ghp_de_mentira";
const reg = await provider.create(NAME, undefined, [{ name: "ECHO_TOKEN", host: "postman-echo.com" }, { name: "NODE_AUTH_TOKEN", host: "npm.pkg.github.com" }]);
try {
  const say = async (script: string, seconds = 60) => {
    const r = await reg.exec(script, seconds);
    return { ...r, all: `${r.code} ${r.stdout.slice(-600)} ${r.stderr.slice(-600)}`.trim() };
  };
  const env = await say("env; cat /proc/1/environ | tr '\\0' '\\n'");
  check("registro: la VM no ve las llaves", env.stdout.includes("ECHO_TOKEN=") && ![TOKEN, packages].some((t) => t && env.stdout.includes(t)), "una llave real está en el entorno, o no hay ninguna");
  const bearer = await say('curl -sS -m 20 -H "authorization: Bearer $ECHO_TOKEN" https://postman-echo.com/headers');
  check("registro: la real sale hacia su servidor", bearer.stdout.includes(TOKEN), bearer.all);
  const basic = await say('curl -sS -m 20 -u "ana:$ECHO_TOKEN" https://postman-echo.com/headers');
  check("registro: también como contraseña", basic.stdout.includes(btoa(`ana:${TOKEN}`)), basic.all);
  const other = await say('curl -sS -m 20 -H "authorization: Bearer $ECHO_TOKEN" https://httpbingo.org/headers');
  check("registro: la real no sale hacia otro servidor", !other.all.includes(TOKEN), other.all);
  const npm = await say(`mkdir -p /root/n && cd /root/n && npm init -y >/dev/null && printf '%s\\n' '@github:registry=https://npm.pkg.github.com' '//npm.pkg.github.com/:_authToken=\${NODE_AUTH_TOKEN}' > .npmrc && npm install --ignore-scripts --no-audit --no-fund is-odd @github/catalyst; code=$?; ls node_modules/@github; exit $code`, 120);
  check(`registro: npm ${packages ? "instala de GitHub Packages y del registro público" : "llega a GitHub Packages, que rechaza la llave inventada"}`, packages ? npm.code === 0 && npm.stdout.includes("catalyst") : /E401|401/.test(npm.all), npm.all);
  const pip = await say("apt-get update -qq >/dev/null && apt-get install -y -qq python3-pip >/dev/null 2>&1; pip download --no-deps -q -d /tmp/p six && ls /tmp/p", 120);
  check("registro: pip sigue bajando de PyPI", pip.stdout.includes("six"), pip.all);

  await reg.close("postman-echo.com");
  const after = await say('echo "[$ECHO_TOKEN]"; curl -sS -m 20 -H "authorization: Bearer $ECHO_TOKEN" https://postman-echo.com/headers; ls /root/n/node_modules/@github');
  check("registro: al cerrar la red ya no hay llave, y queda lo instalado", after.stdout.startsWith("[]") && !after.stdout.includes(TOKEN) && (!packages || after.stdout.includes("catalyst")), after.all);
} finally {
  await reg.remove();
}
check("no deja nada al terminar", left().length === 0, left().join(" "));
await provider.create(NAME);
await provider.sweep(ours);
check("barre lo que dejó una corrida cortada", left().length === 0, left().join(" "));
process.exit(failed ? 1 : 0);
