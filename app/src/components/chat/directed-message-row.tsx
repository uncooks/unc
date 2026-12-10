"use client";

import { useChatVerbose } from "@/components/chat-verbose";
import { MarkdownView } from "@/components/markdown-view";
import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { useUncLink } from "@/contexts/unc-link";
import { COMMS_KIND_INTENT, COMMS_KIND_PHRASES } from "@/lib/system-input-kinds";
import { parseUserWire } from "@/lib/wire-names";
import { senderDisplayName } from "@/components/agent-tag";
import type { AgentAvatarIdentity } from "@/lib/role-avatar";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TranscriptProseRow } from "@/components/chat/transcript-prose-row";
import { TranscriptPeer } from "@/components/chat/transcript-peer";
import { UserTurnRow } from "@/components/chat/user-turn-row";
import { DeliveryFailureFrame } from "@/components/chat/delivery-failure";

type DirectedTranscriptEvent = Extract<ChatTranscriptEvent, { kind: "directed" }>;
export function DirectedMessageRow({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  agentRoleMap,
  agentAvatarMap,
  filterAgentId = null,
  actorName,
  onDiscardCommand,
}: {
  ev: DirectedTranscriptEvent;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  agentRoleMap?: Map<number, string>;
  /** Agent id → role face, for the counterparty's half-size avatar. */
  agentAvatarMap?: ReadonlyMap<number, AgentAvatarIdentity>;
  /** The agent the transcript is filtered to, when one is selected. Every row
   *  in that view involves it, so naming it would be pure repetition — see the
   *  bare phrase below. */
  filterAgentId?: number | null;
  /** The run frame's name for this row's author, handed down to lead the
   *  sentence instead of sitting on a line of its own. */
  actorName?: string;
  onDiscardCommand?: (commandId: string) => void;
}) {
  const uncLink = useUncLink();
  const { todoSeq } = ev;
  const recipient =
    ev.recipientAgentId != null
      ? (agentRoleMap?.get(ev.recipientAgentId) ?? `#${String(ev.recipientAgentId)}`)
      : null;
  const openTodo =
    uncLink && todoSeq != null && taskId
      ? () => {
          uncLink.open({ kind: "todo", taskId, seq: todoSeq }, { projectId });
        }
      : undefined;
  const openTodoLabel = todoSeq != null ? `Open todo #${String(todoSeq)}` : undefined;
  const phrase = COMMS_KIND_PHRASES[ev.inputKind];
  // An input removed without a receipt has no confirmed delivered text.
  const delivered =
    ev.deliveredText !== undefined && ev.deliveryFailure === undefined ? (
      <DeliveredText
        id={ev.id}
        text={ev.deliveredText}
        projectId={projectId}
        taskId={taskId}
        repoUrl={repoUrl}
        defaultBranch={defaultBranch}
      />
    ) : null;

  // A PERSON answering an `ask_user` question — the same user-turn shape a plan
  // verdict takes, through the same component (`UserTurnRow`, which carries the
  // reasoning for the shape).
  //
  // What the bubble alone cannot say is that this is not an unprompted turn, so
  // it takes a sentence above it naming the agent that asked and opening the
  // todo the answer belongs to.
  //
  // `senderWire` as a fallback, not decoration: `senderUserId` is optional and
  // absent on rows written before it existed, and there is no backfill, so
  // without it the bubble reaches only new answers. `parseUserWire` rather than
  // a prefix test, so the one place that decides what a user wire looks like
  // stays the one place that decides it.
  if (ev.senderUserId != null || parseUserWire(ev.senderWire) != null) {
    // Under a filter the recipient IS the agent every row involves, so naming
    // it would repeat a word that never varies.
    const namesAgent = filterAgentId == null || ev.recipientAgentId !== filterAgentId;
    const agentPeer =
      namesAgent && recipient != null ? (
        <TranscriptPeer
          name={senderDisplayName(recipient)}
          identity={
            ev.recipientAgentId != null ? agentAvatarMap?.get(ev.recipientAgentId) : undefined
          }
        />
      ) : null;
    return (
      <UserTurnRow
        sentence={
          <>
            <span className="shrink-0">{agentPeer ? phrase.withPeer : phrase.bare}</span>
            {agentPeer}
          </>
        }
        onOpen={openTodo}
        ariaLabel={openTodoLabel}
        body={ev.body}
        footer={delivered}
        failure={ev.deliveryFailure}
        projectId={projectId}
        taskId={taskId}
        repoUrl={repoUrl}
        defaultBranch={defaultBranch}
        testId={ev.pendingCommand ? "local-command-row" : "directed-message"}
        pending={Boolean(ev.pendingCommand)}
        onDiscard={
          ev.pendingCommand?.hadUnknownAttempt && onDiscardCommand
            ? () => {
                if (ev.commandId) onDiscardCommand(ev.commandId);
              }
            : undefined
        }
        data={{
          "data-direction": "user-reply",
          ...(ev.commandId ? { "data-command-id": ev.commandId } : {}),
          ...(ev.pendingCommand ? { "data-command-kind": ev.pendingCommand.kind } : {}),
        }}
      />
    );
  }

  // The header is a past-tense sentence with exactly ONE named end — the end
  // the surrounding view cannot already tell you.
  //
  // Outbound (`asked · TS`): the run header above already carries the sender's
  // avatar and name, so the phrase names the recipient and reads as what that
  // sender did.
  //
  // Inbound (`TS Test · replied`): this only happens under an agent filter,
  // where `showSender` is off and there is no run header at all. Naming the
  // recipient there would repeat the filtered agent on every row,
  // while leaving the phrase bare would leave the row with no identity
  // whatsoever. So the SENDER leads the sentence instead.
  const inbound = filterAgentId != null && ev.agentId !== filterAgentId;
  const peerAgentId = inbound ? ev.agentId : ev.recipientAgentId;
  const peerName = inbound
    ? senderDisplayName(ev.senderWire)
    : recipient
      ? senderDisplayName(recipient)
      : null;

  const peerIdentity = peerAgentId != null ? agentAvatarMap?.get(peerAgentId) : undefined;

  const peer = peerName != null ? <TranscriptPeer name={peerName} identity={peerIdentity} /> : null;

  const prose = (
    <TranscriptProseRow
      actor={actorName}
      header={
        inbound ? (
          <>
            {peer}
            <span className="shrink-0">{phrase.bare}</span>
          </>
        ) : (
          <>
            <span className="shrink-0">{peer ? phrase.withPeer : phrase.bare}</span>
            {peer}
          </>
        )
      }
      headerAction={openTodo}
      headerAriaLabel={openTodoLabel}
      body={ev.body}
      footer={delivered}
      // A brief is addressed to the agent it names; a reply is addressed to
      // whoever asked. See `COMMS_KIND_INTENT`.
      audience={COMMS_KIND_INTENT[ev.inputKind] === "request" ? "agent" : "reader"}
      marker={inbound ? "inbound" : "none"}
      // Inbound, the peer IS the sender, so this is the colour of whoever wrote
      // the body below.
      markerIdentity={inbound ? peerIdentity : undefined}
      projectId={projectId}
      taskId={taskId}
      repoUrl={repoUrl}
      defaultBranch={defaultBranch}
      testId="directed-message"
      data={{ "data-direction": inbound ? "inbound" : "outbound" }}
    />
  );
  return ev.deliveryFailure !== undefined ? (
    <DeliveryFailureFrame message={ev.deliveryFailure}>{prose}</DeliveryFailureFrame>
  ) : (
    prose
  );
}

/**
 * The text the recipient actually received, where the control plane framed the
 * sender's words — a worker assignment's task header, an attached document's
 * read instruction. Verbose only, and collapsed: the sender's words above are
 * what the reader came for.
 */
export function DeliveredText({
  id,
  text,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
}: {
  id: string;
  text: string;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}) {
  const verbose = useChatVerbose();
  const [expanded, setExpanded] = useTranscriptDisclosure(`delivered:${id}`);
  if (!verbose) return null;
  return (
    <div className="min-w-0" data-testid="delivered-text">
      <button
        type="button"
        className="text-xs text-muted-foreground hover:text-foreground"
        aria-expanded={expanded}
        onClick={(event) => {
          event.stopPropagation();
          setExpanded((open) => !open);
        }}
      >
        Delivered text
      </button>
      {expanded ? (
        <div className="min-w-0 whitespace-normal">
          <MarkdownView
            value={text}
            projectId={projectId}
            taskId={taskId}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
          />
        </div>
      ) : null}
    </div>
  );
}
