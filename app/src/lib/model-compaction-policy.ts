import { z } from "zod";

export const DEFAULT_AUTO_COMPACT_TOKENS = 300_000;
export const MIN_AUTO_COMPACT_TOKENS = 100_000;
export const MAX_AUTO_COMPACT_TOKENS = 1_000_000;
export const DEFAULT_MAX_COMPACTIONS = 3;
export const MIN_MAX_COMPACTIONS = 1;
export const MAX_MAX_COMPACTIONS = 100;
export const PROJECT_MODEL_MATCH_MAX = 255;

/** Empty matches every model, like the prompt-rule model matcher. */
export const projectModelMatchSchema = z.string().trim().max(PROJECT_MODEL_MATCH_MAX);
export const autoCompactTokensSchema = z
  .number()
  .int()
  .min(MIN_AUTO_COMPACT_TOKENS)
  .max(MAX_AUTO_COMPACT_TOKENS);
export const maxCompactionsSchema = z
  .number()
  .int()
  .min(MIN_MAX_COMPACTIONS)
  .max(MAX_MAX_COMPACTIONS);

export type ResolvedModelCompactionPolicy = Readonly<{
  autoCompactTokens: number;
  maxCompactions: number;
}>;

export const DEFAULT_MODEL_COMPACTION_POLICY: ResolvedModelCompactionPolicy = Object.freeze({
  autoCompactTokens: DEFAULT_AUTO_COMPACT_TOKENS,
  maxCompactions: DEFAULT_MAX_COMPACTIONS,
});
