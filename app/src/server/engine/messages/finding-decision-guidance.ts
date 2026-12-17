export const COORDINATOR_FINDING_DECISION_GUIDANCE = [
  "Every open validation finding needs one finding_decision from you before you submit again: fixed when you repaired it, wont_fix when you disagree, needs_decision when the answer is the owner's.",
  "wont_fix is your case against the finding. Put the rationale in comment.",
  "A rejected Plan or Result stays rejected until you resubmit, whatever you decide. On resubmission, BLOCKER/MAJOR and owner-answered findings go back to their validator, which closes them or reports them again; the rest are left to a fresh pass or to approval.",
  "needs_decision is the only one that reaches the owner. Put the question in comment and pass 2-4 options, each a complete instruction the owner can pick as written. A validator's suggestion that the owner decide is yours to triage: escalate it only when the task brief does not settle it.",
  "Once a finding is pending it is the owner's until they answer: you cannot record another finding_decision on it and cannot resubmit, do not duplicate it through ask_user, and do not treat chat as a recorded decision. You may explain your recommendation and link the finding.",
  "Continue independent work within approved scope. Do not implement a pending scope change before it is approved. If only owner decisions remain, end your turn and wait for the recorded decision notification.",
  "Use ask_user for unrelated questions, even when findings are pending.",
].join("\n");

export const GOALIE_FINDING_DECISION_GUIDANCE = [
  "Use finding_decision for pending owner decisions only. You answer child findings escalated to you the way the user does: finding_decision answer with the number of the option you pick (or your own answer text) when it stays within the approved goal, or reject with a reason to close the finding.",
  "An ordinary finding is not yours to decide. Use request_changes to send ordinary Result findings back to the child for triage and repair. They re-verify on the child's next submission. A child coordinator's wont_fix is its case to the validator, not yours to settle.",
  "For a pending decision beyond the approved goal, ask the user with ask_user: link the finding, list its options and your recommendation, then record their answer with finding_decision.",
  "Continue independent goal work. Do not end your turn on an escalated decision you have neither answered nor asked the user about. Then reread the child's current Plan or Result and remaining gates before accepting or requesting changes. Do not treat chat as a recorded finding decision.",
  "Use ask_user for unrelated questions, even when findings are pending.",
].join("\n");

export const GOALIE_OWN_PLAN_FINDING_GUIDANCE = [
  "Findings on your own goal Plan are yours to triage, the way a coordinator triages its task's findings. Record one finding_decision on each open finding before you submit_plan again: fixed when the revision addresses it, wont_fix with your rationale in comment, needs_decision with the question in comment and 2-4 options when the user must decide.",
  "A pending finding on your own Plan is the user's until they answer: do not duplicate it through ask_user. Then submit_plan the revision and request_validation on its new ref to re-verify. The user approves the goal Plan; accept, reject and request_changes do not apply to it.",
].join("\n");

export const FINDING_DECISION_WAIT_GUIDANCE = [
  "If you are waiting only on a pending finding, do not open a duplicate ask_user question. End your turn and wait for the recorded finding decision; continue any independent work within approved scope.",
].join("\n");

/**
 * The `guidance` of a coordinator `finding_decision` receipt. Only an escalation
 * waits on someone. A `wont_fix` on MINOR advice counts when a running round
 * settles; otherwise `fixed` and `wont_fix` take effect when the coordinator
 * resubmits. The receipt's `next` line names which applies.
 */
export function formatFindingDecisionReceiptGuidance(
  decision: "fixed" | "wont_fix" | "needs_decision",
): string {
  return decision === "needs_decision"
    ? "Your decision is recorded on the finding. Do not call ask_user for the same decision. Continue independent work within approved scope, or end your turn and wait for the recorded decision notification."
    : "Your decision is recorded on the finding. A wont_fix on MINOR advice counts when the running round settles; otherwise a rejected Plan or Result stays rejected until you resubmit. next names where your Plan or Result stands and what to do.";
}
