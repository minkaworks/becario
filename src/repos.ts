import { readFileSync } from "node:fs";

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

/** Repos configurados en el servidor, para los que no llevan `.github/becario.yml`. Mandan sobre él. */
export function localRepos(file: string | null): Repo[] {
  return file ? JSON.parse(readFileSync(file, "utf8")) : [];
}
