import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("al reiniciar no suelta la cola guardada antes de conocer los repos", async () => {
  const dir = mkdtempSync(join(tmpdir(), "becario-"));
  const jobs = [{ repo: "o/r", number: 7, pull: false }];
  writeFileSync(join(dir, "estado.json"), JSON.stringify({ day: "", used: 0, seen: {}, jobs }));
  // GitHub no contesta: el proceso real nunca llega a saber qué repos hay.
  const p = Bun.spawn(["bun", "-e", `globalThis.fetch = async () => { throw new Error("sin red") };
    // Barrer deja una marca: así se sabe que el trabajador llegó a arrancar.
    const mine = { sweep: () => Bun.write("${dir}/arranco", ""), hasRoom: async () => true };
    await (await import("${import.meta.dir}/../src/index.ts")).start({ sandboxes: { mine } }, ["run"]);`], {
    env: { PATH: process.env.PATH, HOME: dir, BECARIO_HOME: dir, STATE_DIRECTORY: dir, BECARIO_SANDBOX: "mine", BECARIO_POLL_SECONDS: "1", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "x" },
    stdout: "ignore", stderr: "ignore",
  });
  await Bun.sleep(1500);
  p.kill();
  await p.exited;
  expect(existsSync(join(dir, "arranco"))).toBe(true);
  expect(JSON.parse(readFileSync(join(dir, "estado.json"), "utf8")).jobs).toEqual(jobs);
});

test("mientras el proveedor no conteste, sigue intentando barrer lo olvidado", async () => {
  const dir = mkdtempSync(join(tmpdir(), "becario-"));
  const p = Bun.spawn(["bun", "-e", `globalThis.fetch = async () => { throw new Error("sin red") };
    Bun.sleep = () => new Promise((r) => setTimeout(r, 50));
    let n = 0;
    const mine = { sweep: async () => { if (++n < 3) throw new Error("caído"); await Bun.write("${dir}/barrio", String(n)); setTimeout(() => Bun.write("${dir}/final", String(n)).then(() => process.exit()), 400); }, hasRoom: async () => true };
    await (await import("${import.meta.dir}/../src/index.ts")).start({ sandboxes: { mine } }, ["run"]);`], {
    env: { PATH: process.env.PATH, HOME: dir, BECARIO_HOME: dir, BECARIO_SANDBOX: "mine", GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: "x" },
    stdout: "ignore", stderr: "ignore", timeout: 10_000,
  });
  await p.exited;
  // Dos fallos, un acierto, y ni una barrida de más.
  expect(readFileSync(join(dir, "final"), "utf8")).toBe("3");
}, 15_000);
