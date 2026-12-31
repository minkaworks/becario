import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv } from "../src/home.ts";
import { manifest, save, self, service } from "../src/setup.ts";

test("la App pide lo mínimo y nace privada", () => {
  const m = manifest("mi-bot", 1);
  expect(m.public).toBe(false);
  expect(m.default_permissions).toEqual({ contents: "write", issues: "write", pull_requests: "write", metadata: "read" });
});

test("guarda la llave solo para su dueño y no pisa las opciones", () => {
  const dir = join(mkdtempSync(join(tmpdir(), "jr-")), "jr");
  save({ id: 1, slug: "b", pem: "p" }, dir);
  expect(statSync(join(dir, "app.json")).mode & 0o777).toBe(0o600);
  expect(statSync(dir).mode & 0o777).toBe(0o700);
  Bun.spawnSync(["sh", "-c", `echo X=1 > ${dir}/env`]);
  save({ id: 2, slug: "b", pem: "p" }, dir);
  expect(readFileSync(join(dir, "env"), "utf8")).toBe("X=1\n");
});

test("lee el archivo de opciones", () => {
  expect(parseEnv('# nota\nA=1\n B = "dos tres" \nC=\nmal\nd=4\n')).toEqual({ A: "1", B: "dos tres", C: "" });
});

test("la unidad no lleva llaves", () => {
  expect(service("ana", "/bin/jr", "/bin")).toContain("ExecStart=/bin/jr run");
});

test("la unidad arranca este programa, compilado o con Bun", () => {
  expect(self("/$bunfs/root/becario", "/opt/becario")).toBe("/opt/becario");
  expect(self("/src/main.ts", "/bin/bun")).toBe("/bin/bun /src/main.ts");
});
