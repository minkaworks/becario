// Quién atiende cada modelo y con qué llave. No lee config.ts: config.ts lo usa para armar su lista.

const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** Con qué se habla: el único servidor que ve la VM, y la variable de su llave, si pide una. */
type Source = { engine: "claude" | "opencode"; host: string; secret?: string };

const SOURCES: Record<string, Source> = {
  /** Llave de la API de Anthropic. Aquí entran los créditos mensuales de un plan Max, Ultra o Team. */
  "claude-api": { engine: "claude", host: "api.anthropic.com", secret: "ANTHROPIC_API_KEY" },
  /** La suscripción de Claude, con el token de `claude setup-token`. Gasta los mismos límites que su dueño. */
  "claude-plan": { engine: "claude", host: "api.anthropic.com", secret: "CLAUDE_CODE_OAUTH_TOKEN" },
  openrouter: { engine: "opencode", host: "openrouter.ai", secret: "OPENROUTER_API_KEY" },
  opencode: { engine: "opencode", host: "opencode.ai" },
};
const FREE: Record<string, string> = { opencode: "-free", openrouter: ":free" };

export const split = (model: string) => [model.slice(0, model.indexOf("/")), model.slice(model.indexOf("/") + 1)] as const;
export const source = (model: string): Source => SOURCES[split(model)[0]]!;
export const secrets = (models: string[]) => [...new Set(models.flatMap((m) => source(m).secret ?? []))];

/** `<origen>/<modelo>`. Claude va solo por su programa oficial. La llave de OpenRouter puede no tener tope: un modelo pagado exige pedirlo a propósito. */
export function checkModel(model: string, allowPaid: boolean): string {
  const [from, name] = split(model);
  if (!Object.hasOwn(SOURCES, from) || !/^[\w.:\/-]+$/.test(name)) throw new Error(`${model}: it must be <source>/<model>, and the source ${Object.keys(SOURCES).join(", ")}`);
  const claude = /claude|anthropic/i.test(name);
  if (source(model).engine === "claude") {
    if (!claude) throw new Error(`${model}: ${from} only runs Claude models`);
    return model;
  }
  if (claude) throw new Error(`${model}: Claude does not run inside OpenCode; use claude-api/… or claude-plan/…`);
  if (!allowPaid && !model.endsWith(FREE[from]!)) throw new Error(`${model} is not free; set BECARIO_ALLOW_PAID=1 if you mean it`);
  return model;
}

/** El código privado solo va a Claude: un modelo gratis puede guardar lo que lee. */
export const privateModels = (models: string[]) => models.filter((m) => source(m).engine === "claude");

type Env = Record<string, string | undefined>;
export const hasSecret = (env: Env, name: string) => Boolean(env[name] || env[`${name}_FILE`]);

/** Sin BECARIO_MODELS, el orden sale de las llaves que haya: primero los créditos, luego el plan y al final lo gratis. */
export function defaultModels(env: Env): string[] {
  const claude = env.BECARIO_CLAUDE_MODEL || "claude-opus-5-6";
  const paid = ["claude-api", "claude-plan"].filter((s) => hasSecret(env, SOURCES[s]!.secret!)).map((s) => `${s}/${claude}`);
  const free = ["openrouter/z-ai/glm-5.3:free", "openrouter/nvidia/nemotron-3-ultra-550b-a55b:free"];
  return hasSecret(env, "OPENROUTER_API_KEY") || paid.length === 0 ? [...paid, ...free] : paid;
}

