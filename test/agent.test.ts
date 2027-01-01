import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentScript, BUSY, LIMIT, opencodeConfig, STALLED } from "../src/agent.ts";
import { limitPattern } from "../src/models.ts";

/** Corre el guion de verdad, con un OpenCode de mentira. */
async function watch(body: string, seconds = 20, stall = 20, model = "openrouter/a/b:free") {
  const dir = mkdtempSync(join(tmpdir(), "becario-"));
  writeFileSync(join(dir, "oc"), `#!/bin/bash\n${body}`);
  chmodSync(join(dir, "oc"), 0o755);
  const script = agentScript(dir, "./oc 'a b'", seconds, limitPattern(model), stall).replaceAll("/root/", `${dir}/`);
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
  const c = JSON.parse(opencodeConfig(["claude-api/claude-x", "openrouter/a/b:free", "openrouter/c:free"]));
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

test.concurrent("Claude: corta al acabarse el plan o si empieza a cobrar uso extra, y no por leer la palabra", async () => {
  const event = (info: string) => `{"type":"rate_limit_event","rate_limit_info":{${info}}}`;
  const say = (line: string, end: string) => watch(`echo '${line}'; ${end}`, 20, 20, "claude-plan/claude-x");
  const [out, extra, fine] = await Promise.all([
    say(event('"status":"rejected","resetsAt":1'), "exec sleep 30"),
    say(event('"status":"allowed","isUsingOverage":true'), "exec sleep 30"),
    say(`${event('"status":"allowed","overageStatus":"rejected","isUsingOverage":false')}\n{"type":"user","text":"stream error: rate limit quota"}`, "sleep 3; exit 0"),
  ]);
  expect([out.code, extra.code, fine.code]).toEqual([LIMIT, LIMIT, 0]);
  for (const r of [out, extra]) expect(r.ms).toBeLessThan(12_000);
}, 15_000);

test("el esfuerzo llega también a Claude por OpenRouter, y no toca a los demás", () => {
  const c = JSON.parse(opencodeConfig(["openrouter/anthropic/claude-x", "openrouter/z/glm:free"], "high"));
  expect(c.provider.openrouter.models).toEqual({ "anthropic/claude-x": { options: { reasoning: { effort: "high" } } }, "z/glm:free": {} });
});
