import { parseStoredSeq } from "@/lib/pg-limits";

const TASK_SESSION_CLAIM_PREFIX = "task_";

export function formatTaskSessionClaim(taskNumber: number): string {
  return `${TASK_SESSION_CLAIM_PREFIX}${String(taskNumber)}`;
}

export function parseTaskSessionClaim(claim: string): number | null {
  const match = /^task_([1-9]\d*)$/.exec(claim);
  return match?.[1] === undefined ? null : parseStoredSeq(match[1]);
}
