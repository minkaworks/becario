import { readFileSync } from "node:fs";
import type { Bound } from "./machine.ts";

export const REPO_FILE = ".github/becario.yml";
/** El nombre de antes: se sigue leyendo si no está el nuevo. */
const OLD_REPO_FILE = ".github/jr.yml";
export type Repo = { repo: string; setup: string; test: string; testFiles: string; image?: string };

const TESTS = String.raw`(^|/)(tests?|__tests__|specs?)/|[._-](test|spec)s?\.[^/]+$|(^|/)test_[^/]+$`;

export const readRepoFile = async (gh: { file(path: string): Promise<string | null> }) => (await gh.file(REPO_FILE)) ?? gh.file(OLD_REPO_FILE);

/** `.github/becario.yml`, siempre de la rama principal: solo lo cambia quien ya puede escribir en el repo, y corre dentro de la VM. */
export function parseRepo(repo: string, yaml: string): Repo {
  const v = Bun.YAML.parse(yaml) as Record<string, unknown> | null;
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error("it must have `test:`");
  const extra = Object.keys(v).find((k) => !["setup", "test", "test_files", "image"].includes(k));
  if (extra) throw new Error(`unknown key \`${extra}\``);
  const text = (k: string, fallback: string) => {
    const s = v[k] ?? fallback;
    if (typeof s !== "string" || s.length > 8000) throw new Error(`\`${k}\` must be text`);
    return s.trim();
  };
  const test = text("test", "");
  if (!test) throw new Error("`test` is missing");
  const testFiles = text("test_files", TESTS);
  new RegExp(testFiles);
  const image = text("image", "");
  if (image && !/^[\w./:@-]+$/.test(image)) throw new Error("`image` is not a valid image");
  return { repo, setup: text("setup", "true"), test, testFiles, ...(image && { image }) };
}

/**
 * `org/app:org/lib+org/ui,org/web:org/ui`: qué repos privados puede bajar el `setup` de cada uno. Lo decide quien corre el bot:
 * si lo dijera el repo, quien escribe en él leería otros a los que no tiene acceso.
 */
export function parseDeps(text = ""): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const name = /^[\w-]+\/[\w.-]+$/;
  for (const entry of text.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [repo = "", list = "", ...rest] = entry.split(":").map((s) => s.trim());
    const deps = list.split("+").map((s) => s.trim());
    if (rest.length || ![repo, ...deps].every((r) => name.test(r))) throw new Error(`BECARIO_PRIVATE_DEPS: "${entry}" must look like org/app:org/lib+org/other`);
    const owner = (r: string) => r.split("/")[0]!.toLowerCase();
    // Un permiso de GitHub es de una sola cuenta.
    const other = deps.find((d) => owner(d) !== owner(repo));
    if (other) throw new Error(`BECARIO_PRIVATE_DEPS: ${other} and ${repo} must have the same owner`);
    out.set(repo.toLowerCase(), [...new Set([...(out.get(repo.toLowerCase()) ?? []), ...deps])]);
  }
  return out;
}

/** Nombres que ya usan el bot, sus motores o el sistema. */
const TAKEN = /^(BECARIO|JR|GITHUB_APP|ANTHROPIC|CLAUDE|OPENROUTER|OPENCODE|MSB|GIT|LD)_|^(GITHUB_TOKEN|PATH|HOME|LANG|PROMPT|CONFIG|COLLECTOR)$/;

/** `org/app:NODE_AUTH_TOKEN@npm.pkg.github.com+PIP_TOKEN@pypi.example.com`: con qué llave entra el `setup` de cada repo a un registro. También lo decide quien corre el bot. */
export function parseRegistries(text = "", has: (name: string) => boolean = () => true): Map<string, Bound[]> {
  const out = new Map<string, Bound[]>();
  for (const entry of text.split(",").map((s) => s.trim()).filter(Boolean)) {
    const [, repo, list] = entry.match(/^([\w-]+\/[\w.-]+)\s*:\s*(.+)$/) ?? [];
    const tokens = (list ?? "").split("+").map((s) => s.trim().match(/^([A-Z][A-Z0-9_]*)@([a-z0-9-]+(?:\.[a-z0-9-]+)+)$/));
    if (!repo || tokens.some((t) => !t)) throw new Error(`BECARIO_REGISTRY_TOKENS: "${entry}" must look like org/app:NODE_AUTH_TOKEN@npm.pkg.github.com`);
    const all = [...(out.get(repo.toLowerCase()) ?? []), ...tokens.map((t) => ({ name: t![1]!, host: t![2]! }))];
    for (const { name } of all) {
      if (TAKEN.test(name)) throw new Error(`BECARIO_REGISTRY_TOKENS: ${name} is reserved, use another name`);
      if (all.filter((t) => t.name === name).length > 1) throw new Error(`BECARIO_REGISTRY_TOKENS: ${name} is twice in ${repo}`);
      if (!has(name)) throw new Error(`${name} is missing, and BECARIO_REGISTRY_TOKENS names it`);
    }
    out.set(repo.toLowerCase(), all);
  }
  return out;
}

/** Repos configurados en el servidor, para los que no llevan `.github/becario.yml`. Mandan sobre él. */
export function localRepos(file: string | null): Repo[] {
  return file ? JSON.parse(readFileSync(file, "utf8")) : [];
}
