import { z } from "zod";
import { RUNTIME_ADAPTER_IDS } from "@/lib/adapter-types";
import type { JsonValue } from "@/lib/json-value";
import { audienceMaskIncludes, isAgentAudienceMask, type AgentAudience } from "@/lib/guardrails";
import type { AgentConfig, AgentPromptSnapshotFingerprint } from "@/server/db/json-types";

export const AGENT_RULE_NAME_MAX = 200;
export const AGENT_RULE_CONTENT_MAX = 65_536;
export const MODEL_MATCH_MAX = 255;
export const COMMAND_GUARDRAIL_NAME_MAX = 200;
export const COMMAND_GUARDRAIL_REASON_MAX = 2_048;
export const ORDERED_PROJECT_ITEM_POSITION_MAX = 2_147_483_647;
export const COMMAND_PREFIX_TOKEN_MAX = 16;
export const COMMAND_PREFIX_TOKEN_LENGTH_MAX = 64;

/** Portable argv token accepted by every native command-policy compiler. */
export const COMMAND_PREFIX_TOKEN_PATTERN = /^[A-Za-z0-9_./:@%+=,-]+$/;

export const commandPrefixSchema = z
  .array(
    z
      .string()
      .min(1)
      .max(COMMAND_PREFIX_TOKEN_LENGTH_MAX)
      .regex(COMMAND_PREFIX_TOKEN_PATTERN, "Command prefix contains a non-portable token"),
  )
  .min(1)
  .max(COMMAND_PREFIX_TOKEN_MAX);

export function normalizeCommandPrefix(value: readonly string[]): readonly string[] {
  return Object.freeze(commandPrefixSchema.parse(value));
}

/** Model filters retain their text and share a total length limit. */
export function normalizeModelMatch(value: string | null | undefined): string {
  const normalized = value?.trim() ?? "";
  if (normalized.length > MODEL_MATCH_MAX) {
    throw new Error(`Model match cannot exceed ${String(MODEL_MATCH_MAX)} characters`);
  }
  return normalized;
}

export function matchesModelLiteral(model: string, modelMatch: string | null | undefined): boolean {
  return modelMatchSpecificity(model, modelMatch) >= 0;
}

/** Longest matching CSV substring; 0 for all models, -1 for no match. */
export function modelMatchSpecificity(
  model: string,
  modelMatch: string | null | undefined,
): number {
  const patterns = normalizeModelMatch(modelMatch)
    .split(",")
    .map((pattern) => pattern.trim())
    .filter(Boolean);
  if (patterns.length === 0) return 0;
  const normalizedModel = model.toLocaleLowerCase("en-US");
  return patterns.reduce(
    (longest, pattern) =>
      normalizedModel.includes(pattern.toLocaleLowerCase("en-US"))
        ? Math.max(longest, pattern.length)
        : longest,
    -1,
  );
}

export type OrderedProjectItem = Readonly<{ id: string; position: number }>;

export function compareOrderedProjectItems(a: OrderedProjectItem, b: OrderedProjectItem): number {
  return a.position - b.position || a.id.localeCompare(b.id);
}

export function stableOrderedUnion<T extends OrderedProjectItem>(
  groups: readonly (readonly T[])[],
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const group of groups) {
    for (const item of [...group].sort(compareOrderedProjectItems)) {
      if (seen.has(item.id)) continue;
      seen.add(item.id);
      result.push(item);
    }
  }
  return result;
}

export type MatchableProjectItem = OrderedProjectItem &
  Readonly<{
    modelMatch: string;
    audienceMask: number;
    enabled: boolean;
  }>;

export function matchesProjectItem(
  item: MatchableProjectItem,
  audience: AgentAudience,
  model: string,
): boolean {
  if (!isAgentAudienceMask(item.audienceMask)) {
    throw new Error("Invalid project rule audience mask");
  }
  return (
    item.enabled &&
    audienceMaskIncludes(item.audienceMask, audience) &&
    matchesModelLiteral(model, item.modelMatch)
  );
}

