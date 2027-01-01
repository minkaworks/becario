import type { GitHub } from "./github.ts";

export const STEPS = {
  prepare: "Preparing the repository in a clean sandbox",
  agent: "Reproducing the bug and writing a fix",
  verify: "Running the checks",
  review: "A second session tries to break the fix",
  publish: "Opening a draft pull request",
} as const;
export const REVIEW_STEPS = { ...STEPS, agent: "Addressing the review", review: undefined, publish: "Pushing a commit" };
export const RED_STEPS = { ...REVIEW_STEPS, agent: "Finding out why CI failed" };
type Names = Partial<Record<Step, string>>;
export type Step = keyof typeof STEPS;

/** `now` es el paso en curso; con `end` ya terminó y se muestra dónde quedó. */
export function render(now: Step, end?: { ok: boolean; text: string }, steps: Names = STEPS): string {
  const keys = (Object.keys(steps) as Step[]).filter((k) => steps[k]);
  const at = keys.indexOf(now);
  const lines = keys.map((k, i) => {
    const mark = i < at || (i === at && end?.ok) ? "✅" : i > at ? "▫️" : end ? "❌" : "⏳";
    return `${mark} ${steps[k]}`;
  });
  return [end ? end.text : "I'm working on this.", lines.join("\n")].join("\n\n");
}

/**
 * Un solo comentario que se edita: GitHub notifica al crearlo, no en cada paso.
 * Un fallo al informar no detiene el trabajo.
 */
export class Progress {
  private step: Step = "prepare";
  private evidence = "";
  private constructor(private gh: GitHub, private id: number | null, private footer: string, private steps: Names) {}

  static async start(gh: GitHub, issue: number, footer: string, steps: Names = STEPS): Promise<Progress> {
    const id = await gh.comment(issue, `${render("prepare", undefined, steps)}\n\n${footer}`).catch(warn);
    return new Progress(gh, id ?? null, footer, steps);
  }

  async at(step: Step) {
    this.step = step;
    await this.write(render(step, undefined, this.steps));
  }

  /** El bug quedó reproducido: vale por sí solo, aunque después no salga un arreglo. */
  async found(evidence: string) {
    this.evidence = `I reproduced it with a test that fails today.\n\n<details><summary>Failure</summary>\n\n${evidence}\n\n</details>`;
    await this.write(render(this.step, undefined, this.steps));
  }

  async end(ok: boolean, text: string) {
    await this.write(render(this.step, { ok, text }, this.steps));
  }

  private async write(body: string) {
    if (this.id !== null) await this.gh.editComment(this.id, [body, this.evidence, this.footer].filter(Boolean).join("\n\n")).catch(warn);
  }
}

const warn = (e: unknown) => console.error("no pude informar en el issue:", e instanceof Error ? e.message : e);
