/** Each setup editor is a separate Markdown document. */
export function setupMarkdownFields(task: {
  brief?: string | null;
  content?: string | null;
}): string[] {
  return [task.brief, task.content].filter((field): field is string => Boolean(field));
}
