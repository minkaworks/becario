import { config } from "./config.ts";
import type { Machine, Out, Provider } from "./machine.ts";
import { microsandbox } from "./microsandbox.ts";

const providers: Record<string, Provider> = { microsandbox };
export const addSandboxes = (more: Record<string, Provider>) => void Object.assign(providers, more);

export function provider(): Provider {
  const found = Object.hasOwn(providers, config.sandbox) ? providers[config.sandbox] : undefined;
  if (!found) throw new Error(`BECARIO_SANDBOX must be ${Object.keys(providers).join(" or ")}`);
  return found;
}

export const isOurs = (name: string | null | undefined, bot = config.name) => new RegExp(`^${bot}-\\d+(-\\d+)?$`).test(name ?? "");

/** ¿Puede haber una VM nuestra olvidada? Al arrancar, y cuando una no se dejó borrar: ocupa 2 GB hasta que se barre. */
export const orphans = { maybe: true };

export class Sandbox implements AsyncDisposable {
  private constructor(private vm: Machine) {}

  static async create(name: string, image?: string): Promise<Sandbox> {
    return new Sandbox(await provider().create(name, image));
  }

  exec(script: string, seconds: number, env: Record<string, string> = {}): Promise<Out> {
    return this.vm.exec(script, seconds, env);
  }

  async must(what: string, script: string, seconds: number, env?: Record<string, string>): Promise<string> {
    const r = await this.exec(script, seconds, env);
    if (r.code !== 0) throw new Error(`${what} falló (${r.code}): ${(r.stderr || r.stdout).slice(-400)}`);
    return r.stdout;
  }

  async lock(host: string, secret?: string) {
    await this.vm.close(host, secret);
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
  }
}
