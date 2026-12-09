import { firstEventOfDisplayItem, type DisplayItem } from "@/lib/chat-transcript-groups";
import { formatQuestionAnswerBody, matchQuestionAnswers } from "@/lib/question-answer";
import type { CommandOverlayEntry } from "@/lib/command-contract";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import type { UiEventWire } from "@/lib/ui-event-wire";

/** Transcript confirmation remains authoritative while the todo slice catches up. */
export function questionHasAnswer(
  events: readonly UiEventWire[],
  taskId: string,
  seq: number,
): boolean {
  return events.some(
    (event) =>
      event.taskId === taskId &&
      event.payload.type === "SystemInput" &&
      event.payload.kind === "question_answered" &&
      event.payload.todoSeq === seq,
  );
}

export function isQuestionSubmission(entry: CommandOverlayEntry): boolean {
  return entry.kind === "answerUserQuestion" || entry.kind === "dismissUserQuestion";
}

/** Pending commands share one ordered tail; confirmed question rows supersede their overlay. */
export function pendingTranscriptCommands(
  events: readonly ChatTranscriptEvent[],
  commands: readonly CommandOverlayEntry[],
): CommandOverlayEntry[] {
  const confirmed = new Set(
    events.flatMap((event) =>
      event.kind === "directed" && event.commandId ? [event.commandId] : [],
    ),
  );
  return commands
    .filter((entry) => !isQuestionSubmission(entry) || !confirmed.has(entry.commandId))
    .sort((left, right) => left.createdAt - right.createdAt);
}

/** Command rows participate in the same keyed, windowed sequence as question answers. */
export function withPendingTranscriptCommands(
  items: readonly DisplayItem[],
  commands: readonly CommandOverlayEntry[],
): DisplayItem[] {
  const localItems = commands.flatMap((entry): DisplayItem[] => {
    if (
      isQuestionSubmission(entry) ||
      entry.kind === "closeConversation" ||
      entry.surface === "agent" ||
      (entry.surface === "chat" && entry.kind !== "sendCoordinatorInput")
    )
      return [];
    return [
      {
        type: "local-command",
        entry,
        idx: -1,
        ev: {
          kind: "user",
          id: `command:${entry.commandId}`,
          userId: entry.userId,
          text: entry.label,
          pending: true,
          agentId: null,
          createdAt: new Date(entry.createdAt).toISOString(),
        },
      },
    ];
  });
  const queuedAt = (item: DisplayItem): number | null => {
    if (item.type === "local-command") return item.entry.createdAt;
    const event = firstEventOfDisplayItem(item);
    return event?.kind === "directed" && event.pendingCommand
      ? event.pendingCommand.createdAt
      : null;
  };
  return [...items, ...localItems].sort((left, right) => {
    const leftAt = queuedAt(left);
    const rightAt = queuedAt(right);
    // Admission timestamps can follow a later command's local creation time.
    // Keep authoritative history ahead of the queue, whose mixed rows share
    // the browser's reserved order until their own transcript confirmation.
    if (leftAt === null) return rightAt === null ? 0 : -1;
    if (rightAt === null) return 1;
    return leftAt - rightAt;
  });
}

/** Provisional and confirmed answers share the directed row and its command key. */
export function withQuestionSubmissions(
  events: readonly ChatTranscriptEvent[],
  commands: readonly CommandOverlayEntry[],
): ChatTranscriptEvent[] {
  const confirmed = new Set(
    events.flatMap((event) =>
      event.kind === "directed" && event.commandId ? [event.commandId] : [],
    ),
  );
  const pending = commands.filter(
    (entry) => isQuestionSubmission(entry) && !confirmed.has(entry.commandId),
  );
  return [
    ...events,
    ...pending.map((entry): ChatTranscriptEvent => {
      const draft = entry.draft?.values;
      const values = draft && typeof draft === "object" && !Array.isArray(draft) ? draft : null;
      const recipient = values?.recipientAgentId;
      const answers = Array.isArray(entry.payload.answers)
        ? entry.payload.answers.filter((answer): answer is string => typeof answer === "string")
        : [];
      const questions = values?.questionContents;
      // Draft values are unvalidated client state: anything that does not match
      // the question shape falls back to the bare answers.
      const answered =
        Array.isArray(questions) &&
        questions.every((question): question is string => typeof question === "string")
          ? matchQuestionAnswers(questions, answers)
          : null;
      const answerBody =
        answered &&
        typeof values?.questionSenderWire === "string" &&
        typeof entry.payload.todoSeq === "number"
          ? formatQuestionAnswerBody(
              answered,
              values.questionSenderWire,
              entry.payload.todoSeq,
              typeof values.questionParentSeq === "number" ? values.questionParentSeq : null,
            )
          : answers.join("\n\n");
      const body =
        entry.kind === "dismissUserQuestion"
          ? typeof entry.payload.message === "string"
            ? entry.payload.message
            : "user did not answer"
          : answerBody;
      return {
        id: `command:${entry.commandId}`,
        commandId: entry.commandId,
        kind: "directed",
        inputKind: "question_answered",
        senderWire: "user_viewer",
        senderUserId: entry.userId,
        recipientAgentId: typeof recipient === "number" ? recipient : null,
        todoSeq: typeof entry.payload.todoSeq === "number" ? entry.payload.todoSeq : undefined,
        body,
        createdAt: new Date(entry.createdAt).toISOString(),
        agentId: null,
        pendingCommand: entry,
      };
    }),
  ];
}

export function questionRowKey(event: ChatTranscriptEvent): string {
  return event.kind === "directed" && event.commandId ? `command:${event.commandId}` : event.id;
}
