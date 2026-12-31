import type { Provider } from "./machine.ts";

export type Extension = {
  /** Proveedores de VMs propios. Se eligen con JR_SANDBOX, igual que `microsandbox`. */
  sandboxes?: Record<string, Provider>;
  /** Opciones por defecto, con los nombres de las variables de entorno. El entorno y la carpeta de la instalación mandan. */
  defaults?: Record<string, string>;
};

/** La línea de comandos. Todo se carga aquí adentro, porque config.ts lee las opciones al importarse. */
export async function start({ sandboxes = {}, defaults = {} }: Extension = {}, argv = process.argv.slice(2)) {
  const [command = "run", ...args] = argv;
  try {
    await import("./home.ts");
    for (const [k, v] of Object.entries(defaults)) process.env[k] ??= v;
    const vms = async () => (await import("./sandbox.ts")).addSandboxes(sandboxes);
    if (command === "run") {
      await vms();
      await (await import("./bot.ts")).serve();
    } else if (command === "once") {
      await vms();
      process.exit((await (await import("./bot.ts")).once()) ? 0 : 1);
    } else if (command === "init") await (await import("./setup.ts")).init(args);
    else if (command === "doctor") {
      await vms();
      const checks = await (await import("./setup.ts")).doctor();
      for (const c of checks) console.log(`${c.ok ? "✓" : "✗"} ${c.name}${c.fix ? `\n    → ${c.fix}` : ""}`);
      process.exit(checks.every((c) => c.ok) ? 0 : 1);
    } else if (command === "service") {
      const { self, service } = await import("./setup.ts");
      console.log(service(process.env.USER ?? "root", self(), process.env.PATH ?? ""));
    } else {
      console.error("usage: run | once | init --name <bot-name> [--org <organization>] | doctor | service");
      process.exit(2);
    }
  } catch (e) {
    console.error(e instanceof Error ? e.message : e);
    process.exit(1);
  }
}
