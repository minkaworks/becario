import { config } from "./config.ts";
import type { Bound, Machine, Out, Provider } from "./machine.ts";
import { microsandbox } from "./microsandbox.ts";
import { hasSecret } from "./models.ts";

const providers: Record<string, Provider> = { microsandbox };
export const addSandboxes = (more: Record<string, Provider>) => void Object.assign(providers, more);

export function provider(): Provider {
  const found = Object.hasOwn(providers, config.sandbox) ? providers[config.sandbox] : undefined;
  if (!found) throw new Error(`BECARIO_SANDBOX must be ${Object.keys(providers).join(" or ")}`);
  if (config.registryTokens.size > 0 && !found.bindsTokens) throw new Error(`BECARIO_REGISTRY_TOKENS does not work with BECARIO_SANDBOX=${config.sandbox}`);
  if (!found.keepsTokens)
    for (const { name } of [...config.registryTokens.values()].flat())
      if (!hasSecret(process.env, name)) throw new Error(`${name} is missing, and BECARIO_REGISTRY_TOKENS names it`);
  return found;
}

export const isOurs = (name: string | null | undefined, bot = config.name) => new RegExp(`^${bot}-\\d+(-\\d+)?$`).test(name ?? "");

/** ¿Puede haber una VM nuestra olvidada? Al arrancar, y cuando una no se dejó borrar: ocupa 2 GB hasta que se barre. */
export const orphans = { maybe: true };

export const vmName = (number: number) => `${config.name}-${number}`;

/** Las VMs de los trabajos en curso, y si ya terminaron de crearse. */
const live = new Map<string, boolean>();
export const isReady = (number: number) => live.get(vmName(number)) === true;
/** Nuestra y de ningún trabajo en curso. Las copias de una VM llevan su nombre y un número más. */
export const isOrphan = (name: string | null | undefined) => isOurs(name) && ![...live.keys()].some((vm) => name === vm || name!.startsWith(`${vm}-`));

export class Sandbox implements AsyncDisposable {
  /** Tras cerrar la red ya no hay llave, pero un `.npmrc` que nombra la variable falla si no existe. */
  private gone: Record<string, string> = {};
  private constructor(private name: string, private vm: Machine, private tokens: Bound[]) {}

  static async create(name: string, image?: string, tokens: Bound[] = []): Promise<Sandbox> {
    live.set(name, false);
    try {
      const vm = await provider().create(name, image, tokens);
      live.set(name, true);
      return new Sandbox(name, vm, tokens);
    } catch (e) {
      live.delete(name);
      throw e;
    }
  }

  exec(script: string, seconds: number, env: Record<string, string> = {}): Promise<Out> {
    return this.vm.exec(script, seconds, { ...this.gone, ...env });
  }

  async must(what: string, script: string, seconds: number, env?: Record<string, string>): Promise<string> {
    const r = await this.exec(script, seconds, env);
    if (r.code !== 0) throw new Error(`${what} falló (${r.code}): ${(r.stderr || r.stdout).slice(-400)}`);
    return r.stdout;
  }

  async lock(host: string, secret?: string) {
    await this.vm.close(host, secret);
    this.gone = Object.fromEntries(this.tokens.map((t) => [t.name, "not-available"]));
    const leak = await this.exec("curl -s -m 5 -o /dev/null https://github.com", 20);
    if (leak.code === 0) throw new Error("la VM todavía tiene salida a internet");
    // Sin curl el control de arriba no diría nada.
    if (leak.code === 127) throw new Error("la imagen no trae curl");
  }

  async [Symbol.asyncDispose]() {
    await this.vm.remove().catch((e) => {
      orphans.maybe = true;
      console.error("no pude borrar la VM, la barro luego:", e instanceof Error ? e.message : e);
    });
    live.delete(this.name);
  }
}
