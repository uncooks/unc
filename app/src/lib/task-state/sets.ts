/**
 * Canonically ordered set axes of the composite task state.
 *
 * These are logical SETS — a task can be simultaneously working, dreaming and
 * running CI, or simultaneously quota-paused and awaiting a follow-up. They are serialized in
 * one fixed, deduplicated order so that every API response, DB row, cache
 * entry and rendered badge row compares byte-identically.
 *
 * The single-canonicalizer rule: canonicalization happens in exactly ONE place,
 * `canonicalizeSet` (and `canonicalizeIdList` for exact-ref arrays). Every wire
 * and stored schema in this codebase *enforces* canonical form rather than
 * fixing it — a non-canonical array is a rejected payload, not a silently
 * reordered one. That is what makes "identical serialization" provable instead
 * of hopeful: a producer that skipped the canonicalizer fails at the boundary.
 */

import { z } from "zod";

// ---------------------------------------------------------------------------
// The three set vocabularies, in their canonical order
// ---------------------------------------------------------------------------

/**
 * Things the USER must act on. Ordered most-blocking first; the UI renders them
 * in exactly this order.
 *
 * `user_question` persists while any open referenced todo exists and
 * `recovery` persists while any unresolved ambiguous input/effect exists —
 * resolving one member never clears another.
 */
export const attentionOrder = [
  "user_question",
  "finding_decision",
  "deliverable_review",
  "recovery",
] as const;
export type TaskAttention = (typeof attentionOrder)[number];

/** Things the SYSTEM is currently doing. Every member must be backed by a live owner row. */
export const activityOrder = [
  "working",
  "dreaming",
  "plan_validation",
  "code_validation",
  "ci",
] as const;
export type TaskActivity = (typeof activityOrder)[number];

/**
 * Standing situational modifiers project runtime and follow-up truth owned
 * elsewhere; they do not replace physical admission or quota predicates.
 */
export const modeOrder = ["quota_paused", "followup"] as const;
export type TaskMode = (typeof modeOrder)[number];

// ---------------------------------------------------------------------------
// Canonicalization — the single place ordering is decided
// ---------------------------------------------------------------------------

/**
 * Dedupe `values` and sort them by their index in `order`. Members absent from
 * `order` are dropped: `order` is the closed vocabulary, so an out-of-vocabulary
 * value can only arrive from an untyped boundary and must not be propagated.
 *
 * This is the ONLY function permitted to decide set ordering. Callers that
 * mutate a set (a question opening, an effect resolving) recompute the whole
 * array through here under the task lock rather than splicing in place.
 */
export function canonicalizeSet<T extends string>(order: readonly T[], values: readonly T[]): T[] {
  const present = new Set<T>(values);
  return order.filter((member) => present.has(member));
}

/** `canonicalizeSet` bound to the attention vocabulary. */
export function canonicalizeAttention(values: readonly TaskAttention[]): TaskAttention[] {
  return canonicalizeSet(attentionOrder, values);
}

/** `canonicalizeSet` bound to the activity vocabulary. */
export function canonicalizeActivity(values: readonly TaskActivity[]): TaskActivity[] {
  return canonicalizeSet(activityOrder, values);
}

/** `canonicalizeSet` bound to the mode vocabulary. */
export function canonicalizeMode(values: readonly TaskMode[]): TaskMode[] {
  return canonicalizeSet(modeOrder, values);
}

/**
 * Canonical form for an OPEN vocabulary — the exact-owner id arrays
 * (`pendingUserQuestionIds`, `pendingRuntimeInputEffectIds`). There is no fixed
 * order to key off, so canonical means deduplicated and lexicographically
 * ascending. Ids in this codebase are ULIDs/UUIDs/serial strings, all of which
 * compare stably under plain string ordering.
 */
export function canonicalizeIdList(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

/** True when `values` is already exactly `canonicalizeSet(order, values)`. */
export function isCanonical<T extends string>(order: readonly T[], values: readonly T[]): boolean {
  const canonical = canonicalizeSet(order, values);
  return canonical.length === values.length && canonical.every((member, i) => member === values[i]);
}

/** True when `values` is already exactly `canonicalizeIdList(values)`. */
export function isCanonicalIdList(values: readonly string[]): boolean {
  const canonical = canonicalizeIdList(values);
  return canonical.length === values.length && canonical.every((id, i) => id === values[i]);
}

// ---------------------------------------------------------------------------
// Wire / stored schemas — enforce canonical form, never repair it
// ---------------------------------------------------------------------------

function canonicalSetSchema<T extends string>(order: readonly [T, ...T[]], axis: string) {
  return z.array(z.enum(order)).superRefine((values, ctx) => {
    if (new Set(values).size !== values.length) {
      ctx.addIssue({ code: "custom", message: `${axis} contains duplicate members` });
      return;
    }
    if (!isCanonical(order, values)) {
      ctx.addIssue({
        code: "custom",
        message: `${axis} is not in canonical order (${order.join(" < ")})`,
      });
    }
  });
}

/** Canonical `attention` array. Rejects duplicates and wrong order. */
export const attentionArraySchema = canonicalSetSchema(attentionOrder, "attention");

/** Canonical `activity` array. Rejects duplicates and wrong order. */
export const activityArraySchema = canonicalSetSchema(activityOrder, "activity");

/** Canonical `mode` array. Rejects duplicates and wrong order. */
export const modeArraySchema = canonicalSetSchema(modeOrder, "mode");

/** Canonical exact-ref id array: non-empty strings, deduplicated, lexicographically ascending. */
export const canonicalIdListSchema = z.array(z.string().min(1)).superRefine((values, ctx) => {
  if (new Set(values).size !== values.length) {
    ctx.addIssue({ code: "custom", message: "id list contains duplicate ids" });
    return;
  }
  if (!isCanonicalIdList(values)) {
    ctx.addIssue({ code: "custom", message: "id list is not lexicographically ascending" });
  }
});