export function selectMatchingProjectItems<T extends MatchableProjectItem>(
  groups: readonly (readonly T[])[],
  audience: AgentAudience,
  model: string,
): T[] {
  return stableOrderedUnion(groups).filter((item) => matchesProjectItem(item, audience, model));
}

export type CommandPolicyItem = MatchableProjectItem &
  Readonly<{ commandPrefix: readonly string[]; name: string; reason: string }>;

/** The guardrail that owns one prefix, shown to the agent when it is denied. */
export type CommandGuardrailLabel = Readonly<{ name: string; reason: string }>;

/** Index-aligned prefixes and their owning guardrail labels. */
export type CommandGuardrailPolicy = Readonly<{
  commandPrefixes: readonly (readonly string[])[];
  commandLabels: readonly CommandGuardrailLabel[];
}>;

export const UNNAMED_COMMAND_GUARDRAIL = "unnamed";
export const MISSING_COMMAND_GUARDRAIL_REASON = "no reason recorded";

/**
 * One-line display text: every run of whitespace or control characters
 * becomes one space and the ends are trimmed. The runtime applies the same
 * rule (`flatten_display_text`) and rejects a label that flattens to nothing.
 */
export function flattenGuardrailDisplayText(text: string): string {
  return text.replace(/[\s\p{Cc}]+/gu, " ").trim();
}

/** Additive policy union; the first stably ordered occurrence owns a duplicate prefix. */
export function stableCommandGuardrailUnion(
  groups: readonly (readonly CommandPolicyItem[])[],
  audience: AgentAudience,
  model: string,
): CommandGuardrailPolicy {
  const seen = new Set<string>();
  const commandPrefixes: (readonly string[])[] = [];
  const commandLabels: CommandGuardrailLabel[] = [];
  for (const item of selectMatchingProjectItems(groups, audience, model)) {
    const prefix = normalizeCommandPrefix(item.commandPrefix);
    const key = prefix.join("\u0000");
    if (seen.has(key)) continue;
    seen.add(key);
    commandPrefixes.push(prefix);
    commandLabels.push({
      name: flattenGuardrailDisplayText(item.name) || UNNAMED_COMMAND_GUARDRAIL,
      reason: flattenGuardrailDisplayText(item.reason) || MISSING_COMMAND_GUARDRAIL_REASON,
    });
  }
  return { commandPrefixes, commandLabels };
}

export const agentPromptSnapshotFingerprintSchema = z
  .object({
    version: z.literal(1),
    audience: z.enum(["manager", "coordinator", "worker", "validator", "goalie", "collab"]),
    agentConfig: z
      .object({
        type: z.enum(RUNTIME_ADAPTER_IDS),
        model: z.string(),
        effort: z.string().nullable(),
      })
      .strict(),
  })
  .strict();

export function promptSnapshotFingerprint(
  audience: AgentAudience,
  agentConfig: AgentConfig,
): AgentPromptSnapshotFingerprint {
  return agentPromptSnapshotFingerprintSchema.parse({
    version: 1,
    audience,
    agentConfig: {
      type: agentConfig.type,
      model: agentConfig.model,
      effort: agentConfig.effort ?? null,
    },
  });
}

export function parsePromptSnapshotFingerprint(
  value: JsonValue | AgentPromptSnapshotFingerprint,
): AgentPromptSnapshotFingerprint {
  return agentPromptSnapshotFingerprintSchema.parse(value);
}

export const ARCHIVED_RULE_SOURCE_MODIFY_ERROR =
  "This memory is an archived rule source and cannot be modified.";
export const ARCHIVED_RULE_SOURCE_DELETE_ERROR =
  "This memory is an archived rule source and cannot be deleted.";
export const GLOBAL_READ_ONLY_MEMORY_ERROR =
  "Global read-only memories are managed as Rules. Create or edit a project Rule instead.";

export type RuleSourceArchiveMarker = Readonly<{ migratedToRuleAt: Date | string | null }>;

export function isArchivedRuleSource(memory: RuleSourceArchiveMarker): boolean {
  return memory.migratedToRuleAt !== null;
}
