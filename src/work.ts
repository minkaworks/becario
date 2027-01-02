/// <reference path="./text.d.ts" />
import { agentScript, BUSY, ciPrompt, criticPrompt, fixPrompt, LIMIT, opencodeConfig, prompt, repairPrompt, reproducePrompt, reviewPrompt, STALLED } from "./agent.ts";
import { config } from "./config.ts";
import { type Access, ASKED, type GitHub, HttpError, type Issue, type Lease } from "./github.ts";
import { command, install, limitPattern, privateModels, readReply, source, split, stallSeconds } from "./models.ts";
import { type Change, codeBlock, Failure, failureOf, parseChanges, rejection, safeText } from "./policy.ts";
import { Progress, RED_STEPS, REVIEW_STEPS, type Step, STEPS } from "./progress.ts";
import type { Repo } from "./repos.ts";
import type { Job } from "./store.ts";
import { Sandbox, vmName } from "./sandbox.ts";
import collector from "../vm/cambios.mjs.txt" with { type: "text" };

const b64 = (s: string) => Buffer.from(s).toString("base64");
const q = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;
const DIR = "/root/work/repo";
/** El árbol tras el `setup`: lo que cambie una instalación no es obra del modelo. */
const BASE = "becario-base";
const FIXED = "becario-fixed";
/** Cuánto de la falla reproducida se muestra en el issue. */
const MAX_FAILURE = 1000;
/** OpenCode trae Bun adentro: el recolector corre también en imágenes sin Node. */
const NODE = "BUN_BE_BUN=1 opencode";
/** La suite puede tener varias líneas: corre como un script aparte que corta en el primer error. */
const suite = (repo: Repo) => `bash -ec ${q(repo.test)}`;

/** "gone": quitaron la etiqueta antes de empezar, o la lista de GitHub venía atrasada y ya se atendió. */
export async function run(gh: GitHub, repo: Repo, job: Job, began = () => {}): Promise<string> {
  if (job.ci) return handleRed(gh, repo, job.number, job.ci, began);
  if (!job.mention && !(await gh.wanted(job.number, config.label))) return "gone";
  return job.pull ? handleReview(gh, repo, job, began) : handleIssue(gh, repo, job, began);
}

/** Estados finales que GitHub no dejó escribir. El trabajo ya está hecho: se insiste con la etiqueta, no con él. */
const unsettled = new Map<string, () => Promise<void>>();
const place = (repo: string, number: number) => `${repo}#${number}`;
export const settling = (j: { repo: string; number: number }) => unsettled.has(place(j.repo, j.number));

async function settle(gh: GitHub, repo: string, number: number, end: string, keep: boolean) {
  unsettled.set(place(repo, number), () => gh.setState(number, config.label, end, keep));
  await settleAll();
}

/** De uno en uno: dos trabajos que acaban juntos escribirían dos veces la misma etiqueta. */
let writing = Promise.resolve();
export const settleAll = () => (writing = writing.then(writeAll));

async function writeAll() {
  for (const [key, write] of unsettled) {
    try {
      await write();
      unsettled.delete(key);
    } catch (e) {
      // Ya no existe o lo movieron: no hay dónde escribir.
      if (e instanceof HttpError && [404, 410].includes(e.status)) unsettled.delete(key);
      console.error(`${key}: no pude poner la etiqueta final:`, e instanceof Error ? e.message : e);
    }
  }
}

const why = (e: unknown) => (e instanceof Failure ? e.reason : "something went wrong on my side");
const again = () => `add the \`${config.label}\` label or mention @\u200b${config.name}`;

/** Los modelos que pueden atender un repo, en orden. */
const usable = (hidden: boolean) => (hidden ? privateModels(config.models) : config.models);

const NO_PRIVATE = "this repository is private, and I only send private code to Claude or to a gateway that my owner trusts. Whoever runs me must set `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` or `BECARIO_GATEWAY_PRIVATE=1`";

