import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Carpeta de una instalación propia: app.json (la GitHub App), env (opciones) y, si hace falta, repos.json. */
export const HOME = process.env.BECARIO_HOME ?? process.env.JR_HOME ?? folder(join(homedir(), ".config"));

/** `becario`, o la carpeta `jr` de una instalación de antes. */
export function folder(root: string): string {
  const [now, old] = [join(root, "becario"), join(root, "jr")];
  return !existsSync(now) && existsSync(old) ? old : now;
}

/** Pone en `env` lo que falte. Una opción con su nombre de antes, `JR_X`, vale como `BECARIO_X`; si están las dos, gana la nueva. */
export function fill(env: Record<string, string | undefined>, more: Record<string, string | undefined>) {
  const add = (k: string, v: string | undefined) => void (v !== undefined && (env[k] ??= v));
  for (const [k, v] of Object.entries(more)) if (!k.startsWith("JR_")) add(k, v);
  for (const [k, v] of Object.entries(more)) if (k.startsWith("JR_")) add(k.replace("JR_", "BECARIO_"), v);
}
export const APP_FILE = join(HOME, "app.json");
export type App = { id: number; slug: string; pem: string };

export function parseEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/);
    if (m) out[m[1]!] = m[2]!.replace(/^(["'])(.*)\1$/, "$2");
  }
  return out;
}

export function readApp(): App | null {
  return existsSync(APP_FILE) ? JSON.parse(readFileSync(APP_FILE, "utf8")) : null;
}

/** El entorno manda: en un servidor con systemd no hace falta la carpeta. Se carga antes que config.ts. */
function load(env = process.env) {
  fill(env, { ...env });
  const file = join(HOME, "env");
  if (existsSync(file)) fill(env, parseEnv(readFileSync(file, "utf8")));
  if (env.GITHUB_TOKEN || env.GITHUB_APP_ID) return;
  const app = readApp();
  if (!app) return;
  env.GITHUB_APP_ID = String(app.id);
  env.GITHUB_APP_PRIVATE_KEY = app.pem;
  env.BECARIO_NAME ??= app.slug;
  env.STATE_DIRECTORY ??= HOME;
  const repos = join(HOME, "repos.json");
  if (existsSync(repos)) env.BECARIO_REPOS_FILE ??= repos;
}
load();
