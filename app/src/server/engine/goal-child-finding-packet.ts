import { asc, inArray } from "drizzle-orm";
import { findingDecisions } from "@/server/db/schema";
import { formatValidationFindingIds } from "@/server/engine/validation-artifacts";
import {
  renderGoalChildFindingPacket,
  type GoalChildFindingPacketItem,
} from "@/server/engine/messages";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { ValidationFindingRef } from "@/server/db/schema";

export interface GoalChildFindingPacketSourceItem {
  id: string;
  lineageRootFindingId: string;
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  decision: "fix" | "answer";
  authorizedChange: string | null;
  title: string;
  detail: string | null;
  refs?: readonly ValidationFindingRef[] | null;
}

/** Build a packet using the latest comment recorded for each current decision. */
export async function buildGoalChildFindingPacket(
  db: AppDbOrTx,
  input: {
    resultAttemptRef: string;
    findings: readonly GoalChildFindingPacketSourceItem[];
    assignment: string;
    bootstrap?: string;
  },
): Promise<{ payload: string; findings: GoalChildFindingPacketItem[] }> {
  const findingRefs = await formatValidationFindingIds(
    db,
    input.findings.map((finding) => finding.id),
  );
  const rootIds = [...new Set(input.findings.map((finding) => finding.lineageRootFindingId))];
  const comments =
    rootIds.length === 0
      ? []
      : await db
          .select({
            findingId: findingDecisions.findingId,
            decision: findingDecisions.decision,
            comment: findingDecisions.comment,
          })
          .from(findingDecisions)
          .where(inArray(findingDecisions.findingId, rootIds))
          .orderBy(asc(findingDecisions.findingId), asc(findingDecisions.seq));
  const currentDecisionByRoot = new Map(
    input.findings.map((finding) => [finding.lineageRootFindingId, finding.decision]),
  );
  const currentCommentByRoot = new Map<string, string | null>();
  for (const comment of comments) {
    if (currentDecisionByRoot.get(comment.findingId) === comment.decision) {
      currentCommentByRoot.set(comment.findingId, comment.comment);
    }
  }
  const findings = input.findings.map((finding) => ({
    ref: findingRefs.get(finding.id) ?? finding.id,
    severity: finding.severity,
    decision: finding.decision,
    comment: currentCommentByRoot.get(finding.lineageRootFindingId) ?? null,
    authorizedChange: finding.authorizedChange,
    title: finding.title,
    detail: finding.detail,
    refs: (finding.refs ?? []).flatMap((ref) => (ref.ref ? [ref.ref] : [])),
  }));
  return {
    payload: renderGoalChildFindingPacket({
      resultAttemptRef: input.resultAttemptRef,
      findings,
      assignment: input.assignment,
      bootstrap: input.bootstrap,
    }),
    findings,
  };
}
