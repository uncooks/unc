/** Human label for one forge conversation; client-safe, shared by outbound delivery and settings. */
export function forgeConversationLabel(
  provider: string,
  conversation: { repoPath: string; targetKind: string; number: number },
): string {
  const kind = conversation.targetKind === "issue" ? "issue" : provider === "github" ? "PR" : "MR";
  return `${conversation.repoPath} ${kind} #${String(conversation.number)}`;
}
