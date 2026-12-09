import type { ChatDeliveryFailureCause, RouteFailure } from "@/server/db/json-types";

const deliveryReasons: Record<ChatDeliveryFailureCause, string> = {
  retired: "the coordinator was retired",
  needs_manual_start: "the coordinator was stopped",
  stopped: "the coordinator was stopped",
  deliberate_stop: "the coordinator was stopped",
  loop_breaker: "the coordinator was stopped after repeated errors",
  suppressed: "the input was suppressed",
  refused: "the coordinator refused the input",
  ttl: "expired in the queue",
};
const recipientReasons: Record<RouteFailure["cause"], string> = {
  retired: "the agent was retired",
  needs_manual_start: "the agent was stopped",
  stopped: "the agent was stopped",
  loop_breaker: "the agent was stopped after repeated errors",
  suppressed: "the input was suppressed",
  refused: "the agent refused the input",
  ttl: "expired in the queue",
  plan_replaced: "the plan was replaced before the review started",
  result_superseded: "the Result was replaced before the review started",
  not_joinable: "the agent could not be joined",
  validation_refused: "the review could not start",
  witness_missing: "the message was sent before an update, retry to start the review",
};

export function chatDeliveryFailureCopy(cause: ChatDeliveryFailureCause): string {
  return `Not delivered · ${deliveryReasons[cause]}`;
}

export function chatRecipientFailureCopy(failure: RouteFailure): string {
  const { wire } = failure.recipient;
  if (!wire && failure.message) return `Not delivered · ${failure.message}`;
  const reason =
    (failure.cause === "validation_refused" || failure.cause === "not_joinable") && failure.message
      ? failure.message
      : recipientReasons[failure.cause];
  return `${wire ? `Not delivered to @${wire}` : "Not delivered"} · ${reason}`;
}
