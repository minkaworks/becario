// Reglas puras. Todo lo que sale de un issue o de la VM es hostil hasta que pasa por aquí.

export type Change = { path: string; mode: "100644" | "100755"; content: string | null };

export type Approval = {
  labeledBy: string | null;
  labeledAt: string | null;
  permission: string;
  lastEditedAt: string | null;
};

/** Devuelve por qué NO se trabaja el issue, o null si está aprobado. */
export function rejection(a: Approval): string | null {
  if (!a.labeledBy || !a.labeledAt) return "I cannot tell who added the label";
  // Las plantillas de issue pueden poner etiquetas en nombre de un desconocido.
  if (!canWrite(a.permission)) return "the label was not added by someone with write access";
  if (a.lastEditedAt && a.lastEditedAt >= a.labeledAt) return "the issue was edited after it was approved";
  return null;
}

export type Remark = { author: string; body: string; at: string; editedAt: string | null; where?: string };

/** De una revisión solo cuenta lo que escribió gente con permiso, después del último commit y antes de aprobar, sin ediciones posteriores. */
export function approvedRemarks(all: Remark[], writers: Set<string>, since: string, until: string): Remark[] {
  return all
    .filter((r) => r.body.trim() && writers.has(r.author) && r.at > since && r.at <= until && (!r.editedAt || r.editedAt <= until))
    .sort((a, b) => a.at.localeCompare(b.at));
}

export const canWrite = (permission: string) => ["admin", "maintain", "write"].includes(permission);

const MAX_FILES = 15;
/** Lo que escribió el modelo, y los archivos enteros que se suben. Lo primero lo mide la VM, que puede mentir; lo segundo no. */
const MAX_ADDED = 300_000;
const MAX_BYTES = 5_000_000;
// Archivos que ejecutan algo en CI, en la máquina de quien revisa o en su agente.
const FORBIDDEN = [
  /^\.github\//i, /^\.gitlab-ci/i, /^\.circleci\//i, /(^|\/)\.git(\/|$|modules$|attributes$)/i, /(^|\/)\.husky\//i,
  /(^|\/)\.(vscode|idea|claude|cursor|opencode|codex|devcontainer)\//i, /(^|\/)(CLAUDE|AGENTS)\.md$/i, /(^|\/)opencode\.jsonc?$/i,
  /(^|\/)\.(env|envrc|npmrc|yarnrc|mcp)(\.|$)/i, /(^|\/)(Makefile|Dockerfile|compose\.ya?ml|docker-compose\.ya?ml)$/i,
  /(^|\/)(package\.json|package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|go\.(mod|sum)|Cargo\.(toml|lock)|build\.rs|pyproject\.toml|setup\.py|conftest\.py)$/i,
];

/** Valida lo que la VM dice que cambió. Lanza si algo no cuadra. */
export function parseChanges(raw: string): Change[] {
  const list: unknown = JSON.parse(raw);
  if (!Array.isArray(list)) throw new Error("la VM no devolvió una lista");
  if (list.length > MAX_FILES) throw new Error(`cambió ${list.length} archivos; el máximo es ${MAX_FILES}`);
  let bytes = 0;
  let written = 0;
  const seen = new Set<string>();
  return list.map((item) => {
    const { path, mode, content, added } = item as Record<string, unknown>;
    if (typeof path !== "string" || !/^[\w.@+ \-/[\]()]+$/.test(path) || path.split("/").some((p) => p === "" || p === "." || p === ".."))
      throw new Error("ruta inválida");
    if (FORBIDDEN.some((re) => re.test(path))) throw new Error(`no puede tocar ${path}`);
    if (seen.has(path)) throw new Error(`${path} está repetido`);
    seen.add(path);
    if (mode !== "100644" && mode !== "100755") throw new Error(`${path} no es un archivo normal`);
    if (content !== null && typeof content !== "string") throw new Error(`${path} no tiene contenido`);
    const size = content?.length ?? 0;
    const own = typeof added === "number" ? added : size;
    bytes += size;
    written += own;
    if (bytes > MAX_BYTES || written > MAX_ADDED) throw new Error(`el cambio es demasiado grande: se pasa con ${path}, que suma ${Math.ceil(own / 1000)} KB`);
    return { path, mode, content };
  });
}

