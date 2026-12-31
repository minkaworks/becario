const env = process.env;
const num = (name: string, fallback: number) => {
  const n = Number(env[name] ?? fallback);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a positive number`);
  return n;
};
const list = (s: string | undefined) => (s ?? "").split(",").map((x) => x.trim()).filter(Boolean);

export const config = {
  /** Cómo se le menciona y cómo firma. Es el slug de su GitHub App. */
  name: env.BECARIO_NAME ?? "becario",
  label: env.BECARIO_LABEL ?? "becario",
  sandbox: env.BECARIO_SANDBOX ?? "microsandbox",
  /** Cuentas donde trabaja, además de la dueña de la App. La App puede ser pública: sin esto, un extraño la instala y usa tus VMs. */
  owners: list(env.BECARIO_OWNERS).map((o) => o.toLowerCase()),
  reposFile: env.BECARIO_REPOS_FILE ?? null,
  // En orden: si uno falla o se acaba su cupo gratis, sigue el siguiente.
  models: list(env.BECARIO_MODELS ?? "openrouter/z-ai/glm-5.3:free,openrouter/nvidia/nemotron-3-ultra-550b-a55b:free")
    .map((m) => freeModel(m, env.BECARIO_ALLOW_PAID === "1")),
  /** Primero un test que falle: con GLM subió de 4 a 6 aciertos en 9 bugs reales. El revisor en otra sesión va apagado: con GLM gratis se quedó sin tiempo las dos veces que se midió. */
  phases: { reproduce: env.BECARIO_REPRODUCE !== "0", review: env.BECARIO_REVIEW === "1" },
  maxPerDay: num("BECARIO_MAX_PER_DAY", 5),
  agentSeconds: num("BECARIO_AGENT_SECONDS", 900),
  pollSeconds: num("BECARIO_POLL_SECONDS", 10),
  listen: env.BECARIO_LISTEN ?? null,
  /** Lo pone systemd (StateDirectory). Sin él, la cola y el conteo viven en memoria. */
  stateFile: env.STATE_DIRECTORY ? `${env.STATE_DIRECTORY}/estado.json` : null,
};

/** `<proveedor>/<modelo>`. La llave de OpenRouter puede no tener tope de gasto: un modelo pagado exige pedirlo a propósito. */
export function freeModel(model: string, allowPaid: boolean): string {
  const free = { opencode: "-free", openrouter: ":free" }[model.split("/")[0]!];
  if (!free) throw new Error(`${model}: the provider must be opencode or openrouter`);
  if (!allowPaid && !model.endsWith(free)) throw new Error(`${model} is not free; set BECARIO_ALLOW_PAID=1 if you mean it`);
  return model;
}
