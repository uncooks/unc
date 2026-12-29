import {
  buildAnswerPayload,
  formatAnswerLine,
  formatAnswersLine,
  formatAssignmentFinishedLine,
  formatAssignmentLine,
  formatBlockerLine,
  formatBlockerResolvedLine,
  formatCascadeReadyLine,
  formatDismissedLine,
  formatProvenanceClause,
  formatProvenanceTimestamp,
  formatQuestionLine,
  formatParentQuestionLine,
  formatAskChildSourceContent,
  formatChildCoordinatorSender,
  formatValidationQuestionLine,
  USER_QUESTION_REPLACED_BY_ASK_USER,
  USER_QUESTION_CLOSED_BY_CONVERSATION_RESET,
  formatChannelPrivacyMarker,
  formatAskUserReply,
  formatDocumentAccessReply,
  formatChannelAttachmentReply,
} from "@/server/engine/messages";
import {
  AT_MS,
  COORDINATOR_WIRE,
  GOAL_TASK_REF,
  HEAD_SHA,
  PLAN_REF,
  TASK_REF,
  USER_WIRE,
  WORKER_WIRE,
} from "../fixtures";
import { MANUAL_FORGE_NOTICE } from "../channel-fixtures";
import type { Group } from "../types";

const LONG_QUESTION =
  "Should the generator assert branch coverage, or is a hand-checked list enough for now?";