async function handleIssue(gh: GitHub, repo: Repo, { number, mention }: Job, began: () => void): Promise<string> {
  const keep = Boolean(mention);
  const { issue, approval, otherPull } = await gh.read(number, config.label, mention, config.name);
  const open = await gh.pullFor(number);
  const clone = await gh.privateClone();
  const models = usable(clone !== null);
  const no = rejection(approval) ?? (clone && models.length === 0 ? NO_PRIVATE : null) ?? (open ? `I already have an open pull request for this: ${open}. Leave your remarks there, or close it first` : null)
    // Quien ya hizo el trabajo va primero. Quien mantiene el repo puede decidir otra cosa.
    ?? (otherPull && !/\banyway\b/i.test(mention?.text ?? "") ? `someone already has an open pull request for this: ${otherPull}. If you want mine too, mention me with the word "anyway"` : null);
  if (no) {
    // Una mención en un PR o issue ajeno se contesta, pero no se le cambian las etiquetas.
    if (!mention) await gh.setState(number, config.label, "rejected");
    await gh.comment(number, `I did not start: ${no}. To try again, someone with write access can ${again()}.\n\n${footer(models[0])}`);
    console.log(`${repo.repo}#${number} rechazado: ${no}`);
    return "rejected";
  }
  const base = await gh.base();
  await gh.setState(number, config.label, "working", keep);
  began();
  // Un paso apagado no se anuncia: el comentario diría que pasó.
  const progress = await Progress.start(gh, number, footer(models[0]), config.phases.review ? STEPS : { ...STEPS, review: undefined });
  let end = "failed";
  try {
    const r = await solve(repo, number, { issue }, base.sha, (s) => progress.at(s), (output) => progress.found(codeBlock(output, MAX_FAILURE)), clone);
    const ask = r.changes.length === 0 && questions(r.summary);
    if (ask) {
      await progress.end(true, `${ASKED}\n\n${safeText(ask)}\n\nAnswer in a comment that mentions @\u200b${config.name}, and I will continue.`);
      end = "question";
      return end;
    }
    if (r.changes.length === 0) {
      await progress.end(true, `I looked into this and did not change anything.\n\n${safeText(r.summary)}`);
      end = "no-change";
      return end;
    }
    // Cerrar el issue o quitarle la etiqueta mientras trabaja es la forma de pararlo.
    if (!(await gh.wanted(number, `${config.label}-working`))) {
      end = "stopped";
      await progress.end(false, "I stopped because the issue was closed or its label was removed. Nothing was published.");
      return end;
    }
    await progress.at("publish");
    const branch = `becario/issue-${number}-${Date.now().toString(36)}`;
    const url = await gh.openPull(base, branch, r.changes, pullTitle(issue.title, r.summary), pullBody(number, r));
    end = "done";
    await progress.end(true, `I opened a draft pull request: ${url}`);
    console.log(`${repo.repo}#${number} -> ${url}`);
  } catch (e) {
    console.error(`${repo.repo}#${number} falló:`, e instanceof Error ? e.message : e);
    // El detalle puede traer salida de la VM: se queda en el log.
    await progress.end(false, `I could not finish: ${why(e)}. Nothing was published. To try again, ${again()}.`);
  } finally {
    await settle(gh, repo.repo, number, end, keep);
  }
  return end;
}

