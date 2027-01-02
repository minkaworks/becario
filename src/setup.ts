import { chmodSync, existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { APP_FILE, HOME, readApp } from "./home.ts";
import { hasSecret, secrets } from "./models.ts";

const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;");

export function manifest(name: string, port: number) {
  return {
    name,
    url: "https://github.com",
    description: "Fixes approved issues in disposable sandboxes and opens draft pull requests.",
    redirect_url: `http://localhost:${port}/done`,
    public: false,
    default_permissions: { contents: "write", issues: "write", pull_requests: "write", metadata: "read", checks: "read", actions: "read" },
  };
}

const page = (body: string, status = 200) =>
  new Response(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Set up your bot</title>
<style>:root{color-scheme:light dark}body{font:17px/1.5 system-ui;max-width:32rem;margin:12vh auto;padding:0 16px}button,a.b{display:inline-block;font:inherit;font-weight:600;padding:12px 20px;border:0;border-radius:8px;background:#5319e7;color:#fff;text-decoration:none;cursor:pointer}</style>${body}`,
    { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

/** Crea la GitHub App del bot. GitHub entrega la llave a esta máquina: nadie la copia a mano. */
export async function init(args: string[]) {
  const value = (flag: string) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined);
  const org = value("--org");
  const name = value("--name");
  if (!name || !/^[a-z0-9][a-z0-9-]{1,32}$/i.test(name)) throw new Error("usage: init --name <bot-name> [--org <organization>] [--port <port>]   (the name must be unique on GitHub)");
  if (org && !/^[\w-]+$/.test(org)) throw new Error("--org is not a valid organization");
  if (existsSync(APP_FILE)) throw new Error(`${APP_FILE} already exists. Move it away to create another bot`);
  const port = Number(value("--port") ?? 4747);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("--port must be a number from 1024 to 65535");
  const state = crypto.randomUUID();
  const target = org ? `https://github.com/organizations/${org}/settings/apps/new` : "https://github.com/settings/apps/new";
  const done = Promise.withResolvers<void>();
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/")
        return page(`<h1>Create ${escape(name)}</h1><p>A private GitHub App${org ? ` in <b>${escape(org)}</b>` : ""}. It can read and write code, issues and pull requests, only in the repositories where you install it.</p>
<form method="post" action="${target}?state=${state}"><input type="hidden" name="manifest" value="${escape(JSON.stringify(manifest(name, port)))}"><button>Create on GitHub</button></form>`);
      if (url.pathname !== "/done") return page("<p>Not found.</p>", 404);
      const code = url.searchParams.get("code") ?? "";
      if (url.searchParams.get("state") !== state || !/^[\w-]+$/.test(code)) return page("<p>That answer is not valid. Start again.</p>", 400);
      const res = await fetch(`https://api.github.com/app-manifests/${code}/conversions`, { method: "POST", headers: { accept: "application/vnd.github+json", "user-agent": "becario" } });
      if (!res.ok) return page(`<p>GitHub answered ${res.status}. Start again.</p>`, 502);
      const app = (await res.json()) as { id: number; slug: string; pem: string };
      save(app);
      console.log(`Created ${app.slug}. Now install it: https://github.com/apps/${app.slug}/installations/new`);
      setTimeout(done.resolve, 1000);
      return page(`<h1>${escape(app.slug)} is ready</h1><p>Its key is saved on this computer. Install it in the repositories where it will work.</p><a class="b" href="https://github.com/apps/${app.slug}/installations/new">Install</a>`);
    },
  });
  console.log(`Open http://localhost:${port}`);
  await done.promise;
  await server.stop();
  console.log(`\nNext:\n1. Add .github/becario.yml to each repository:\n\n   test: npm test\n\n2. Check the setup: doctor\n3. Start it: run (or: service, for a systemd unit)`);
}

export function save(app: { id: number; slug: string; pem: string }, home = HOME) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  chmodSync(home, 0o700);
  writeFileSync(join(home, "app.json"), JSON.stringify({ id: app.id, slug: app.slug, pem: app.pem }), { mode: 0o600 });
  if (existsSync(join(home, "env"))) return;
  writeFileSync(join(home, "env"), ENV, { mode: 0o600 });
}

