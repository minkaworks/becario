import { checkEffort, checkModel, defaultModels, useGateway } from "./models.ts";
import { parseDeps, parseRegistries } from "./repos.ts";

const env = process.env;
useGateway(env);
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
  privateDeps: parseDeps(env.BECARIO_PRIVATE_DEPS),
  registryTokens: parseRegistries(env.BECARIO_REGISTRY_TOKENS),
  reposFile: env.BECARIO_REPOS_FILE ?? null,
  // En orden: si uno falla o se queda sin cupo, sigue el siguiente.
  models: (env.BECARIO_MODELS ? list(env.BECARIO_MODELS) : defaultModels(env)).map((m) => checkModel(m, env.BECARIO_ALLOW_PAID === "1")),
  effort: checkEffort(env.BECARIO_CLAUDE_EFFORT || undefined),
  /** Primero un test que falle: con GLM subió de 4 a 6 aciertos en 9 bugs reales. El revisor en otra sesión va apagado: con GLM gratis se quedó sin tiempo las dos veces que se midió. */
  phases: { reproduce: env.BECARIO_REPRODUCE !== "0", review: env.BECARIO_REVIEW === "1" },
  /** Retomar solo un PR suyo con el CI en rojo. Nadie lo pide cada vez, así que se puede apagar. */
  fixCi: env.BECARIO_FIX_CI !== "0",
  maxPerDay: num("BECARIO_MAX_PER_DAY", 5),
  /** Trabajos a la vez, cada uno en su VM. */
  maxParallel: num("BECARIO_MAX_PARALLEL", 1),
  agentSeconds: num("BECARIO_AGENT_SECONDS", 900),
  /** El `setup` y cada corrida de la suite. Compilar un repo grande de Rust pasa de siete minutos. */
  setupSeconds: num("BECARIO_SETUP_SECONDS", 420),
  testSeconds: num("BECARIO_TEST_SECONDS", 400),
  pollSeconds: num("BECARIO_POLL_SECONDS", 10),
  listen: env.BECARIO_LISTEN ?? null,
  /** Lo pone systemd (StateDirectory). Sin él, la cola y el conteo viven en memoria. */
  stateFile: env.STATE_DIRECTORY ? `${env.STATE_DIRECTORY}/estado.json` : null,
};