/** Atiende en su propio PR lo que pidió la revisión. Se aprueba igual que un issue: con la etiqueta. */
async function handleReview(gh: GitHub, repo: Repo, { number, mention }: Job, began: () => void): Promise<string> {
  const keep = Boolean(mention);
  const pr = await gh.review(number, config.label, mention);
  const clone = await gh.privateClone();
  const models = usable(clone !== null);
  const no = !pr.ours ? "this pull request is not mine"
    : clone && models.length === 0 ? NO_PRIVATE
    : rejection(pr.approval) ?? (pr.remarks.length === 0 ? "I found no review remarks from someone with write access since my last commit" : null);
  if (no) {
    // Una mención en un PR o issue ajeno se contesta, pero no se le cambian las etiquetas.
    if (!mention) await gh.setState(number, config.label, "rejected");
    await gh.comment(number, `I did not start: ${no}. Leave your remarks first, then ${again()}.\n\n${footer(models[0])}`);
    return "rejected";
  }
  await gh.setState(number, config.label, "working", keep);
  began();
  const progress = await Progress.start(gh, number, footer(models[0]), REVIEW_STEPS);
  let end = "failed";
  try {
    const r = await solve(repo, number, { ask: reviewPrompt(safeText(pr.title, 100), pr.remarks, repo.test) }, pr.sha, (s) => progress.at(s), undefined, clone);
    if (r.changes.length === 0) {
      end = "no-change";
      await progress.end(true, `I did not change anything.\n\n${safeText(r.summary)}`);
    } else if (!(await gh.wanted(number, `${config.label}-working`))) {
      end = "stopped";
      await progress.end(false, "I stopped because the pull request was closed or its label was removed. Nothing was published.");
    } else {
      await progress.at("publish");
      await gh.push(pr.branch, pr.sha, r.changes, "Address review remarks");
      end = "done";
      console.log(`${repo.repo}#${number} revisión atendida`);
      await progress.end(true, `I pushed a commit. The suite passes with it.\n\n${safeText(r.summary)}`);
    }
  } catch (e) {
    console.error(`${repo.repo}#${number} (revisión) falló:`, e instanceof Error ? e.message : e);
    await progress.end(false, `I could not finish: ${why(e)}. Nothing was published. To try again, ${again()}.`);
  } finally {
    await settle(gh, repo.repo, number, end, keep);
  }
  return end;
}

/** Su PR tiene el CI en rojo. Si la rama principal falla igual, no es su culpa y no gasta ni un turno. */
async function handleRed(gh: GitHub, repo: Repo, number: number, sha: string, began: () => void): Promise<string> {
  const pr = (await gh.ownPulls()).find((p) => p.number === number);
  const failed = pr?.sha === sha ? await gh.failures(sha) : null;
  if (!pr || !failed || failed === "unreadable" || failed.length === 0) return "gone";
  const clone = await gh.privateClone();
  const models = usable(clone !== null);
  if (clone && models.length === 0) return "gone";
  const main = await gh.failures((await gh.base()).sha);
  const broken = new Set(Array.isArray(main) ? main.map((c) => c.name) : []);
  const mine = failed.filter((c) => !broken.has(c.name));
  if (mine.length === 0) {
    await gh.comment(number, `CI fails here, but the same checks also fail on the main branch, so I did not change anything.\n\n${footer(models[0])}`);
    return "rejected";
  }
  const logs = await Promise.all(mine.slice(0, 4).map(async (c) => ({ name: safeText(c.name, 80), log: await gh.log(c) })));
  await gh.setState(number, config.label, "working", true);
  began();
  const progress = await Progress.start(gh, number, footer(models[0]), RED_STEPS);
  let end = "failed";
  try {
    const r = await solve(repo, number, { ask: ciPrompt(safeText(pr.title, 100), logs, repo.test) }, sha, (s) => progress.at(s), undefined, clone);
    if (r.changes.length === 0) {
      end = "no-change";
      await progress.end(true, `CI failed, and I did not change anything.\n\n${safeText(r.summary)}`);
    } else if (!(await gh.wanted(number, `${config.label}-working`))) {
      end = "stopped";
      await progress.end(false, "I stopped because the pull request was closed or its label was removed. Nothing was published.");
    } else {
      await progress.at("publish");
      await gh.push(pr.branch, sha, r.changes, "Fix CI");
      end = "done";
      await progress.end(true, `CI failed, and I pushed a commit to fix it.\n\n${safeText(r.summary)}`);
    }
  } catch (e) {
    console.error(`${repo.repo}#${number} (CI) falló:`, e instanceof Error ? e.message : e);
    await progress.end(false, `CI failed, and I could not fix it: ${why(e)}. To try again, ${again()} with what you want changed.`);
  } finally {
    await settle(gh, repo.repo, number, end, true);
  }
  return end;
}

