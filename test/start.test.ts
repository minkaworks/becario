import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isOurs } from "../src/sandbox.ts";
import { Health } from "../src/health.ts";
import { childEnv } from "../src/machine.ts";

/** Un proceso aparte: config.ts lee las opciones una sola vez. */
function layer(extension: string, env: Record<string, string> = {}, file = "") {
  const dir = mkdtempSync(join(tmpdir(), "becario-"));
  writeFileSync(join(dir, "env"), file);
  const p = Bun.spawnSync(["bun", "-e", `
    const { start } = await import("${import.meta.dir}/../src/index.ts");
    process.exit = (() => {});
    globalThis.fetch = async () => { throw new Error("sin red") };
    await start(${extension}, ["doctor"]);
    const { config } = await import("${import.meta.dir}/../src/config.ts");
    console.log(JSON.stringify([config.name, config.sandbox]));`], { env: { PATH: process.env.PATH!, HOME: dir, BECARIO_HOME: dir, ...env } });
  return { out: p.stdout.toString(), err: p.stderr.toString() };
}
const last = (s: string) => JSON.parse(s.trim().split("\n").at(-1)!);

test("una capa encima trae su proveedor y sus opciones, y el entorno manda", () => {
  const mine = `{ sandboxes: { mine: {} }, defaults: { BECARIO_NAME: "otro", BECARIO_SANDBOX: "mine" } }`;
  expect(last(layer(mine).out)).toEqual(["otro", "mine"]);
  expect(last(layer(mine, { BECARIO_NAME: "entorno" }, "BECARIO_SANDBOX=microsandbox\n").out)).toEqual(["entorno", "microsandbox"]);
  expect(last(layer(mine, { JR_NAME: "entorno" }, "JR_SANDBOX=microsandbox\n").out)).toEqual(["entorno", "microsandbox"]);
  expect(last(layer("{}").out)).toEqual(["becario", "microsandbox"]);
}, 20_000);

test("un proveedor que no existe se dice al arrancar", () => {
  for (const name of ["nada", "toString"]) expect(layer("{ sandboxes: { mine: {} } }", { BECARIO_SANDBOX: name }).err).toContain("BECARIO_SANDBOX must be microsandbox or mine");
}, 20_000);

test("solo reconoce como suyas las VMs con su nombre y un número", () => {
  expect(["bot-3", "bot-3-1", "bot", "t3", null, "x-bot-3", "bot-3-1-1"].map((n) => isOurs(n, "bot"))).toEqual([true, true, false, false, false, false, false]);
});

test("un programa hijo no recibe las llaves del bot", () => {
  expect(childEnv({ PATH: "/bin", GITHUB_TOKEN: "x", GITHUB_APP_PRIVATE_KEY: "y", KEPT: "z" }, { EXTRA: "t" }, ["KEPT"])).toEqual({ PATH: "/bin", EXTRA: "t", KEPT: "z" });
});

test("se declara atascado si las rondas fallan o un issue se pasa de tiempo", () => {
  let t = 0;
  const h = new Health(100, () => t);
  expect(h.healthy(500)).toBe(true);
  t = 150;
  expect(h.healthy(500)).toBe(false);
  h.start("a/b#1");
  t = 600;
  h.ok(); // la vigilancia sigue mientras trabaja
  expect(h.healthy(500)).toBe(true);
  t = 700;
  expect(h.healthy(500)).toBe(false);
  h.finish("a/b#1", "done");
  h.ok();
  expect(h.healthy(500)).toBe(true);
  expect(h.recent[0]).toMatchObject({ issue: "a/b#1", result: "done" });
});