/** Fija: una versión nueva puede cambiar el formato de salida. */
const CLAUDE_CODE = "2.1.358";
/** Con internet y sin llaves, antes de leer el issue. Una imagen que ya lo trae se queda con el suyo. Si no se deja instalar, sigue: los demás modelos no lo necesitan. */
export const install = (models: string[]) =>
  models.some((m) => source(m).engine === "claude")
    ? `command -v claude >/dev/null || { curl -fsSL --retry 3 https://claude.ai/install.sh | bash -s -- ${CLAUDE_CODE} >/dev/null 2>&1 && ln -sf /root/.local/bin/claude /usr/local/bin/claude; } || echo "no pude instalar Claude Code" >&2`
    : "true";

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** Cuánto piensa Claude. Un bug con su prueba rara vez pide más que `low`, y lo demás cuesta tiempo y saldo. */
export function checkEffort(effort = "low"): string {
  if (!EFFORTS.includes(effort)) throw new Error(`BECARIO_CLAUDE_EFFORT must be ${EFFORTS.join(", ")}`);
  return effort;
}

/** La orden que atiende `$PROMPT`. `resume`: sigue la sesión anterior. */
export function command(model: string, resume: boolean, effort = "low"): string {
  const [, name] = split(model);
  const ask = `"$(echo "$PROMPT" | base64 -d)"`;
  if (source(model).engine === "opencode") return `opencode run ${resume ? "--continue " : ""}--format json --print-logs -m ${q(model)} ${ask}`;
  // IS_SANDBOX: sin él no acepta trabajar sin permisos como root. Las herramientas van contadas: la búsqueda web sale por el
  // servidor de Anthropic aunque la VM no tenga internet. De la configuración del repo no se lee nada que ejecute algo.
  return `env IS_SANDBOX=1 DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1 claude -p ${resume ? "--continue " : ""}--output-format stream-json --verbose --model ${q(name)} --effort ${effort} --tools Bash,Read,Edit,Write --dangerously-skip-permissions --setting-sources user --strict-mcp-config -- ${ask}`;
}

/** Cómo se ve, mientras corre, que ya no hay cupo. En Claude, también que empezó a cobrar uso extra fuera del plan. */
export const limitPattern = (model: string) =>
  source(model).engine === "claude"
    ? `^\\{"type":"rate_limit_event","rate_limit_info":\\{("status":"rejected"|.*"isUsingOverage":true)`
    : `(stream error|"type":"error").*(usage limit|rate limit|quota|insufficient credit)`;

/** Claude no escribe nada mientras piensa o corre la suite: necesita más margen antes de darlo por colgado. */
export const stallSeconds = (model: string) => (source(model).engine === "claude" ? 660 : 300);

const NO_QUOTA = /credit balance is too low|usage limits?\b|hit your .*limit|spend limit|requires? usage credits|usage credits required/i;
const OVERLOADED = /overloaded|temporarily limiting|\b(429|529)\b/i;

export type Reply = { summary: string; error: string | null; limited: boolean; busy: boolean; resetsAt: number | null };

/** Lo que dejó escrito el modelo: su último texto, el error si lo hubo, y cuándo vuelve el cupo si lo dice. */
export function readReply(jsonl: string): Reply {
  const r: Reply = { summary: "", error: null, limited: false, busy: false, resetsAt: null };
  for (const line of jsonl.split("\n")) {
    let e: any;
    try {
      e = JSON.parse(line);
    } catch {
      continue; // los dos mezclan avisos que no son JSON
    }
    // OpenCode
    if (e?.type === "text" && typeof e.part?.text === "string") r.summary = e.part.text;
    if (e?.type === "error") r.error = JSON.stringify(e.error ?? e).slice(0, 300);
    // Claude
    if (e?.type === "rate_limit_event" && typeof e.rate_limit_info?.resetsAt === "number") r.resetsAt = e.rate_limit_info.resetsAt * 1000;
    if (e?.type !== "result") continue;
    const text = typeof e.result === "string" ? e.result : "";
    if (!e.is_error) {
      r.summary = text;
      continue;
    }
    const error = (text || String(e.subtype)).slice(0, 300);
    r.error = error;
    r.limited = NO_QUOTA.test(error);
    r.busy = !r.limited && OVERLOADED.test(error);
  }
  return r;
}