/** Al arrancar: lo que quedó a medias por un reinicio se marca como fallido, no se repite solo. */
export async function recover(gh: GitHub, repo: Repo, handled: (number: number) => void = () => {}) {
  const label = `${config.label}-working`;
  for (const { number, pull } of await gh.labeled(label)) {
    handled(number);
    const url = pull ? null : await gh.pullFor(number);
    const models = usable(await gh.hidden());
    // Empezar quita la de aprobación: si está, es un pedido nuevo.
    await gh.setState(number, config.label, url ? "done" : "failed", true);
    if (url) continue;
    await gh.comment(number, `I was restarted while working on this, and it may be incomplete. To try again, ${again()}.\n\n${footer(models[0])}`);
    console.log(`${repo.repo}#${number} quedó a medias; marcado como fallido`);
  }
}

type Solution = { changes: Change[]; summary: string; model: string; proof: "fails-before" | "passes-before" | "no-test" };
/** Un issue pasa por todas las fases; un pedido suelto, como atender una revisión, es una sola. */
export type Task = { issue: Issue } | { ask: string };

export async function solve(repo: Repo, number: number, task: Task, sha: string, report: (step: Step) => Promise<void>, reproduced: (output: string) => Promise<void> = async () => {}, clone: Access | null = null): Promise<Solution> {
  const models = usable(clone !== null);
  const tokens = config.registryTokens.get(repo.repo.toLowerCase());
  // Igual que las dependencias: en un repo público, el código privado podría salir.
  if (tokens && !clone) console.error(`${repo.repo}: es público, así que no usa BECARIO_REGISTRY_TOKENS`);
  await using vm = await Sandbox.create(vmName(number), repo.image, clone ? tokens : undefined);
  // Con internet, pero sin haber leído el issue y sin ver ninguna llave.
  await prepare(vm, `set -e
    mkdir -p /root/work /root/.config/opencode
    echo "$CONFIG" | base64 -d > /root/.config/opencode/opencode.json
    echo "$COLLECTOR" | base64 -d > /root/cambios.mjs
    ${install(models)}`, 420, { CONFIG: b64(opencodeConfig(models, config.effort)), COLLECTOR: b64(collector) });
  await fetchCode(vm, repo, sha, clone);
  await setUp(vm, repo, clone);
  const problems: string[] = [];
  let why: Failure | null = null;
  const beaten = new Set<string>();
  let done: Fix | null = null;
  const awake = models.filter((m) => (resting.get(m) ?? 0) < Date.now());
  for (const model of awake.length ? awake : models) {
    const { host, secret } = source(model);
    // Ya lo intentó este mismo modelo con otra cuenta y no pudo: repetirlo solo gasta.
    if (beaten.has(split(model)[1])) continue;
    try {
      await vm.lock(host, secret);
      await report("agent");
      done = await attempt(vm, repo, task, model, report, reproduced);
      break;
    } catch (e) {
      if (e instanceof Failure) {
        // El primer modelo es el principal: su motivo dice más que el del respaldo, salvo que ni haya podido trabajar.
        if (!why || (why.outside && !e.outside)) why = e;
        if (!e.outside) beaten.add(split(model)[1]);
      }
      problems.push(`${model}: ${e instanceof Error ? e.message : e}`);
      console.error(`${repo.repo}#${number} con ${model}:`, e instanceof Error ? e.message : e);
      await vm.must("dejar el repo como estaba", `cd ${DIR} && git read-tree --reset -u ${BASE} && git clean -fdq`, 60);
    }
  }
  if (!done) throw why ? new Failure(why.reason, problems.join("; ")) : new Error(problems.join("; "));
  const { changes, summary, model } = done;
  if (changes.length === 0) return { changes, summary, model, proof: "no-test" };

  // Quita el arreglo y deja las pruebas: si siguen pasando, no demuestran nada.
  const isTest = new RegExp(repo.testFiles);
  const fix = changes.filter((c) => !isTest.test(c.path));
  if (fix.length === changes.length) return { changes, summary, model, proof: "no-test" };
  const undo = fix.map((c) => `git checkout -q ${BASE} -- ${q(c.path)} 2>/dev/null || rm -f ${q(c.path)}`).join("\n");
  const before = await vm.exec(`cd ${DIR}\n${undo}\n${suite(repo)}`, config.testSeconds);
  return { changes, summary, model, proof: before.code === 0 ? "passes-before" : "fails-before" };
}

