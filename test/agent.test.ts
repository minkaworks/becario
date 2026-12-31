import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentScript, BUSY, LIMIT, opencodeConfig, STALLED } from "../src/agent.ts";

/** Corre el guion de verdad, con un OpenCode de mentira. */
async function watch(body: string, seconds = 20, stall = 20) {
  const dir = mkdtempSync(join(tmpdir(), "becario-"));
  writeFileSync(join(dir, "oc"), `#!/bin/bash\n${body}`);
  chmodSync(join(dir, "oc"), 0o755);
  const script = agentScript(dir, "./oc 'a b'", seconds, stall).replaceAll("/root/", `${dir}/`);
  const started = Date.now();
  const p = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { out, code, ms: Date.now() - started };
}

test.concurrent("devuelve la salida y el código cuando termina solo", async () => {
  const r = await watch('echo "[$1]"; exit 3');
  expect(r).toMatchObject({ out: "[a b]\n", code: 3 });
});

test.concurrent("distingue un modelo saturado de uno que falla", async () => {
  const say = (m: string) => watch(`echo '{"type":"error","error":{"data":{"message":"${m}"}}}'; exit 1`);
  const [busy, broken] = await Promise.all([say("x is temporarily rate-limited upstream. Please retry shortly"), say("otra cosa")]);
  expect(busy.code).toBe(BUSY);
  expect(broken.code).toBe(1);
});

test("OpenCode no puede usar otro modelo, ni para el título", () => {
  const c = JSON.parse(opencodeConfig(["openrouter/a/b:free", "openrouter/c:free"]));
  expect(c.small_model).toBe("openrouter/a/b:free");
  expect(c.enabled_providers).toEqual(["openrouter"]);
  expect(c.provider.openrouter.whitelist).toEqual(["a/b:free", "c:free"]);
});

test.concurrent("corta enseguida un modelo sin cupo, uno colgado y uno que se pasa de tiempo", async () => {
  const [limit, stuck, late] = await Promise.all([
    watch(`echo 'level=ERROR message="stream error" error.error="AI_APICallError: Free usage limit reached. X"' >&2; exec sleep 30`),
    watch("echo hola; exec sleep 30", 20, 2),
    watch("while true; do echo .; sleep 0.5; done", 3),
  ]);
  expect(limit).toMatchObject({ code: LIMIT });
  expect(stuck).toMatchObject({ code: STALLED, out: "hola\n" });
  expect(late.code).toBe(124);
  for (const r of [limit, stuck, late]) expect(r.ms).toBeLessThan(12_000);
}, 15_000);
