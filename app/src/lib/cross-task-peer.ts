/**
 * Transcript names for the coordinator on the other end of a parent ⇄ child
 * question or answer. Agent-facing text keeps naming tasks by ref; these
 * labels only reach the chat rows, where the parent is always "parent" and a
 * child is "child #N" (its linked project, if any, travels separately as an id
 * so the rendered slug follows renames).
 */
export const PARENT_PEER_LABEL = "parent";

export function formatChildPeerLabel(number: number): string {
  return `child #${number}`;
}

/** `peerProjectId` for a row about the child, set only when its project is not the parent's own. */
export function linkedPeerProject(
  childProjectId: string,
  parentProjectId: string,
): { peerProjectId?: string } {
  return childProjectId === parentProjectId ? {} : { peerProjectId: childProjectId };
}
