import type {
  EventPayloadJson,
  IntegrationInputPresentationJson,
  SystemInputKind,
} from "@/server/db/json-types";

export type SystemInputPayload = Extract<EventPayloadJson, { type: "SystemInput" }>;

/** Who authored a system-delivered message. Agent and human senders are the
 *  same shape so a call site can pass whichever it has; `wire` is the durable
 *  label either way. */
export interface SystemInputSender {
  agentId?: number | null;
  wire?: string | null;
  userId?: string | null;
}

/**
 * Single assembly point for a `SystemInput` payload.
 *
 * Every writer goes through here rather than spelling the object literal out
 * inline: the payload's structured fields are all optional, so a hand-rolled
 * copy that omits one is indistinguishable at read time from a legacy row that
 * predates them — the drift is invisible until the transcript renders it as a
 * plain bubble. Fields are omitted rather than set to `undefined` because the
 * wire schema is `.strict()` and the value is persisted as jsonb.
 */
export function buildSystemInputPayload(args: {
  kind: SystemInputKind;
  data?: { childAdmissionId: string };
  pendingInputId?: string;
  commandId?: string;
  text: string;
  sender?: SystemInputSender;
  todoSeq?: number | null;
  body?: string | null;
  recipientWire?: string;
  peerProjectId?: string;
  integration?: IntegrationInputPresentationJson;
}): SystemInputPayload {
  const { sender } = args;
  return {
    type: "SystemInput",
    kind: args.kind,
    ...(args.data === undefined ? {} : { data: args.data }),
    ...(args.pendingInputId === undefined ? {} : { pendingInputId: args.pendingInputId }),
    ...(args.commandId === undefined ? {} : { commandId: args.commandId }),
    text: args.text,
    ...(sender?.agentId != null ? { senderAgentId: sender.agentId } : {}),
    ...(sender?.wire != null ? { senderWire: sender.wire } : {}),
    ...(sender?.userId != null ? { senderUserId: sender.userId } : {}),
    ...(args.todoSeq != null ? { todoSeq: args.todoSeq } : {}),
    ...(args.body != null ? { body: args.body } : {}),
    ...(args.recipientWire === undefined ? {} : { recipientWire: args.recipientWire }),
    ...(args.peerProjectId === undefined ? {} : { peerProjectId: args.peerProjectId }),
    ...(args.integration === undefined ? {} : { integration: args.integration }),
  };
}
