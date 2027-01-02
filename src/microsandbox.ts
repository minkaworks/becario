import { readFileSync } from "node:fs";
import { availableParallelism, freemem } from "node:os";
import { type Bound, childEnv, type Machine, type Out, type Provider, runCommand } from "./machine.ts";

// Fija: una versión nueva cambia el comportamiento del modelo y su formato de salida.
const OPENCODE = "1.19.6";
const IMAGE = "node:24-bookworm";
const SIZE = ["-c", String(Math.min(4, availableParallelism())), "-m", "2G", "--max-duration", "5h", "-q"];

/** La llave, de la variable `name` o del archivo que diga `name_FILE`. */
function readSecret(name: string): string {
  const file = process.env[`${name}_FILE`];
  const value = process.env[name] || (file ? readFileSync(file, "utf8").trim() : "");
  if (!value) throw new Error(`${name} is missing`);
  return value;
}

const cli = (args: string[], seconds: number, extra: Record<string, string> = {}): Promise<Out> =>
  runCommand(["msb", ...args], childEnv(process.env, extra, ["MSB_HOME"]), seconds);

async function ok(args: string[], seconds: number, extra?: Record<string, string>): Promise<string> {
  const r = await cli(args, seconds, extra);
  if (r.code !== 0) throw new Error(`msb ${args[0]}: ${(r.stderr || r.stdout).slice(-300)}`);
  return r.stdout;
}

const exec = (vm: string, script: string, seconds: number, env: Record<string, string> = {}) =>
  cli(["exec", "-q", "--timeout", `${seconds}s`, ...Object.entries(env).flatMap(([k, v]) => ["-e", `${k}=${v}`]), vm, "--", "bash", "-c", script], seconds + 30);

/**
 * microVMs en esta misma máquina (Linux con KVM, o Mac con Apple Silicon).
 * La red de una VM encendida no se puede cambiar: para cerrarla se copia el disco y se arranca otra con la red ya cerrada.
 */
export const microsandbox: Provider = {
  bindsTokens: true,
  async create(name, image = IMAGE, tokens: Bound[] = []): Promise<Machine> {
    let vm = name;
    let copies = 0;
    const remove = async () => {
      await cli(["rm", "--force", vm], 60);
      if (copies > 0) await cli(["snapshot", "rm", "--all", name], 60);
    };
    const bound = tokens.length ? ["--tls-intercept", ...tokens.flatMap((t) => ["--secret", `${t.name}@${t.host}`])] : [];
    await ok(["create", image, "--name", name, ...SIZE, ...bound], 600, Object.fromEntries(tokens.map((t) => [t.name, readSecret(t.name)])));
    const got = await exec(name, `set -e; for c in git curl; do command -v $c >/dev/null || { echo "la imagen no trae $c" >&2; exit 1; }; done
      curl -fsSL --retry 3 https://opencode.ai/install | VERSION=${OPENCODE} bash >/dev/null 2>&1; ln -sf /root/.opencode/bin/opencode /usr/local/bin/opencode; opencode --version`, 240);
    if (got.code !== 0) {
      await remove();
      throw new Error(`no pude preparar ${image}: ${got.stderr.slice(-300)}`);
    }
    return {
      exec: (script, seconds, env) => exec(vm, script, seconds, env),
      async close(host, secret) {
        const key = secret ? { [secret]: readSecret(secret) } : {};
        // La copia se hace una vez, antes de que el modelo toque nada: el de respaldo parte de limpio.
        if (copies === 0) {
          await exec(vm, "sync", 60);
          await ok(["stop", vm], 60);
          await ok(["snapshot", "create", name, "--sandbox", vm, "--name", "listo"], 120);
        }
        const next = `${name}-${++copies}`;
        await ok(["create", "--from-snapshot", name, "--checkpoint", "listo", "--name", next, ...SIZE,
          "--net-default", "deny", "--net-rule", `allow@${host}:tcp:443`, "--tls-intercept",
          ...(secret ? ["--secret", `${secret}@${host}`] : [])], 120, key);
        const old = vm;
        vm = next;
        await ok(["rm", "--force", old], 60);
      },
      remove,
    };
  },
  hasRoom: async () => process.platform === "darwin" || memAvailable() >= 2560 * 1024 * 1024,
  async sweep(ours) {
    for (const s of JSON.parse(await ok(["ls", "--format", "json"], 30))) if (ours(s.name)) await ok(["rm", "--force", s.name], 60);
    for (const g of (await ok(["snapshot", "ls", "-q"], 30)).split("\n")) if (ours(g.trim())) await ok(["snapshot", "rm", "--all", g.trim()], 60);
  },
};

function memAvailable(): number {
  const m = readFileSync("/proc/meminfo", "utf8").match(/^MemAvailable:\s+(\d+) kB/m);
  return m ? Number(m[1]) * 1024 : freemem();
}
