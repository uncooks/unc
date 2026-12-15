import { createHash } from "node:crypto";
import type { CommitChecks } from "@/server/git/provider-types";

export type CiOutcome = "pending" | "unknown" | "passed" | "failed" | "cancelled";
/** A settled outcome: what a completed inventory decided. */
export type CiSettledOutcome = "passed" | "failed" | "cancelled";
type Inventory = Extract<CommitChecks, { status: "ok" }>["items"];
export const CI_FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "action_required"]);
const GREEN = new Set(["success", "neutral", "skipped"]);

/**
 * Empty or partial provider inventory is never evidence that a head passed.
 * A real failure outranks cancellations; cancellations alone are not a failure.
 */
export function aggregateCiOutcome(items: Inventory): CiOutcome {
  if (!items.length || items.some((item) => item.status === "unknown")) return "unknown";
  if (items.some((item) => item.status !== "completed")) return "pending";
  if (
    items.some(
      (item) =>
        !item.conclusion ||
        (!CI_FAILED_CONCLUSIONS.has(item.conclusion) &&
          item.conclusion !== "cancelled" &&
          !GREEN.has(item.conclusion)),
    )
  )
    return "unknown";
  if (items.some((item) => item.conclusion && CI_FAILED_CONCLUSIONS.has(item.conclusion)))
    return "failed";
  return items.some((item) => item.conclusion === "cancelled") ? "cancelled" : "passed";
}

/** Provider ordering and display labels cannot create another generation. */
export function ciInventoryFingerprint(items: Inventory, branch: string | null = null): string {
  const identities = items.map((item) => [
    item.kind,
    item.id,
    item.attempt,
    item.status,
    item.conclusion,
  ]);
  identities.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return createHash("sha256")
    .update(JSON.stringify(branch === null ? identities : { identities, branch }))
    .digest("hex");
}

/** Marks a failed-items identity; an unmarked failed fingerprint is a full inventory hash. */
export const CI_FAILED_FINGERPRINT_PREFIX = "failed:";

/**
 * Identity of a settled generation. A failure is identified by its failing items alone:
 * other pipelines on the same SHA (a tag pipeline, a sync branch) and the observed branch
 * cannot announce an unchanged failure again, while a retried job (new id or attempt) can.
 */
export function ciGenerationFingerprint(
  outcome: CiSettledOutcome,
  items: Inventory,
  branch: string | null = null,
): string {
  if (outcome !== "failed") return ciInventoryFingerprint(items, branch);
  const failed = items
    .filter((item) => item.conclusion && CI_FAILED_CONCLUSIONS.has(item.conclusion))
    .map((item) => [item.kind, item.id, item.attempt, item.conclusion]);
  failed.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
  return `${CI_FAILED_FINGERPRINT_PREFIX}${createHash("sha256").update(JSON.stringify({ failed })).digest("hex")}`;
}

export function nextCiGeneration(
  current: {
    generation: number;
    lastOutcome: CiSettledOutcome | null;
    lastFingerprint: string | null;
  },
  outcome: CiSettledOutcome,
  fingerprint: string,
): number {
  return (
    current.generation +
    (current.lastOutcome !== outcome || current.lastFingerprint !== fingerprint ? 1 : 0)
  );
}

/** Both the claim and observation must still represent the read that is committing. */
export function isCurrentCiRead(
  row: {
    claimToken: string | null;
    claimUntil: Date | null;
    demandRevision: number;
    observationRevision: number;
  },
  read: { claimToken: string | null; demandRevision: number; observationRevision: number },
  now: Date,
): boolean {
  return Boolean(
    read.claimToken &&
    row.claimToken === read.claimToken &&
    row.claimUntil &&
    row.claimUntil.getTime() > now.getTime() &&
    row.demandRevision === read.demandRevision &&
    row.observationRevision === read.observationRevision,
  );
}
