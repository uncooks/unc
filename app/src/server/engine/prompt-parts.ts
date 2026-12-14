/**
 * One labelled block of a spawn-time system prompt.
 *
 * Prompt composers return their blocks in delivery order with a stable id, so
 * the prompt catalogue can explain each block without re-deriving the order.
 * An empty `text` means the block does not apply to this launch.
 */
export interface PromptPart<Id extends string = string> {
  id: Id;
  text: string;
}

/** The delivered prompt: non-empty parts, in order, separated by one blank line. */
export function joinPromptParts(parts: readonly PromptPart[]): string {
  return parts
    .map((part) => part.text)
    .filter((text) => text !== "")
    .join("\n\n");
}
