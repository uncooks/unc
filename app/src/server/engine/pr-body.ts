export interface ComposePrBodyInput {
  /**
   * Absolute URL back to the task in the control-plane UI, or `null` when no
   * externally usable public origin is configured.
   */
  taskUrl: string | null;
  /** Per-project sequential task number, used for the link label (`unc #<number>`). */
  number: number;
  /** Task summary (markdown, or schema'd JSON) — included when present. */
  summary?: string | null;
  /** Latest plan markdown — included when present. */
  planContent?: string | null;
}

/**
 * Compose a PR/MR body shared by the auto-PR path and Result publication.
 * Layout, top to bottom:
 *   1. The task label (`unc #<number>`), linked only when a public URL is usable.
 *   2. The task summary, when one has been recorded.
 *   3. The execution plan, when one exists.
 */
export function composePrBody(input: ComposePrBodyInput): string {
  const label = `unc #${String(input.number)}`;
  const sections: string[] = [input.taskUrl ? `[${label}](${input.taskUrl})` : label];

  const summary = input.summary?.trim();
  if (summary) sections.push(summary);

  const plan = input.planContent?.trim();
  if (plan) sections.push(plan);

  return sections.join("\n\n");
}
