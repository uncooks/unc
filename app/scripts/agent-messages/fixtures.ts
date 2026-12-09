/**
 * Shared sample values.
 *
 * One cast of characters across the whole catalogue, so a reader comparing two
 * messages is comparing wording rather than re-reading a new set of names.
 *
 * Every canonical ref comes from the production formatter.
 * The catalogue is read as a reference for what these messages actually look
 * like, so a hand-written ref that `parseUncRef` rejects teaches a shape the
 * product refuses — a result attempt is `result/77-2`, not
 * `result/77/attempt/2`. `assertRefsParse` enforces this over the finished
 * document.
 */
import {
  formatDocumentProposalRef,
  formatDocumentRef,
  formatDocumentRevisionRef,
  formatPlanRevisionRef,
  formatResultAttemptRef,
  formatResultItemRef,
  formatTaskRef,
  formatValidationFindingRef,
  formatValidationRef,
  formatWireframeRevisionRef,
} from "@/lib/unc-ref";

const PROJECT = "unc";

export const COORDINATOR_WIRE = "@coordinator";
export const WORKER_WIRE = "@worker-api";
export const USER_WIRE = "user_joe";

export const TASK_REF = formatTaskRef(PROJECT, 412);
export const REPLACEMENT_TASK_REF = formatTaskRef(PROJECT, 422);
/** Another child of the same goal as `TASK_REF`. */
export const SIBLING_TASK_REF = formatTaskRef(PROJECT, 415);
/** The goal task that `TASK_REF` and `SIBLING_TASK_REF` belong to. */
export const GOAL_TASK_REF = formatTaskRef(PROJECT, 398);
export const PLAN_REF = formatPlanRevisionRef(PROJECT, 198, 2);
export const ATTEMPT_REF = formatResultAttemptRef(PROJECT, 77, 2);
/** Items of the attempt above, in manifest order. */
export const RESULT_ITEM_REFS = [
  formatResultItemRef(PROJECT, 77, 2, 1),
  formatResultItemRef(PROJECT, 77, 2, 2),
];
export const VALIDATION_REF = formatValidationRef(PROJECT, 301);
export const SECOND_VALIDATION_REF = formatValidationRef(PROJECT, 302);
export const FINDING_REF = formatValidationFindingRef(PROJECT, 301, 1);
export const SECOND_FINDING_REF = formatValidationFindingRef(PROJECT, 301, 2);
export const THIRD_FINDING_REF = formatValidationFindingRef(PROJECT, 301, 3);
/** A finding on `SIBLING_TASK_REF`'s result. */
export const SIBLING_FINDING_REF = formatValidationFindingRef(PROJECT, 308, 2);
/** Proposal 3, based on revision 4 of document 12. */
export const DOCUMENT_PROPOSAL_REF = formatDocumentProposalRef(PROJECT, 12, 3, 4);
export const DOCUMENT_REF = formatDocumentRef(PROJECT, 12);
export const DOCUMENT_REVISION_REF = formatDocumentRevisionRef(PROJECT, 12, 3);
export const NEXT_DOCUMENT_REVISION_REF = formatDocumentRevisionRef(PROJECT, 12, 4);
export const FIRST_DOCUMENT_REVISION_REF = formatDocumentRevisionRef(PROJECT, 12, 1);
export const WIREFRAME_REVISION_REF = formatWireframeRevisionRef(PROJECT, 14, 3);

export const HEAD_SHA = "9f2c4a1b7e08d35c6a4f2b91d7e3c0a58b6d4f21";
export const SHORT_SHA = "9f2c4a1";
export const OLDER_SHA = "3b71e05c9a2d48f1b60e7c35a9d2e8046f1c7b3a";

export const BRANCH = "unc/render-agent-messages-853/coordinator";
export const TARGET_BRANCH = "main";

/** 2026-03-14T09:26:53Z, a fixed instant so samples never move. */
export const AT_MS = Date.parse("2026-03-14T09:26:53.000Z");

/**
 * One `items:` line of a Result validation brief.
 *
 * `formatFrozenResultValidationAssignment` takes these pre-rendered, so the
 * line shape belongs to its caller, not to the formatter. The contract is
 * `- <item ref> (<registeredType>) <title>`, built at
 * `server/engine/results/validation-content.ts#buildFrozenResultValidationContent (itemLines)` over the attempt's
 * PRIMARY items only.
 */
export function resultItemLine(ref: string, registeredType: string, title: string): string {
  return `- ${ref} (${registeredType}) ${title}`;
}
