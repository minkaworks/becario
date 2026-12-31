import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** `init` de verdad en otro proceso; solo es de mentira la respuesta de GitHub. */
test("init crea la App, guarda la llave y rechaza lo que no pidió", async () => {
  const home = join(mkdtempSync(join(tmpdir(), "becario-")), "becario");
  const free = Bun.serve({ port: 0, fetch: () => new Response() });
  const port = free.port!;
  await free.stop(true);
  const run = () => Bun.spawn(["bun", "-e", `
    globalThis.fetch = async (url) => url === "https://api.github.com/app-manifests/bueno/conversions"
      ? Response.json({ id: 7, slug: "mi-bot", pem: "LLAVE", client_secret: "sobra" }) : new Response("", { status: 404 });
    const { init } = await import("${import.meta.dir}/../src/setup.ts");
    await init(["--name", "mi-bot", "--org", "mi-org", "--port", "${port}"]).catch((e) => { console.log(e.message); process.exit(1); });`],
    { env: { PATH: process.env.PATH!, HOME: home, BECARIO_HOME: home }, stdout: "pipe", stderr: "inherit" });
  const p = run();
  const out = p.stdout.getReader();
  let said = new TextDecoder().decode((await out.read()).value);
  expect(said).toContain(`http://localhost:${port}`);
  const at = `http://127.0.0.1:${port}`;

  const html = await (await fetch(at)).text();
  const action = html.match(/action="([^"]+)"/)![1]!;
  expect(action).toStartWith("https://github.com/organizations/mi-org/settings/apps/new?state=");
  const sent = JSON.parse(html.match(/value="([^"]+)"/)![1]!.replaceAll("&quot;", '"').replaceAll("&amp;", "&"));
  expect(sent).toMatchObject({ name: "mi-bot", public: false, redirect_url: `http://localhost:${port}/done` });
  const state = new URL(action).searchParams.get("state")!;

  // Otra página abierta en el navegador no puede colar su App.
  expect((await fetch(`${at}/done?code=bueno&state=otro`)).status).toBe(400);
  expect((await fetch(`${at}/done?code=../x&state=${state}`)).status).toBe(400);
  // Un código vencido no guarda nada, y se puede volver a intentar.
  expect((await fetch(`${at}/done?code=vencido&state=${state}`)).status).toBe(502);
  expect(existsSync(join(home, "app.json"))).toBe(false);

  const done = await (await fetch(`${at}/done?code=bueno&state=${state}`)).text();
  expect(done).toContain("https://github.com/apps/mi-bot/installations/new");
  expect(done).not.toContain("LLAVE");
  for (let r = await out.read(); !r.done; r = await out.read()) said += new TextDecoder().decode(r.value);
  expect(await p.exited).toBe(0);
  expect(said).not.toContain("LLAVE");
  expect(JSON.parse(readFileSync(join(home, "app.json"), "utf8"))).toEqual({ id: 7, slug: "mi-bot", pem: "LLAVE" });
  expect(statSync(join(home, "app.json")).mode & 0o777).toBe(0o600);

  // Una segunda vez no pisa la llave.
  const again = run();
  expect(await new Response(again.stdout).text()).toContain("already exists");
  expect(await again.exited).toBe(1);
}, 20_000);