export const TODOS_GROUP: Group = {
  slug: "todo-delivery-lines",
  title: "Todo delivery lines",
  blurb:
    "Every todo that crosses between two agents, or between a person and an agent, arrives as one bracketed line. The bracket tag is what the receiver routes on, and the parenthetical names the tool that closes the todo — an agent that gets a line without one tends to answer into the void.",
  entries: [
    {
      symbol: "formatChannelPrivacyMarker",
      module: "delivery.ts",
      onBarrel: true,
      what: "An owner-only source-channel marker. Task content remains visible to project members; this does not designate a private task.",
      senders: ["server/engine/messages/channels.ts"],
      recipient: "the coordinator receiving attributed input",
      trigger: "appended to the integration input source line",
      branches: [
        {
          id: "B1",
          when: "the source channel is owner-only",
          source: "#formatChannelPrivacyMarker",
        },
        {
          id: "B2",
          when: "the source channel is public or unspecified",
          source: "#formatChannelPrivacyMarker",
        },
      ],
      variants: [],
      fragments: [
        {
          label: "Owner-only channel",
          when: "the source channel is private",
          covers: ["B1"],
          text: formatChannelPrivacyMarker("private"),
        },
      ],
      branchNotes: [
        {
          covers: ["B2"],
          reachability: "degenerate",
          why: "Public or unspecified provenance appends no marker; formatIntegrationInputSource supplies public for a non-private source.",
          exactReturn: formatChannelPrivacyMarker("public"),
        },
      ],
    },
    {
      symbol: "USER_QUESTION_CLOSED_BY_CONVERSATION_RESET",
      module: "sentinels.ts",
      onBarrel: true,
      what: "The resolution recorded on an open manager question closed during conversation reset.",
      senders: ["server/trpc/routers/task-orchestration.ts"],
      recipient: "recorded on the question todo",
      trigger: "the manager conversation is reset",
      branches: [],
      variants: [
        {
          label: "Conversation reset",
          when: "an open manager question closes with the reset",
          covers: [],
          text: USER_QUESTION_CLOSED_BY_CONVERSATION_RESET,
        },
      ],
    },
    {
      symbol: "formatAssignmentLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A unit of work handed to another agent, with the tool that reports it finished.",
      senders: ["server/engine/plan.ts", "server/engine/todo-create.ts"],
      recipient: "the assigned agent",
      trigger: "`workers assign` creates an assignment todo",
      branches: [],
      variants: [
        {
          label: "Assignment",
          when: "always",
          covers: [],
          text: formatAssignmentLine(
            COORDINATOR_WIRE,
            "Port the adapter's retry budget onto the scheduler and keep the old behaviour under a flag.",
            14,
          ),
        },
      ],
    },
    {
      symbol: "formatQuestionLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A question from one agent to another.",
      senders: ["server/engine/todo-create.ts"],
      recipient: "the asked agent",
      trigger: "`workers ask` creates a question todo",
      branches: [],
      variants: [
        {
          label: "Question",
          when: "always",
          covers: [],
          text: formatQuestionLine(
            WORKER_WIRE,
            "Does the flag default on or off for existing projects?",
            15,
          ),
        },
      ],
    },
    {
      symbol: "formatParentQuestionLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A parent coordinator's question to a live direct child's coordinator.",
      senders: ["server/engine/ask-child.ts"],
      recipient: "the child task's coordinator",
      trigger:
        "`ask_child` opens the question todo on the child; a finally stopped coordinator is revived to receive it",
      branches: [
        {
          id: "B1",
          when: "`returnedToPlanning` appends the line telling the child its parent also returned it to planning",
          source: "#formatParentQuestionLine",
        },
      ],
      variants: [
        {
          label: "Parent question",
          when: "a plain question",
          covers: [],
          text: formatParentQuestionLine({
            parentRef: GOAL_TASK_REF,
            content: "Which schema version did you target?",
            seq: 4,
          }),
        },
        {
          label: "Parent question with return to planning",
          when: "`ask_child` was called with `return_to_planning: true`",
          covers: ["B1"],
          text: formatParentQuestionLine({
            parentRef: GOAL_TASK_REF,
            content: "Split the migration into two steps before the backfill.",
            seq: 4,
            returnedToPlanning: true,
          }),
        },
      ],
    },
    {
      symbol: "formatAskChildSourceContent",
      module: "delivery.ts",
      onBarrel: true,
      what: "Content of the asker's own question todo recorded on the parent task by `ask_child`.",
      senders: ["server/engine/ask-child.ts"],
      recipient: "the asking parent coordinator, in its todo list",
      trigger: "`ask_child` records the parent side of the question pair",
      branches: [],
      variants: [
        {
          label: "Source todo",
          when: "always",
          covers: [],
          text: formatAskChildSourceContent({
            childRef: TASK_REF,
            content: "Which schema version did you target?",
          }),
        },
      ],
    },
    {
      symbol: "formatChildCoordinatorSender",
      module: "delivery.ts",
      onBarrel: true,
      what: "Sender named in the `[question #N answered]` line that returns a child coordinator's answer to the asking parent.",
      senders: ["server/engine/parent-answer-propagation.ts"],
      recipient: "the asking parent coordinator, inside `formatAnswerLine`",
      trigger:
        "the child coordinator answers an `ask_child` question and the `parent_answer_propagation` effect closes the parent's todo",
      branches: [],
      variants: [
        {
          label: "Sender",
          when: "always",
          covers: [],
          text: formatChildCoordinatorSender(TASK_REF),
        },
      ],
    },
    {
      symbol: "formatAskUserReply",
      module: "delivery.ts",
      onBarrel: true,
      what: "The `note` beside `id` in the `ask_user` result.",
      senders: ["server/mcp/tools/ask-user.ts"],
      recipient: "the coordinator, as the tool result",
      trigger: "`ask_user` returns",
      branches: [
        { id: "B1", when: "the questions merged into an open todo", source: "#formatAskUserReply" },
        { id: "B2", when: "replace closed an open todo", source: "#formatAskUserReply" },
        { id: "B3", when: "replace found no open todo", source: "#formatAskUserReply" },
        { id: "B4", when: "a new question todo is created", source: "#formatAskUserReply" },
        { id: "B15", when: "one question reads 1 question", source: "#formatAskUserReply" },
        { id: "B16", when: "multiple questions read N questions", source: "#formatAskUserReply" },
      ],
      variants: [
        {
          label: "Created",
          when: "a first question is recorded in unc",
          covers: ["B4"],
          text: formatAskUserReply({ id: 18, outcome: { kind: "created" } }),
        },
        {
          label: "Merged one",
          when: "one question joins an open todo",
          covers: ["B1", "B15"],
          text: formatAskUserReply({
            id: 18,
            outcome: { kind: "merged", addedCount: 1, totalCount: 2 },
          }),
        },
        {
          label: "Merged several",
          when: "several questions join an open todo",
          covers: ["B1", "B16"],
          text: formatAskUserReply({
            id: 18,
            outcome: { kind: "merged", addedCount: 2, totalCount: 3 },
          }),
        },
        {
          label: "Replaced",
          when: "replace closes an open question",
          covers: ["B2"],
          text: formatAskUserReply({ id: 19, outcome: { kind: "replaced", replacedSeq: 18 } }),
        },
        {
          label: "Nothing to replace",
          when: "no question is open",
          covers: ["B3"],
          text: formatAskUserReply({ id: 18, outcome: { kind: "nothing_to_replace" } }),
        },
      ],
    },
    {
      symbol: "formatChannelAttachmentReply",
      module: "delivery.ts",
      onBarrel: true,
      what: "The persisted answer to a channel attachment question reports the outcome of every proposed channel.",
      senders: ["server/engine/todos.ts"],
      recipient: "the agent that asked for the attachment",
      trigger: "a project member answers the attachment question in the browser",
      branches: [
        {
          id: "B1",
          when: "at least one new channel was attached",
          source: "#formatChannelAttachmentReply",
        },
        {
          id: "B2",
          when: "the user selected nothing or the selected channels were already attached",
          source: "#formatChannelAttachmentReply",
        },
        {
          id: "B3",
          when: "selected channels were already attached",
          source: "#formatChannelAttachmentReply",
        },
        {
          id: "B4",
          when: "some proposed channels were not selected",
          source: "#formatChannelAttachmentReply",
        },
      ],
      variants: [
        {
          label: "Attached a new channel",
          when: "the answer attaches a forge item",
          covers: ["B1"],
          text: formatChannelAttachmentReply({
            attachedNotices: [MANUAL_FORGE_NOTICE],
            alreadyAttached: [],
            notSelected: [],
          }),
        },
        {
          label: "Attached, already attached, and not selected",
          when: "the answer has all three outcomes",
          covers: ["B1", "B3", "B4"],
          text: formatChannelAttachmentReply({
            attachedNotices: [MANUAL_FORGE_NOTICE],
            alreadyAttached: [
              { ref: "issue/14", channelId: "22222222-2222-4222-8222-222222222222" },
            ],
            notSelected: ["pr/15"],
          }),
        },
        {
          label: "Nothing new",
          when: "the answer adds no new channel",
          covers: ["B2", "B3", "B4"],
          text: formatChannelAttachmentReply({
            attachedNotices: [],
            alreadyAttached: [
              { ref: "issue/14", channelId: "22222222-2222-4222-8222-222222222222" },
            ],
            notSelected: ["pr/15"],
          }),
        },
      ],
    },
    {
      symbol: "formatDocumentAccessReply",
      module: "delivery.ts",
      onBarrel: true,
      what: "The `note` beside `id` in the `request_document_access` result. Every branch ends by saying how the answer and the grants arrive.",
      senders: ["server/mcp/tools/document-access.ts"],
      recipient: "the coordinator, as the tool result",
      trigger: "`request_document_access` returns",
      branches: [
        {
          id: "B1",
          when: "the request merged into an open access request",
          source: "#formatDocumentAccessReply",
        },
        {
          id: "B2",
          when: "the merged refs added no new document",
          source: "#formatDocumentAccessReply",
        },
        {
          id: "B3",
          when: "replace closed an open access request",
          source: "#formatDocumentAccessReply",
        },
        {
          id: "B4",
          when: "replace found no open access request",
          source: "#formatDocumentAccessReply",
        },
        {
          id: "B5",
          when: "a new access request todo is created",
          source: "#formatDocumentAccessReply",
        },
        { id: "B6", when: "one document reads 1 document", source: "#formatDocumentAccessReply" },
        {
          id: "B7",
          when: "multiple documents read N documents",
          source: "#formatDocumentAccessReply",
        },
      ],
      variants: [
        {
          label: "Created",
          when: "a first access request is recorded",
          covers: ["B5"],
          text: formatDocumentAccessReply({ id: 18, outcome: { kind: "created" } }),
        },
        {
          label: "Merged",
          when: "new documents join an open access request",
          covers: ["B1", "B6", "B7"],
          text: formatDocumentAccessReply({
            id: 18,
            outcome: { kind: "merged", addedCount: 1, totalCount: 3 },
          }),
        },
        {
          label: "Merged, no new documents",
          when: "every ref is already on the open access request",
          covers: ["B1", "B2", "B7"],
          text: formatDocumentAccessReply({
            id: 18,
            outcome: { kind: "merged", addedCount: 0, totalCount: 2 },
          }),
        },
        {
          label: "Replaced",
          when: "replace closes an open access request",
          covers: ["B3"],
          text: formatDocumentAccessReply({
            id: 19,
            outcome: { kind: "replaced", replacedSeq: 18 },
          }),
        },
        {
          label: "Nothing to replace",
          when: "no access request is open",
          covers: ["B4"],
          text: formatDocumentAccessReply({ id: 18, outcome: { kind: "nothing_to_replace" } }),
        },
      ],
    },
    {
      symbol: "USER_QUESTION_REPLACED_BY_ASK_USER",
      module: "sentinels.ts",
      onBarrel: true,
      what: "The resolution written on an open question that `ask_user` with `replace: true` closed. Nothing is delivered to the coordinator for it; it asked for the replacement.",
      senders: ["server/engine/todo-create.ts"],
      recipient: "recorded on the todo",
      trigger:
        "`ask_user(..., replace: true)` while the coordinator has an open question to that user",
      branches: [],
      variants: [
        {
          label: "Sentinel",
          when: "always",
          covers: [],
          text: USER_QUESTION_REPLACED_BY_ASK_USER,
        },
      ],
    },
    {
      symbol: "formatValidationQuestionLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "The validator's variant of a question todo.",
      senders: [
        "server/engine/plan-validation.ts",
        "server/engine/result-validation-lifecycle.ts",
        "server/engine/todo-create.ts",
      ],
      recipient: "the validator",
      trigger: "a validation pass is dispatched",
      branches: [],
      variants: [
        {
          label: "Validation request",
          when: "always",
          covers: [],
          text: formatValidationQuestionLine(
            COORDINATOR_WIRE,
            `Review Plan revision ${PLAN_REF}`,
            16,
          ),
        },
      ],
    },
    {
      symbol: "formatBlockerLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A worker declaring it cannot proceed. Routes to whoever can unblock it.",
      senders: ["server/engine/todo-create.ts"],
      recipient: "the coordinator",
      trigger: "`raise_blocker`",
      branches: [],
      variants: [
        {
          label: "Blocker",
          when: "always",
          covers: [],
          text: formatBlockerLine(
            WORKER_WIRE,
            "The scheduler test fixture has no clock seam; I cannot test the budget without one.",
            17,
          ),
        },
      ],
    },
    {
      symbol: "formatProvenanceTimestamp",
      module: "delivery.ts",
      onBarrel: true,
      what: "ISO-8601 UTC to the second. One format across every message that stamps a time.",
      senders: ["server/engine/messages/delivery.ts", "server/engine/messages/followup.ts"],
      recipient: "embedded in other messages",
      trigger: "any message carrying a human-input timestamp",
      branches: [],
      variants: [
        { label: "Timestamp", when: "always", covers: [], text: formatProvenanceTimestamp(AT_MS) },
      ],
    },
    {
      symbol: "formatProvenanceClause",
      module: "delivery.ts",
      onBarrel: true,
      what: "Where a human's words entered the system and when.",
      senders: ["embedded by answer lines and UI chat messages"],
      recipient: "embedded in other messages",
      trigger: "an answer or message with a human surface behind it",
      branches: [
        {
          id: "B1",
          when: "no provenance yields an empty clause",
          source: "#formatProvenanceClause",
        },
        {
          id: "B2",
          when: "human UI input",
          source: "#formatProvenanceClause",
        },
      ],
      notes: [
        "`atMs` is stamped once, from the todo completion instant for a browser answer, never re-derived at framing time: framing runs again on a retry, and the delivered payload is hashed into the replay identity.",
        "Reply provenance is descriptive. Outbound provider delivery requires a current core channel and subscription.",
      ],
      variants: [
        {
          label: "unc UI",
          when: "human UI input",
          covers: ["B2"],
          text: formatProvenanceClause({ atMs: AT_MS }),
        },
      ],
      branchNotes: [
        {
          covers: ["B1"],
          reachability: "degenerate",
          why: "An agent's own `answer_question` and a goal-bridge propagation pass no provenance, since neither has a human surface behind it. The clause is then the empty string, which has no bytes to show.",
          exactReturn: formatProvenanceClause(undefined),
        },
      ],
    },
    {
      symbol: "formatAnswerLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A single answer delivered back to the agent that asked.",
      senders: ["via `buildAnswerPayload`"],
      recipient: "the asking agent",
      trigger: "a question todo is answered",
      branches: [
        {
          id: "B1",
          when: "a `parentSeq` adds the blocker back-reference",
          source: "#formatAnswerLine",
        },
        {
          id: "B2",
          when: "the provenance clause, in each of its shapes",
          source: "#formatAnswerLine",
        },
      ],
      variants: [
        {
          label: "Answer",
          when: "a plain answer with UI provenance",
          covers: ["B2"],
          text: formatAnswerLine(
            USER_WIRE,
            null,
            15,
            "Off for existing projects, on for new ones.",
            {
              atMs: AT_MS,
            },
          ),
        },
        {
          label: "Answer to a blocker's question",
          when: "the question was raised under a blocker todo",
          covers: ["B1"],
          text: formatAnswerLine(USER_WIRE, 17, 15, "Add the clock seam; it is overdue anyway.", {
            atMs: AT_MS,
          }),
        },
      ],
    },
    {
      symbol: "formatAnswersLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "The multi-question variant, one numbered line per question.",
      senders: ["via `buildAnswerPayload`"],
      recipient: "the asking agent",
      trigger: "a todo carrying several questions is answered",
      branches: [
        {
          id: "B1",
          when: "a `parentSeq` adds the blocker back-reference",
          source: "#formatAnswersLine",
        },
        {
          id: "B2",
          when: "the provenance clause, in each of its shapes",
          source: "#formatAnswersLine",
        },
      ],
      variants: [
        {
          label: "Answers",
          when: "several questions answered at once, not under a blocker",
          covers: ["B2"],
          text: formatAnswersLine(
            USER_WIRE,
            null,
            15,
            "1. Does the flag default on: Off for existing projects.\n2. Ship behind a flag at all: Yes.",
            { atMs: AT_MS },
          ),
        },
        {
          label: "Answers to a blocker's questions",
          when: "the questions hung off a blocker todo, so the line back-references it",
          covers: ["B1"],
          text: formatAnswersLine(
            USER_WIRE,
            17,
            15,
            "1. Does the flag default on: Off for existing projects.\n2. Ship behind a flag at all: Yes.",
            { atMs: AT_MS },
          ),
        },
      ],
    },
    {
      symbol: "buildAnswerPayload",
      module: "delivery.ts",
      onBarrel: true,
      what: "Chooses between the single and multi answer shapes and returns both the delivered line and the stored resolution. `answerQuestionCore` matches answers to questions first: a todo with several questions takes exactly one answer per question, any other todo takes its first answer, and anything else is refused before this runs.",
      senders: ["server/engine/todos.ts"],
      recipient: "the asking agent",
      trigger: "any question todo completion",
      branches: [
        {
          id: "B1",
          when: "more than one question takes the multi path",
          source: "#buildAnswerPayload",
        },
        { id: "B2", when: "otherwise the single path", source: "#buildAnswerPayload" },
        {
          id: "B3",
          when: "question text over 50 characters is truncated with an ellipsis",
          source: "#buildAnswerPayload",
        },
        {
          id: "B4",
          when: "the stored resolution drops the provenance clause",
          source: "#buildAnswerPayload",
        },
      ],
      variants: [
        {
          label: "Single question",
          when: "one question, or none recorded",
          covers: ["B2"],
          text: buildAnswerPayload(
            15,
            { kind: "single", answer: "Off for existing projects, on for new ones." },
            USER_WIRE,
            null,
            { atMs: AT_MS },
          ).deliveryLine,
        },
        {
          label: "Several questions",
          when: "more than one question; note the third is truncated at 50 characters",
          covers: ["B1", "B3"],
          text: buildAnswerPayload(
            15,
            {
              kind: "multi",
              pairs: [
                { question: "Flag default?", answer: "Off for existing." },
                { question: "Ship behind a flag?", answer: "Yes." },
                { question: LONG_QUESTION, answer: "Assert it." },
              ],
            },
            USER_WIRE,
            null,
            { atMs: AT_MS },
          ).deliveryLine,
        },
      ],
      fragments: [
        {
          label: "Stored resolution",
          when: "a multi answer under a blocker as recorded on the todo, without provenance",
          covers: ["B4"],
          text: buildAnswerPayload(
            15,
            {
              kind: "multi",
              pairs: [
                { question: "Flag default?", answer: "Off for existing." },
                { question: "Ship behind a flag?", answer: "Yes." },
              ],
            },
            USER_WIRE,
            17,
            { atMs: AT_MS },
          ).resolution,
        },
      ],
    },
    {
      symbol: "formatDismissedLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A question closed without being answered.",
      senders: ["server/engine/todos.ts"],
      recipient: "the asking agent",
      trigger: "the user dismisses a pending question",
      branches: [
        {
          id: "B1",
          when: "a `parentSeq` adds the blocker back-reference",
          source: "#formatDismissedLine",
        },
      ],
      variants: [
        {
          label: "Dismissed",
          when: "a plain dismissal",
          covers: [],
          text: formatDismissedLine(
            USER_WIRE,
            null,
            15,
            "Not worth deciding now; pick one and move.",
          ),
        },
        {
          label: "Dismissed under a blocker",
          when: "the question hung off a blocker todo",
          covers: ["B1"],
          text: formatDismissedLine(USER_WIRE, 17, 15, "Answered in chat already."),
        },
      ],
    },
    {
      symbol: "formatBlockerResolvedLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A blocker closed by the agent that owned it.",
      senders: ["server/engine/todos.ts"],
      recipient: "the blocked agent",
      trigger: "`resolve_blocker`",
      branches: [
        {
          id: "B1",
          when: "a commit sha is appended when one is given",
          source: "#formatBlockerResolvedLine",
        },
      ],
      variants: [
        {
          label: "Resolved",
          when: "no commit",
          covers: [],
          text: formatBlockerResolvedLine(
            COORDINATOR_WIRE,
            17,
            "Clock seam added to the fixture; go ahead.",
          ),
        },
      ],
      fragments: [
        {
          label: "With a commit",
          when: "`commitSha` is given",
          covers: ["B1"],
          text: formatBlockerResolvedLine(
            COORDINATOR_WIRE,
            17,
            "Clock seam added to the fixture; go ahead.",
            HEAD_SHA,
          ),
        },
      ],
    },
    {
      symbol: "formatAssignmentFinishedLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A worker reporting its assignment done.",
      senders: ["server/engine/todos.ts"],
      recipient: "the assigning agent",
      trigger: "`finish_assignment`",
      branches: [
        {
          id: "B1",
          when: "a commit sha is appended when one is given",
          source: "#formatAssignmentFinishedLine",
        },
      ],
      variants: [
        {
          label: "Finished",
          when: "no commit",
          covers: [],
          text: formatAssignmentFinishedLine(
            WORKER_WIRE,
            14,
            "Budget moved to the scheduler. Old path kept behind `schedulerRetryBudget`.",
          ),
        },
      ],
      fragments: [
        {
          label: "With a commit",
          when: "`commitSha` is given",
          covers: ["B1"],
          text: formatAssignmentFinishedLine(
            WORKER_WIRE,
            14,
            "Budget moved to the scheduler. Old path kept behind `schedulerRetryBudget`.",
            HEAD_SHA,
          ),
        },
      ],
    },
    {
      symbol: "formatCascadeReadyLine",
      module: "delivery.ts",
      onBarrel: true,
      what: "A child todo finished under a blocker, so the blocker can now be closed. Names the exact call, because the coordinator otherwise reads this as information and leaves the blocker open.",
      senders: ["server/engine/todos.ts"],
      recipient: "the agent holding the blocker",
      trigger: "a child todo of a blocker todo completes",
      branches: [
        {
          id: "B1",
          when: "a commit sha is appended when one is given",
          source: "#formatCascadeReadyLine",
        },
      ],
      variants: [
        {
          label: "Cascade ready",
          when: "no commit",
          covers: [],
          text: formatCascadeReadyLine(
            21,
            WORKER_WIRE,
            "Clock seam landed in the fixture.",
            undefined,
            17,
          ),
        },
        {
          label: "With a commit",
          when: "the finished assignment carried a commit",
          covers: ["B1"],
          text: formatCascadeReadyLine(
            21,
            WORKER_WIRE,
            "Clock seam landed in the fixture.",
            HEAD_SHA,
            17,
          ),
        },
      ],
    },
  ],
};