async function prepare(vm: Sandbox, script: string, seconds: number, env: Record<string, string> = {}) {
  const r = await vm.exec(script, seconds, env);
  if (r.code !== 0) throw new Failure("the repository did not install in a clean sandbox. If trying again does not help, check its `setup` command", `preparar el repo falló (${r.code}): ${(r.stderr || r.stdout).slice(-400)}`);
}

/** El permiso va en el entorno de este único comando, que no corre nada del repo, y se revoca antes de seguir. */
async function fetchCode(vm: Sandbox, repo: Repo, sha: string, clone: Access | null) {
  const script = `git clone -q https://github.com/${repo.repo}.git ${DIR} && cd ${DIR} && git checkout -q ${sha}`;
  if (!clone) return prepare(vm, script, 420);
  // Si no se puede revocar, el trabajo termina aquí: nada del repo corre con el permiso vivo.
  await withLease(await clone(), (token) => prepare(vm, script, 420, gitEnv(token, [""])));
}

async function withLease(lease: Lease, use: (token: string) => Promise<void>) {
  try {
    await use(lease.token);
  } finally {
    await lease.revoke();
  }
}

/** Git con permiso para `paths` de GitHub y para nada más. La VM no tiene llave SSH: una dirección SSH pasa a HTTPS. */
function gitEnv(token: string, paths: string[]): Record<string, string> {
  const pairs = [
    ...paths.map((p) => [`http.https://github.com/${p}.extraHeader`, `Authorization: Basic ${b64(`x-access-token:${token}`)}`]),
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
  ];
  return {
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: String(pairs.length),
    ...Object.fromEntries(pairs.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k!], [`GIT_CONFIG_VALUE_${i}`, v!]])),
  };
}

/** Corre el `setup`. Si el dueño del bot autorizó otros repos privados, aquí sí hay un permiso vivo: solo lee esos, y muere al terminar. */
async function setUp(vm: Sandbox, repo: Repo, clone: Access | null) {
  // En su propio bash: suelto, `set -e` deja pasar un `a && b` en el que falla `a`.
  const script = `set -e
    cd ${DIR}
    bash -ec ${q(repo.setup)}
    cd ${DIR} && git add -A && git update-ref refs/tags/${BASE} $(git write-tree)`;
  const deps = config.privateDeps.get(repo.repo.toLowerCase());
  // En un repo público, el código privado podría salir en un PR o llegar a un modelo gratis.
  if (deps && !clone) console.error(`${repo.repo}: es público, así que no baja las dependencias de BECARIO_PRIVATE_DEPS`);
  if (!deps || !clone) return prepare(vm, script, config.setupSeconds);
  const lease = await clone(deps).catch((e) => {
    throw new Failure("I could not get access to its private dependencies. Install my GitHub App in those repositories too", `permiso para ${deps.join(", ")}: ${e instanceof Error ? e.message : e}`);
  });
  await withLease(lease, (token) => prepare(vm, script, config.setupSeconds, {
    // Git compara la ruta entera: con y sin `.git` son dos.
    ...gitEnv(token, deps.flatMap((d) => [d, `${d}.git`])),
    GOPRIVATE: deps.map((d) => `github.com/${d}`).join(","),
    CARGO_NET_GIT_FETCH_WITH_CLI: "true",
  }));
}

const MAX_WAITS = 4;
let waitMs = 30_000;
export const setWaitMs = (ms: number) => void (waitMs = ms);
/** Modelos sin cupo, hasta cuándo no insistir con ellos. */
const resting = new Map<string, number>();
/** Como recién arrancado, para las pruebas. */
export const forget = () => {
  resting.clear();
  writing = Promise.resolve();
};

