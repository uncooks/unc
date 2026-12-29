/**
 * Command ingress identity for the composite task state.
 *
 * Every state-affecting command crosses one DB-coordinated boundary, and every
 * such command carries a DURABLE IDEMPOTENCY KEY that originated at its
 * ingress. The kernel never invents a fresh key for a replay: a retried
 * browser mutation, webhook delivery, Slack event, MCP tool call, scheduler
 * claim, effect callback or runtime signal reuses the id it was born with, so a
 * duplicate delivery returns the recorded transition instead of creating
 * another legal same-phase revision.
 *
 * Pure TS + Zod. No React, no Node built-ins, no value import from
 * `@/server/**`.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// Ingress vocabulary
// ---------------------------------------------------------------------------

/** Where a command entered the system. Determines what its stable id is made of. */
export const commandIngressEnum = [
  "browser",
  "git_webhook",
  "integration",
  "slack",
  "mcp_agent",
  "scheduler",
  "effect_callback",
  "runtime_signal",
  "active_agents_reconcile",
  "projection_repair",
] as const;
export type CommandIngress = (typeof commandIngressEnum)[number];
export const commandIngressSchema = z.enum(commandIngressEnum);

/**
 * What a pre-task command receipt is keyed by, when there is no task id yet.
 * Post-creation commands are always `task`-scoped via `(taskId, commandId)`.
 */
export const commandScopeEnum = ["task", "project", "provider", "global"] as const;
export type CommandScope = (typeof commandScopeEnum)[number];

// ---------------------------------------------------------------------------
// Identity primitives
// ---------------------------------------------------------------------------

/**
 * A durable idempotency key. Deliberately a bounded opaque string rather than a
 * ULID: several ingresses supply provider-shaped ids (Slack event ids, git
 * delivery UUIDs, composite tuples) that are stable but not ULIDs.
 */
export const commandIdSchema = z.string().min(1).max(512);

/** Exact causal ownership carried by automated terminal commands. */
export const terminalCommandEvidenceSchema = z.union([
  z
    .object({
      kind: z.literal("runtime_signal"),
      scope: z.literal("process"),
      runtimeId: z.string().min(1),
      agentId: z.string().min(1),
      executionGeneration: z.number().int().min(0).max(2_147_483_647),
      spawnIncarnationId: z.uuid(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("runtime_signal"),
      scope: z.literal("turn"),
      runtimeId: z.string().min(1),
      agentId: z.string().min(1),
      executionGeneration: z.number().int().min(0).max(2_147_483_647),
      spawnIncarnationId: z.uuid(),
      turnEpoch: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    })
    .strict(),
  z
    .object({
      kind: z.literal("effect_callback"),
      effectId: z.string().min(1),
      leaseToken: z.string().min(1),
    })
    .strict(),
]);
export type TerminalCommandEvidence = z.infer<typeof terminalCommandEvidenceSchema>;

// ---------------------------------------------------------------------------
// Replay classification
// ---------------------------------------------------------------------------

export const commandReplayOutcomeEnum = [
  "fresh",
  "recorded_replay",
  "payload_mismatch_rejected",
] as const;
export type CommandReplayOutcome = (typeof commandReplayOutcomeEnum)[number];

/**
 * What to do with an incoming command whose key may already be recorded.
 *
 * - no stored row → `fresh`, execute it;
 * - stored row with the SAME payload hash → `recorded_replay`, return the
 *   recorded result without re-executing;
 * - stored row with a DIFFERENT payload hash → `payload_mismatch_rejected`.
 *
 * The third case is the important one. A key reused with a different payload is
 * a client bug or a key collision, and returning the recorded result would hand
 * the caller a transition belonging to unrelated work — silently, and with a
 * plausible-looking task id. Rejecting is the only honest answer.
 */
export function classifyCommandReplay(
  stored: { payloadHash: string } | null,
  incoming: { payloadHash: string },
): CommandReplayOutcome {
  if (stored === null) return "fresh";
  return stored.payloadHash === incoming.payloadHash
    ? "recorded_replay"
    : "payload_mismatch_rejected";
}
