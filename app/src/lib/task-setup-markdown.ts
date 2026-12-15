/** The author-controlled setup text: brief and content as saved. */
export function setupAuthorText(task: { brief: string | null; content: string }): string {
  return [task.brief, task.content].filter(Boolean).join("\n");
}
