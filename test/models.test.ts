import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import { checkEffort, checkModel, command, defaultModels, install, readReply, secrets } from "../src/models.ts";

test("un modelo pagado hay que pedirlo", () => {
  expect(checkModel("openrouter/a/b:free", false)).toBe("openrouter/a/b:free");
  expect(checkModel("opencode/a-free", false)).toBe("opencode/a-free");
  for (const m of ["openrouter/a/b", "openrouter/a/b-free", "opencode/a"]) expect(() => checkModel(m, false)).toThrow("is not free");
  expect(checkModel("openrouter/a/b", true)).toBe("openrouter/a/b");
  for (const m of ["a/b:free", "sin-origen", "toString/x", "claude-api/claude'; rm -rf /"]) expect(() => checkModel(m, true)).toThrow();
});

test("el plan de Claude solo entra en Claude Code; lo pagado por API puede ir por OpenCode, si se pide", () => {
  for (const m of ["openrouter/anthropic/claude-opus-5.6", "opencode/claude-opus-5-6"]) {
    expect(() => checkModel(m, false)).toThrow("is not free");
    expect(checkModel(m, true)).toBe(m);
    expect(command(m, false)).toContain("opencode run");
    expect(secrets([m])).not.toContain("CLAUDE_CODE_OAUTH_TOKEN");
  }
  expect(() => checkModel("claude-api/gpt-5", true)).toThrow();
  for (const m of ["claude-api/claude-opus-5-6", "claude-plan/claude-opus-5-6"]) {
    expect(checkModel(m, false)).toBe(m);
    expect(command(m, false)).toContain("claude -p");
    expect(command(m, false)).not.toContain("opencode");
  }
});

test("el orden sale de las llaves: créditos, plan y gratis", () => {
  const order = (env: Record<string, string>) => defaultModels(env).map((m) => m.split("/")[0]!);
  const [a, p, o] = [{ ANTHROPIC_API_KEY: "x" }, { CLAUDE_CODE_OAUTH_TOKEN: "x" }, { OPENROUTER_API_KEY: "x" }];
  expect(order({ ...o, ...p, ...a })).toEqual(["claude-api", "claude-plan", "openrouter", "openrouter"]);
  expect(order({ ...p, ...o })).toEqual(["claude-plan", "openrouter", "openrouter"]);
  expect(order({ ANTHROPIC_API_KEY_FILE: "/x", OPENROUTER_API_KEY: "" })).toEqual(["claude-api"]);
  expect(order({ ANTHROPIC_API_KEY: "", CLAUDE_CODE_OAUTH_TOKEN: "" })).toEqual(["openrouter", "openrouter"]);
  expect(defaultModels({ ...a, BECARIO_CLAUDE_MODEL: "claude-sonnet-5-6" })).toEqual(["claude-api/claude-sonnet-5-6"]);
  for (const m of defaultModels({ ...a, ...p, ...o })) expect(checkModel(m, false)).toBe(m);
  expect(secrets(defaultModels({ ...a, ...p, ...o }))).toEqual(["ANTHROPIC_API_KEY", "CLAUDE_CODE_OAUTH_TOKEN", "OPENROUTER_API_KEY"]);
});

test("Claude piensa poco, salvo que se pida más", () => {
  expect(command("claude-api/claude-x", false)).toContain("--effort low ");
  expect(command("claude-plan/claude-x", true, "high")).toContain("--effort high ");
  expect(checkEffort()).toBe("low");
  expect(() => checkEffort("mucho; rm")).toThrow("BECARIO_CLAUDE_EFFORT");
});

test("Claude Code se instala solo si hace falta", () => {
  expect(install(["openrouter/a:free"])).toBe("true");
  expect(install(["openrouter/a:free", "claude-plan/claude-x"])).toContain("claude.ai/install.sh");
  // Sin internet no se instala, y aun así la preparación sigue: queda GLM.
  const bin = mkdtempSync(join(tmpdir(), "becario-"));
  const r = Bun.spawnSync(["/bin/bash", "-c", `set -e\n${install(["claude-plan/claude-x"])}\necho sigue`], { env: { PATH: bin } });
  expect([r.exitCode, r.stdout.toString()]).toEqual([0, "sigue\n"]);
});

test("lee el resumen final de OpenCode entre avisos sueltos", () => {
  const out = 'aviso\n{"type":"text","part":{"text":"uno"}}\n{"type":"text","part":{"text":"dos"}}\n';
  expect(readReply(out)).toMatchObject({ summary: "dos", error: null, limited: false });
  expect(readReply('{"type":"error","error":{"name":"X"}}').error).toContain("X");
});

// Los mensajes son los que dio Claude Code 2.1.341 contra un servidor que respondía cada error.
test("lee la respuesta de Claude y distingue sin saldo, saturado y roto", () => {
  const result = (text: string, bad = true) => readReply(`{"type":"result","subtype":"success","is_error":${bad},"result":${JSON.stringify(text)}}`);
  expect(result("TITLE: x", false)).toEqual({ summary: "TITLE: x", error: null, limited: false, busy: false, resetsAt: null });
  for (const t of ["Credit balance is too low", "API Error: 400 You have reached your specified workspace API usage limits. You will regain access on 2027-02-01 at 00:00 UTC.", "You've hit your weekly limit · resets Mon 12:00am"])
    expect(result(t)).toMatchObject({ limited: true, busy: false });
  expect(result("API Error: 529 Overloaded")).toMatchObject({ limited: false, busy: true });
  expect(result("Invalid API key")).toMatchObject({ error: "Invalid API key", limited: false, busy: false });
  // Un resumen que habla de límites no es un límite.
  expect(result("Fixes the usage limit check", false).limited).toBe(false);
  expect(readReply('{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","resetsAt":1798822200}}').resetsAt).toBe(1798822200_000);
});
