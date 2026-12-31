import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Carpeta de una instalación propia: app.json (la GitHub App), env (opciones) y, si hace falta, repos.json. */
export const HOME = process.env.JR_HOME ?? join(homedir(), ".config", "jr");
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
  const file = join(HOME, "env");
  if (existsSync(file)) for (const [k, v] of Object.entries(parseEnv(readFileSync(file, "utf8")))) env[k] ??= v;
  if (env.GITHUB_TOKEN || env.GITHUB_APP_ID) return;
  const app = readApp();
  if (!app) return;
  env.GITHUB_APP_ID = String(app.id);
  env.GITHUB_APP_PRIVATE_KEY = app.pem;
  env.JR_NAME ??= app.slug;
  env.STATE_DIRECTORY ??= HOME;
  const repos = join(HOME, "repos.json");
  if (existsSync(repos)) env.JR_REPOS_FILE ??= repos;
}
load();