type Fix = { changes: Change[]; summary: string; model: string };

async function attempt(vm: Sandbox, repo: Repo, task: Task, model: string, report: (step: Step) => Promise<void>, reproduced: (output: string) => Promise<void>): Promise<Fix> {
  let ask = "issue" in task ? prompt(task.issue, repo.test) : task.ask;
  let resume = false;
  if ("issue" in task && config.phases.reproduce) {
    const said = await turn(vm, model, reproducePrompt(task.issue, repo.test), false);
    // Si tocó algo prohibido, la fase siguiente se lo dice.
    const changes = await collect(vm).catch(() => null);
    if (changes?.length === 0) return { changes, summary: said, model };
    const test = await vm.exec(`cd ${DIR} && ${suite(repo)}`, config.testSeconds);
    const isTest = new RegExp(repo.testFiles);
    const found = test.code !== 0 && changes !== null && changes.every((c) => isTest.test(c.path));
    if (found) await reproduced(failureOf(test, MAX_FAILURE));
    ask = fixPrompt(repo.test, found);
    resume = true;
  }

  const fix = await checked(vm, repo, model, ask, resume, report);
  if (!("issue" in task) || !config.phases.review || fix.changes.length === 0) return fix;

  // El revisor solo puede mejorar: si falla, se cae o rompe la suite, queda el arreglo que ya pasaba.
  await report("review");
  await vm.must("guardar el arreglo", `cd ${DIR} && git add -A && git update-ref refs/tags/${FIXED} $(git write-tree)`, 60);
  try {
    const better = await checked(vm, repo, model, criticPrompt(task.issue, repo.test), false, async () => {});
    if (better.changes.length > 0) return better;
  } catch (e) {
    console.error("el revisor no terminó; queda el arreglo original:", e instanceof Error ? e.message : e);
  }
  await vm.must("volver al arreglo", `cd ${DIR} && git add -A && git read-tree --reset -u ${FIXED} && git clean -fdq`, 60);
  return fix;
}

const collect = async (vm: Sandbox) => parseChanges(await vm.must("leer los cambios", `cd ${DIR} && ${NODE} /root/cambios.mjs ${BASE}`, 60));

/** Pide un cambio y lo comprueba, con un segundo turno si no pasa la suite o toca algo prohibido. */
async function checked(vm: Sandbox, repo: Repo, model: string, ask: string, resume: boolean, report: (step: Step) => Promise<void>): Promise<Fix> {
  for (let left = 1; ; left--) {
    const summary = await turn(vm, model, ask, resume);
    let problem: string;
    try {
      const changes = await collect(vm);
      if (changes.length === 0) return { changes, summary, model };
      await report("verify");
      const r = await vm.exec(`cd ${DIR} && ${suite(repo)}`, config.testSeconds);
      if (r.code === 0) return { changes, summary, model };
      problem = `${r.stdout}\n${r.stderr}`.trim() || `exit code ${r.code}`;
    } catch (e) {
      problem = e instanceof Error ? e.message : String(e);
    }
    if (left === 0) throw new Failure("my change did not pass the checks", `el arreglo no pasó la verificación: ${problem.slice(-400)}`);
    ask = repairPrompt(problem, repo.test);
    resume = true;
    await report("agent");
  }
}