/** Deja lo que falló: fuera las pruebas que pasaron y los avisos de cada herramienta. Si no queda nada, la salida entera. */
export function onlyFailures(output: string): string {
  const noise = /\.\.\. (ok|ignored)$|^\s*(✓|✔|ok \d+|\(pass\)|--- PASS|=== (RUN|PAUSE|CONT)|PASS\b|ok\s+\S+\s+([\d.]+s|\(cached\))|running \d+ tests?$|test result: ok|note: run with `RUST_BACKTRACE)|\bPASSED\b/;
  const kept = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").split("\n").filter((l) => !noise.test(l)).join("\n").replace(/\n\s*\n\s*\n+/g, "\n\n").trim();
  return kept || output;
}

/** Cómo marca una falla cada corredor, de la seña más segura a la que también puede salir en un aviso cualquiera. */
const MARKS = [/\bpanicked at\b/g, /^[ \t]*--- FAIL\b/gm, /^[ \t]*\(fail\)/gm, /^[ \t]*not ok\b/gm, /\bFAILED\b/g, /^[ \t]*Expected:/gm, /^[ \t]*\w*error:/gim];

const marked = (text: string) => MARKS.filter((m) => text.search(m) >= 0).length;

/** El trozo de `size` caracteres con más señas distintas de falla; sin ninguna, el final. */
function aroundFailure(text: string, size: number): string {
  if (text.length <= size) return text;
  let [start, most] = [text.length - size, 0];
  for (const { index } of MARKS.flatMap((m) => [...text.matchAll(m)])) {
    const from = Math.max(0, Math.min(index - Math.floor(size / 3), text.length - size));
    const count = marked(text.slice(from, from + size));
    if (count > most) [start, most] = [from, count];
  }
  return `${start > 0 ? "…" : ""}${text.slice(start, start + size)}${start + size < text.length ? "…" : ""}`;
}

/** La falla puede estar en cualquiera de las dos salidas: si solo una la marca, va esa; si no, van ambas, y lo que una no usa lo aprovecha la otra. */
export function failureOf(r: { stdout: string; stderr: string }, max: number): string {
  const all = [r.stdout, r.stderr].map((s) => onlyFailures(s).trim()).filter(Boolean);
  const failed = all.filter((s) => marked(s) > 0);
  const [a = "", b] = failed.length ? failed : all;
  const room = max - 5; // el salto entre las dos y un «…» por cada corte
  if (b === undefined) return aroundFailure(a, room);
  const share = (other: string) => Math.max(Math.floor(room / 2), room - other.length);
  return `${aroundFailure(a, share(b))}\n${aroundFailure(b, share(a))}`;
}

/** Salida de un programa de la VM para mostrarla: dentro de un bloque de código GitHub no enlaza ni avisa a nadie. */
export function codeBlock(text: string, max = 1500): string {
  const clean = text.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, "").replace(/[^\P{C}\n\t]/gu, "").replace(/`{3,}|~{3,}/g, "′′′").trim();
  const cut = clean.length > max ? `…${clean.slice(-max)}` : clean;
  return `\`\`\`text\n${cut}\n\`\`\``;
}

/**
 * Quien aprueba lee el issue ya dibujado: lo que GitHub no muestra (comentarios HTML, caracteres invisibles) tampoco lo lee el modelo.
 * Dentro de un bloque de código sí se ve, así que ahí se queda.
 */
export function visibleText(body: string): string {
  return body
    .replace(/[^\P{C}\n\t]/gu, "")
    .replace(/(^ {0,3}```[^`\n]*\n[\s\S]*?(?:^ {0,3}```|$(?![\s\S])))|<!--[\s\S]*?(?:-->|$(?![\s\S]))/gm, (_, code) => code ?? "")
    .trim();
}

/** Un fallo que se puede contar en el issue: `message` va al log, porque puede traer salida de la VM. */
export class Failure extends Error {
  /** `outside`: no fue el modelo, sino su cupo o su servicio. Con otra cuenta el mismo modelo sí puede. */
  constructor(readonly reason: string, message: string, readonly outside = false) {
    super(message);
  }
}

/** Texto del modelo listo para publicarse: sin menciones, enlaces, HTML ni órdenes de cierre. */
export function safeText(text: string, max = 2500): string {
  return text
    .replace(/[^\P{C}\n\t]/gu, "")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\b(?:https?:\/\/|www\.)\S+/gi, "(link removed)")
    // Con un espacio invisible deja de ser HTML, y se lee igual dentro de `código`, donde `&lt;` saldría tal cual.
    .replace(/<(?=[a-z/!?])/gi, "<\u200b")
    .replace(/@(?=\w)/g, "@\u200b")
    .replace(/#(?=\d)/g, "#\u200b")
    .slice(0, max)
    .trim();
}