/** Las llaves que haya deciden el orden. Una vacía no cuenta. */
const ENV = `# Fill in the ones you have. The bot uses them in this order, and moves on when one runs out.

# 1. Claude API: https://platform.claude.com/settings/keys
#    Max, Ultra and Team plans include monthly credits. Turn off auto-reload so it can never charge you.
ANTHROPIC_API_KEY=

# 2. Your Claude plan: the token that \`claude setup-token\` prints. It spends the same limits you use.
CLAUDE_CODE_OAUTH_TOKEN=

# 3. Free models on OpenRouter: https://openrouter.ai/keys
OPENROUTER_API_KEY=

# Or your own gateway or model provider, if it speaks the OpenAI or Anthropic API. It goes before the others.
# BECARIO_GATEWAY_URL=https://gateway.example.com/v1
# BECARIO_GATEWAY_KEY=
# BECARIO_GATEWAY_MODELS=model-name

BECARIO_MAX_PER_DAY=5
`;

type Check = { name: string; ok: boolean; fix?: string };

/** Qué falta para que funcione, y cómo arreglarlo. */
export async function doctor(): Promise<Check[]> {
  const { config } = await import("./config.ts");
  const { authFrom, GitHub } = await import("./github.ts");
  const { parseRepo, readRepoFile, REPO_FILE } = await import("./repos.ts");
  const { provider } = await import("./sandbox.ts");
  provider(); // un BECARIO_SANDBOX que no existe se dice aquí, no al primer issue
  const checks: Check[] = [{ name: `models, in order: ${config.models.join(", ")}`, ok: true }];
  const add = (name: string, ok: boolean, fix?: string) => void checks.push({ name, ok, ...(!ok && { fix }) });

  if (config.sandbox === "microsandbox") {
    const msb = Bun.which("msb");
    add("microsandbox is installed", Boolean(msb), "curl -fsSL https://install.microsandbox.dev | sh");
    if (process.platform === "linux") add("this user can use KVM", canOpen("/dev/kvm"), "enable virtualization, then: sudo usermod -aG kvm $USER (and log in again)");
    if (msb) add("microsandbox can run", Bun.spawnSync(["msb", "doctor"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0, "run: msb doctor");
    for (const s of secrets(config.models)) add(s, hasSecret(process.env, s), `set ${s} in ${join(HOME, "env")}`);
  }
  const app = readApp();
  if (app) add("the GitHub key is private", (statSync(APP_FILE).mode & 0o077) === 0, `chmod 600 ${APP_FILE}`);
  try {
    const auth = authFrom();
    const repos = await auth.installed(config.owners);
    add("GitHub App installed in a repository", repos.length > 0, `https://github.com/apps/${config.name}/installations/new`);
    const reachable = new Set(repos.map((r) => r.toLowerCase()));
    for (const [repo, deps] of config.privateDeps)
      for (const d of deps) add(`${repo} can download ${d}`, reachable.has(d.toLowerCase()), `install the App in ${d} too: https://github.com/apps/${config.name}/installations/new`);
    for (const r of repos) {
      const yaml = await readRepoFile(new GitHub(r, auth.token));
      let problem = yaml === null ? "missing" : "";
      if (yaml !== null) try { parseRepo(r, yaml); } catch (e) { problem = e instanceof Error ? e.message : String(e); }
      add(`${r}: ${REPO_FILE}`, !problem, problem === "missing" ? "add the file with at least `test: <command>`" : problem);
    }
  } catch (e) {
    add("GitHub App", false, `${e instanceof Error ? e.message : e}. Create it with: init --name <bot-name>`);
  }
  return checks;
}

function canOpen(path: string): boolean {
  try {
    const { openSync, closeSync } = require("node:fs") as typeof import("node:fs");
    closeSync(openSync(path, "r+"));
    return true;
  } catch {
    return false;
  }
}

/** Cómo se llama a este mismo programa: el binario compilado, o Bun con el archivo de entrada. */
export const self = (main = Bun.main, bun = process.execPath) => (main.startsWith("/$bunfs/") ? bun : `${bun} ${main}`);

/** Unidad de systemd para el usuario que la pide. */
export function service(user: string, bin: string, path: string): string {
  return `[Unit]
Description=Becario: fixes approved GitHub issues
After=network-online.target
Wants=network-online.target

[Service]
User=${user}
ExecStart=${bin} run
Environment=PATH=${path}
Environment=BECARIO_LISTEN=127.0.0.1:7140
Restart=always
RestartSec=10
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
`;
}