/** Un turno del modelo. Si está saturado, espera y retoma la misma sesión. Devuelve su resumen. */
async function turn(vm: Sandbox, model: string, ask: string, resume: boolean): Promise<string> {
  for (let waits = 0; ; ) {
    const script = agentScript(DIR, command(model, resume, config.effort), config.agentSeconds, limitPattern(model), stallSeconds(model));
    const run = await vm.exec(`bash -c ${q(script)}`, config.agentSeconds + 20, { PROMPT: b64(ask) });
    // La conexión con la VM se cortó: el modelo no falló, y puede seguir corriendo allá.
    const dropped = run.code !== 0 && /error (decoding response body|sending request)|connection (reset|closed)|BadRecordMac/i.test(run.stderr);
    if (dropped) await vm.exec("pkill -f '[o]pencode run|[c]laude -p'; true", 30);
    const { summary, error, limited, busy, resetsAt } = readReply(run.stdout);
    if (run.code === BUSY || busy || dropped) {
      if (++waits > MAX_WAITS) throw new Failure("the model is overloaded right now", "sigue saturado", true);
      await Bun.sleep(waitMs * waits);
      if (waits === 1) ask = `Continue this task where you left off:\n\n${ask}`;
      resume = true;
      continue;
    }
    if (run.code === LIMIT || limited) {
      // Un plan dice cuándo vuelve. Los créditos no: se prueba cada hora, y así se usan apenas se renuevan.
      resting.set(model, Math.max(resetsAt ?? 0, Date.now() + 60 * 60_000));
      throw new Failure("the model has no quota left for now", "se acabó su cupo", true);
    }
    if (run.code === 124 || run.code === STALLED) throw new Failure("the model ran out of time", `se acabó el tiempo (${run.code})`);
    if (run.code !== 0 || error) throw new Error(`el agente terminó mal (${run.code}): ${error ?? run.stderr.slice(-300)}`);
    return summary;
  }
}

const PROOF = {
  "fails-before": "The new test fails without the fix and passes with it.",
  "passes-before": "⚠️ The new test also passes without the fix, so it does not prove it.",
  "no-test": "⚠️ No test was added.",
};

/** Una vez por pedido: ya se le puso 👀 y el silencio parecería una falla. */
export const limitNote = (hidden: boolean) => `I reached my limit of ${config.maxPerDay} jobs for today. This one stays in the queue and I will start it after midnight UTC.\n\n${footer(usable(hidden)[0])}`;

/** Sin modelo que pueda atender el repo, no nombra ninguno. */
const footer = (model?: string) => `<sub>${[config.name, model, "a person must review this before merging"].filter(Boolean).join(" · ")}</sub>`;

type Parts = Partial<Record<"title" | "wrong" | "changes" | "untested", string>>;

/** Lee las casillas del resumen del modelo. Una que falte se omite. */
export function parts(summary: string): Parts {
  const out: Parts = {};
  const re = /^[#*\s]*(TITLE|WRONG|CHANGES|UNTESTED)[*\s]*:[*]*[ \t]*/gm;
  const found = [...summary.matchAll(re)];
  found.forEach((m, i) => {
    const text = summary.slice(m.index + m[0].length, found[i + 1]?.index).trim();
    if (text) out[m[1]!.toLowerCase() as keyof Parts] = text;
  });
  return out;
}

/** Las preguntas con que terminó el modelo, o null si no preguntó nada. */
export const questions = (summary: string) => summary.match(/^[#*\s]*QUESTIONS[*\s]*:[*]*\s*([\s\S]+)$/m)?.[1]!.trim() || null;

export function pullTitle(issue: string, summary: string): string {
  const title = parts(summary).title?.split("\n")[0]!.replace(/\.$/, "");
  return safeText(title || issue.replace(/^\s*\[?bug\]?\s*:\s*/i, "Fix: "), 80);
}

export function pullBody(number: number, r: Solution): string {
  const p = parts(r.summary);
  // Los títulos los pone el bot: uno del modelo rompería la plantilla.
  const text = (s: string, max: number) => safeText(s.replace(/^#+\s*/gm, ""), max);
  const section = (title: string, body?: string) => (body ? [`## ${title}\n${text(body, 700)}`] : []);
  const told = p.wrong || p.changes ? [...section("What was wrong", p.wrong), ...section("What changes", p.changes)] : [text(r.summary, 900)];
  const doubt = p.untested && !/^none\b/i.test(p.untested) ? p.untested : undefined;
  return [`Fixes #${number}`, ...told, ...section("Not tested", doubt), `## Tests\nThe full suite passes in a clean sandbox. ${PROOF[r.proof]}`, footer(r.model)].join("\n\n");
}
