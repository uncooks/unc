"use client";

import { useUncLink } from "@/contexts/unc-link";
import { useProjectSlugs } from "@/contexts/project-slugs";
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
  const projectSlugs = useProjectSlugs();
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
  // Inbound (`TS Test · replied`): under an agent filter, where `showSender` is
  // off and there is no run header at all. Naming the recipient there would
  // repeat the filtered agent on every row, while leaving the phrase bare would
  // leave the row with no identity whatsoever. So the SENDER leads the sentence
  // instead.
  //
  // A sender in another task (`agentId` null: "parent", "child #N") has no run
  // header either, so its row is inbound in every view; unfiltered it also
  // names the local recipient (`parent · asked · TS`). A recipient in another
  // task (`recipientLabel`) is named like a local one. Either external party
  // gets the neutral disc, and its linked project's current slug.
  const externalSender = ev.agentId == null;
  const inbound = externalSender || (filterAgentId != null && ev.agentId !== filterAgentId);
  const peerSlug =
    ev.peerProjectId !== undefined && ev.peerProjectId !== projectId
      ? projectSlugs.get(ev.peerProjectId)?.projectSlug
      : undefined;
  const external = (label: string) => (peerSlug ? `${label} · ${peerSlug}` : label);

  const senderIdentity = ev.agentId != null ? agentAvatarMap?.get(ev.agentId) : undefined;
  const senderPeer = inbound ? (
    <TranscriptPeer
      name={externalSender ? external(ev.senderWire) : senderDisplayName(ev.senderWire)}
      identity={senderIdentity}
    />
  ) : null;
  const recipientName =
    ev.recipientLabel !== undefined
      ? external(ev.recipientLabel)
      : recipient
        ? senderDisplayName(recipient)
        : null;
  const recipientIdentity =
    ev.recipientLabel === undefined && ev.recipientAgentId != null
      ? agentAvatarMap?.get(ev.recipientAgentId)
      : undefined;
  const recipientPeer =
    recipientName != null && (!inbound || filterAgentId == null) ? (
      <TranscriptPeer name={recipientName} identity={recipientIdentity} />
    ) : null;

  const prose = (
    <TranscriptProseRow
      actor={actorName}
      header={
        <>
          {senderPeer}
          <span className="shrink-0">{recipientPeer ? phrase.withPeer : phrase.bare}</span>
          {recipientPeer}
        </>
      }
      headerAction={openTodo}
      headerAriaLabel={openTodoLabel}
      body={ev.body}
      // A brief is addressed to the agent it names; a reply is addressed to
      // whoever asked. See `COMMS_KIND_INTENT`.
      audience={COMMS_KIND_INTENT[ev.inputKind] === "request" ? "agent" : "reader"}
      marker={inbound ? "inbound" : "none"}
      // The colour of whoever wrote the body below; none for an external sender.
      markerIdentity={inbound ? senderIdentity : undefined}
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
