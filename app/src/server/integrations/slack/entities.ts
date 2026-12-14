/** Every `<`, `>` and `&` becomes inert before any Slack mention is encoded. */
export function escapeSlackEntities(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
