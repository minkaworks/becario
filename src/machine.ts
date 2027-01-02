// Lo que implementa un proveedor de VMs. No lee config.ts: una extensión lo importa antes de que exista la configuración.

export type Out = { stdout: string; stderr: string; code: number };

/** Una llave que la VM usa sin verla: recibe una falsa en la variable `name`, que se cambia por la real solo hacia `host`. */
export type Bound = { name: string; host: string };

/** Una máquina desechable. Se borra siempre, también si algo falla. */
export interface Machine {
  exec(script: string, seconds: number, env?: Record<string, string>): Promise<Out>;
  /** Desde aquí solo se habla con `host`. `secret`: la variable de la llave que pide; la VM recibe una falsa que se cambia por la real afuera, y pierde la anterior. */
  close(host: string, secret?: string): Promise<void>;
  remove(): Promise<void>;
}

export interface Provider {
  /** `tokens`: llaves que valen hasta el primer `close`. Solo llegan si el proveedor declara `bindsTokens`. */
  create(name: string, image?: string, tokens?: Bound[]): Promise<Machine>;
  /** Sabe cumplir lo que promete `Bound`. Sin esto, el bot no arranca con tokens de registros: nunca entra uno real a la VM. */
  bindsTokens?: true;
  /** Guarda él las llaves de registros. Sin esto, tienen que estar en el entorno del bot. */
  keepsTokens?: true;
  /** ¿Cabe otra máquina ahora? */
  hasRoom(): Promise<boolean>;
  /** Borra las que dejó una corrida cortada. `ours` dice si un nombre es de una VM de este bot: las demás no se tocan. */
  sweep(ours: (name: string | null | undefined) => boolean): Promise<void>;
}

const MAX_OUTPUT = 20 << 20;

/** Lo que recibe un programa hijo: nunca la llave de la GitHub App. */
export function childEnv(env: Record<string, string | undefined>, extra: Record<string, string>, keep: string[] = []): Record<string, string> {
  const out: Record<string, string> = { ...extra };
  for (const k of ["PATH", "HOME", "LANG", ...keep]) if (env[k]) out[k] = env[k]!;
  return out;
}

export async function runCommand(argv: string[], env: Record<string, string>, seconds: number): Promise<Out> {
  const p = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: seconds * 1000, maxBuffer: MAX_OUTPUT });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { stdout, stderr, code };
}
