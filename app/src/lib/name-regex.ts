import { z } from "zod";

/**
 * Single source of truth for role and workflow name characters.
 *
 * Used by:
 *  - Zod schemas validating name input on create/update/lookup.
 *  - The @-mention parser in PR/MR comment webhooks, so a mention like
 *    `@ts-dev` resolves to the role of the same name.
 */
export const NAME_CHARS = "a-zA-Z0-9-";

/** Anchored regex for full-string validation (creation / lookup input). */
export const NAME_REGEX = new RegExp(`^[${NAME_CHARS}]+$`);

/** Unanchored regex that captures a name following `@` inside free-form text. */
export const MENTION_REGEX = new RegExp(`@([${NAME_CHARS}]+)`);

/** Zod string matching {@link NAME_REGEX} with a max length. */
export function nameFieldSchema(
  maxLen: number,
  message = "must contain only letters, digits, and hyphens",
) {
  return z.string().min(1).max(maxLen).regex(NAME_REGEX, message);
}
