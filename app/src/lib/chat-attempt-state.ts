import type { UiEventWire } from "@/lib/ui-event-wire";
import type {
  ChatDeliveryFailureCause,
  ChatRouteRecipient,
  RouteFailure,
} from "@/server/db/json-types";

export function chatRecipientKey(recipient: ChatRouteRecipient): string {
  return `${recipient.roleId}:${String(recipient.agentId)}`;
}
export interface ChatAttemptState {
  deliveryAttemptId: string;
  routingAttemptId: string;
  deliveredAt?: string;
  failedAt?: string;
  deliveryFailure?: { cause: ChatDeliveryFailureCause; attemptId: string };
  recipientFailures: RouteFailure[];
  routingPending: boolean;
  routingRetryPending: boolean;
  cancelled: boolean;
}
interface RecipientState {
  attemptId: string;
  failure?: RouteFailure;
  pending?: boolean;
  delivered?: boolean;
}
/** Journal order fences late evidence from superseded attempts. */
export function projectChatAttemptState(
  eventId: string,
  events: readonly Pick<UiEventWire, "id" | "createdAt" | "payload">[],
): ChatAttemptState {
  const state: ChatAttemptState = {
    deliveryAttemptId: eventId,
    routingAttemptId: eventId,
    recipientFailures: [],
    routingPending: false,
    routingRetryPending: false,
    cancelled: false,
  };
  const recipients = new Map<string, RecipientState>();
  for (const event of [...events].sort(
    (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
  )) {
    const payload = event.payload;
    // A people-addressed message has no agent recipient; recording it is delivery.
    if (payload.type === "UserChat" && event.id === eventId && payload.audience === "people") {
      state.deliveredAt = event.createdAt;
      continue;
    }
    if (
      payload.type === "InputSent" &&
      payload.triggeringEventId === eventId &&
      state.deliveryAttemptId === eventId
    ) {
      state.deliveredAt = event.createdAt;
      state.deliveryFailure = undefined;
      continue;
    }
    if (!("triggeringEventId" in payload) || payload.triggeringEventId !== eventId) continue;
    if (payload.type === "UserChatCancelled") state.cancelled = true;
    if (payload.type === "UserChatDeliveryRetried") {
      state.deliveryAttemptId = payload.attemptId;
      state.deliveredAt = undefined;
      state.deliveryFailure = undefined;
      state.failedAt = undefined;
    }
    if (
      payload.type === "UserChatDeliveryFailed" &&
      (payload.attemptId ?? eventId) === state.deliveryAttemptId
    ) {
      state.deliveryFailure = {
        cause: payload.cause ?? (payload.reason === "ttl" ? "ttl" : "refused"),
        attemptId: state.deliveryAttemptId,
      };
      state.deliveredAt = undefined;
      state.failedAt = event.createdAt;
    }
    if (payload.type === "UserChatRouteRetried") {
      state.routingAttemptId = payload.attemptId;
      state.routingPending = true;
      for (const recipient of payload.recipients)
        recipients.set(chatRecipientKey(recipient), {
          attemptId: payload.attemptId,
          pending: true,
        });
    }
    if (payload.type === "UserChatRouted") {
      const attemptId = payload.attemptId;
      if (attemptId === state.routingAttemptId) {
        state.routingPending = false;
        state.deliveredAt = event.createdAt;
      }
      for (const recipient of payload.recipients) {
        const key = chatRecipientKey(recipient);
        const current = recipients.get(key);
        if (!current || current.attemptId === attemptId) {
          const failure = payload.failures.find((f) => chatRecipientKey(f.recipient) === key);
          // A terminal input failure can precede the routing summary.
          recipients.set(key, {
            attemptId,
            failure: current?.failure ?? failure,
            delivered: current?.delivered,
            pending:
              !current?.delivered &&
              payload.pendingRecipients.some((r) => chatRecipientKey(r) === key),
          });
        }
      }
      for (const failure of payload.failures) {
        const key = chatRecipientKey(failure.recipient);
        const current = recipients.get(key);
        if (!current || current.attemptId === attemptId)
          recipients.set(key, { attemptId, failure });
      }
    }
    if (payload.type === "UserChatRouteFailed") {
      const key = chatRecipientKey(payload.recipient);
      const current = recipients.get(key);
      if (!current || current.attemptId === payload.attemptId)
        recipients.set(key, {
          attemptId: payload.attemptId,
          failure: {
            recipient: payload.recipient,
            cause: payload.cause,
            ...(payload.message ? { message: payload.message } : {}),
          },
        });
    }
    if (payload.type === "UserChatAttemptDelivered") {
      if (payload.recipient === null && payload.attemptId === state.deliveryAttemptId) {
        state.deliveredAt = event.createdAt;
        state.deliveryFailure = undefined;
      } else if (payload.recipient !== null) {
        const key = chatRecipientKey(payload.recipient);
        if (!recipients.has(key) || recipients.get(key)?.attemptId === payload.attemptId)
          recipients.set(key, { attemptId: payload.attemptId, delivered: true, pending: false });
      }
    }
  }
  state.routingRetryPending =
    state.routingPending ||
    (state.routingAttemptId !== eventId &&
      [...recipients.values()].some(
        (recipient) =>
          recipient.attemptId === state.routingAttemptId &&
          recipient.pending === true &&
          !recipient.failure,
      ));
  state.routingPending ||= [...recipients.values()].some(
    (recipient) => recipient.pending === true && !recipient.failure,
  );
  state.recipientFailures = [...recipients.values()].flatMap((recipient) =>
    recipient.failure ? [recipient.failure] : [],
  );
  return state;
}
