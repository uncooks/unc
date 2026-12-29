import {
  CREATE_TODO_NO_APPROVED_PLAN_WARNING,
  PLAN_APPROVED,
  PLAN_VALIDATION_INSTRUCTION,
  USER_QUESTION_SUPERSEDED_BY_PLAN_APPROVAL,
  USER_QUESTION_SUPERSEDED_BY_PLAN_REJECTION,
  USER_QUESTION_SUPERSEDED_BY_SUBMIT_PLAN,
  formatDiffCommentsMessage,
  formatDocumentDiffCommentsMessage,
  formatResultChangesRequestedMessage,
  formatPlanCommentsMessage,
  formatPlanRejectedMessage,
  formatPlanningPhaseRefusal,
  formatWireframeCommentsMessage,
} from "@/server/engine/messages";
import {
  ATTEMPT_REF,
  DOCUMENT_PROPOSAL_REF,
  DOCUMENT_REVISION_REF,
  FIRST_DOCUMENT_REVISION_REF,
  NEXT_DOCUMENT_REVISION_REF,
  PLAN_REF,
  SHORT_SHA,
  WIREFRAME_REVISION_REF,
} from "../fixtures";
import type { Group } from "../types";

export const PLANNING_GROUP: Group = {
  slug: "planning-gate-and-review",
  title: "Planning gate and review",
  blurb:
    "The plan gate is the one place a coordinator is stopped and made to wait for a person. These are the verdicts that release it, the comment shapes that send it back, and the sentinels that close out questions the gate overtook.",
  entries: [
    {
      symbol: "PLAN_APPROVED",
      module: "delivery.ts",
      onBarrel: true,
      what: "The whole approval message. Deliberately four words: approval carries no instructions, because the plan already holds them.",
      senders: ["server/engine/plan.ts", "server/trpc/routers/task-orchestration.ts"],
      recipient: "the coordinator",
      trigger: "the user approves a submitted plan",
      branches: [],
      variants: [{ label: "Approval", when: "always", covers: [], text: PLAN_APPROVED }],
    },
    {
      symbol: "formatPlanningPhaseRefusal",
      module: "delivery.ts",
      onBarrel: true,
      what: "The MCP error for `submit_result` or `create_task` called while the task is in `plan`.",
      senders: [
        "server/mcp/plan-gate.ts",
        "server/engine/results/submission.ts",
        "server/engine/results/service.ts",
      ],
      recipient: "the coordinator (MCP tool error)",
      trigger: "`submit_result` or `create_task` while the task phase is `plan`",
      branches: [
        {
          id: "B1",
          when: "a plan gate other than `authoring`: the plan is already submitted",
          source: "#formatPlanningPhaseRefusal",
        },
        { id: "B2", when: "plan approval on", source: "#formatPlanningPhaseRefusal" },
        {
          id: "B3",
          when: "approval off, validation on",
          source: "#formatPlanningPhaseRefusal",
        },
        {
          id: "B4",
          when: "approval and validation off: no gate to name",
          source: "#formatPlanningPhaseRefusal",
        },
      ],
      variants: [
        {
          label: "Nothing gates the plan",
          when: "`authoring`, plan approval off, validation off",
          covers: ["B4"],
          text: formatPlanningPhaseRefusal({
            tool: "submit_result",
            planGate: "authoring",
            requirePlanApproval: false,
            validationEffort: "off",
          }),
        },
        {
          label: "Approval required",
          when: "`authoring`, plan approval on",
          covers: ["B2"],
          text: formatPlanningPhaseRefusal({
            tool: "create_task",
            planGate: "authoring",
            requirePlanApproval: true,
            validationEffort: "off",
          }),
        },
        {
          label: "Validation required",
          when: "`authoring`, plan approval off, validation on",
          covers: ["B3"],
          text: formatPlanningPhaseRefusal({
            tool: "create_task",
            planGate: "authoring",
            requirePlanApproval: false,
            validationEffort: "medium",
          }),
        },
        {
          label: "Plan under review",
          when: "any other plan gate",
          covers: ["B1"],
          text: formatPlanningPhaseRefusal({
            tool: "submit_result",
            planGate: "awaiting_user",
            requirePlanApproval: true,
            validationEffort: "off",
          }),
        },
      ],
    },
    {
      symbol: "PLAN_VALIDATION_INSTRUCTION",
      module: "validation.ts",
      onBarrel: true,
      what: "Tells the coordinator to stop and wait while a validator reads its plan. The last clause is the point: without it a coordinator tends to resubmit into an open round.",
      senders: ["server/engine/plan.ts"],
      recipient: "the coordinator",
      trigger: "a plan validation round opens on a submitted plan",
      branches: [],
      variants: [
        {
          label: "Validation in progress",
          when: "always",
          covers: [],
          text: PLAN_VALIDATION_INSTRUCTION,
        },
      ],
    },
    {
      symbol: "formatPlanRejectedMessage",
      module: "delivery.ts",
      onBarrel: true,
      what: "Browser plan Reject submits filled comments directly in New, without a dialog; it requires at least one filled comment quoting a genuine plan region. The `task.rejectPlan` API also accepts freeform `feedback`, trims it, and refuses a rejection with neither feedback nor comments.",
      senders: ["server/trpc/routers/task-orchestration.ts"],
      recipient: "the coordinator",
      trigger: "the user rejects a submitted plan",
      branches: [
        {
          id: "B1",
          when: "no comments, feedback present — the single-line shape",
          source: "#formatPlanRejectedMessage",
        },
        {
          id: "B2",
          when: "a comment with a quote leads with that quote as inline code",
          source: "#formatPlanRejectedMessage",
        },
        {
          id: "B3",
          when: "a comment with an empty quote is an excerpt-less note",
          source: "#formatPlanRejectedMessage",
        },
      ],
      notes: [
        "API `feedback` sent alongside region comments reaches the formatter as the last, excerpt-less comment, headed `Additional feedback`. A recovered excerpt-less comment can accompany a browser rejection with a filled anchored comment.",
      ],
      variants: [
        {
          label: "Feedback only",
          when: "`task.rejectPlan` API input with only the `feedback` field",
          covers: ["B1"],
          text: formatPlanRejectedMessage({
            kind: "feedback",
            feedback:
              "The generator is right but nothing proves the branch list is complete. Make coverage an assertion.",
          }),
        },
        {
          label: "Region comments",
          when: "a filled anchored comment accompanied by recovered excerpt-less feedback",
          covers: ["B2", "B3"],
          text: formatPlanRejectedMessage({
            kind: "comments",
            comments: [
              {
                quote:
                  "Add `app/scripts/render-agent-messages.ts`: a declarative catalogue\nplus a markdown renderer.",
                body: "A script is fine. A script nobody runs again is not. Say when it gets re-run.",
              },
              {
                quote: "",
                body: "Also: this needs to survive someone editing a message next week.",
              },
            ],
          }),
        },
        {
          label: "Comments and feedback",
          when: "`task.rejectPlan` API input with both `comments` and `feedback`",
          covers: ["B2", "B3"],
          text: formatPlanRejectedMessage({
            kind: "comments",
            comments: [
              {
                quote: "Every emitted line is right-trimmed.",
                body: "That edits the formatter's own bytes. Assert instead of repairing.",
              },
              { quote: "", body: "Otherwise the shape is right." },
            ],
          }),
        },
      ],
    },
    {
      symbol: "formatPlanCommentsMessage",
      module: "delivery.ts",
      onBarrel: true,
      what: "The same region comments as a rejection, sent while the plan stays pending review: the plan is neither rejected nor approved.",
      senders: ["server/engine/plan-comments.ts"],
      recipient: "the coordinator",
      trigger: "the user sends plan comments with Comment instead of Reject with comments",
      branches: [
        {
          id: "B1",
          when: "a comment with a quote leads with that quote as inline code",
          source: "#formatPlanCommentsMessage",
        },
        {
          id: "B2",
          when: "a comment with an empty quote is an excerpt-less note",
          source: "#formatPlanCommentsMessage",
        },
      ],
      notes: [
        "Comment appears in New once a comment has text; `commentOnPlan` takes no separate feedback field. Feedback restored from a refused legacy rejection becomes an excerpt-less comment, which can be sent with Comment or accompany an anchored Reject. There is no general note composer in the plan view.",
      ],
      variants: [
        {
          label: "Region comments and excerpt-less note",
          when: "filled region comments with restored feedback",
          covers: ["B1", "B2"],
          text: formatPlanCommentsMessage({
            planRef: PLAN_REF,
            comments: [
              {
                quote:
                  "Add `app/scripts/render-agent-messages.ts`: a declarative catalogue\nplus a markdown renderer.",
                body: "Does the catalogue cover the new message too, or only the ones that existed when you wrote it?",
              },
              {
                quote: "",
                body: "No objection to the shape. Answer that and I will approve.",
              },
            ],
          }),
        },
      ],
    },
    {
      symbol: "formatWireframeCommentsMessage",
      module: "delivery.ts",
      onBarrel: true,
      what: "A batch of element comments and/or general feedback on one immutable wireframe revision.",
      senders: ["server/engine/wireframe-comments.ts"],
      recipient: "the selected task's coordinator or runtime manager",
      trigger: "a project member submits wireframe notes from a task-scoped exact-revision viewer",
      branches: [
        {
          id: "B1",
          when: "general feedback is supplied",
          source: "#formatWireframeCommentsMessage",
        },
      ],
      notes: [
        "Element names come from the stored revision. The comment body is the only person-authored text in each bullet.",
      ],
      variants: [
        {
          label: "Wireframe note batch",
          when: "only element notes are submitted",
          covers: [],
          text: formatWireframeCommentsMessage({
            ref: WIREFRAME_REVISION_REF,
            comments: [
              {
                elementId: "save-button",
                elementName: "Save changes",
                offsetX: 18,
                offsetY: 11,
                body: "Align this with the pinned email field.",
              },
              {
                elementId: "billing-badge",
                elementName: "Trial",
                offsetX: 7,
                offsetY: 6,
                body: "Use the warning treatment here.",
              },
            ],
          }),
        },
        {
          label: "General wireframe feedback",
          when: "no element notes are submitted",
          covers: ["B1"],
          text: formatWireframeCommentsMessage({
            ref: WIREFRAME_REVISION_REF,
            comments: [],
            feedback: "Keep the entire form compact enough for a phone.",
          }),
        },
        {
          label: "Element note and general feedback",
          when: "both are submitted",
          covers: ["B1"],
          text: formatWireframeCommentsMessage({
            ref: WIREFRAME_REVISION_REF,
            comments: [
              {
                elementId: "save-button",
                elementName: "Save changes",
                offsetX: 18,
                offsetY: 11,
                body: "Align this with the pinned email field.",
              },
            ],
            feedback: "Keep the entire form compact enough for a phone.",
          }),
        },
      ],
    },
    {
      symbol: "formatDiffCommentsMessage",
      module: "delivery.ts",
      onBarrel: true,
      what: "Comments left on lines of a diff in the code-review drawer.",
      senders: ["server/trpc/routers/task-orchestration.ts"],
      recipient: "the coordinator",
      trigger: "the user submits line comments from the code-review drawer",
      branches: [
        {
          id: "B1",
          when: "one comment is singular, several are counted",
          source: "#formatDiffCommentsMessage",
        },
        {
          id: "B2",
          when: "trimmed feedback becomes a trailing paragraph",
          source: "#formatDiffCommentsMessage",
        },
        {
          id: "B3",
          when: "the scope names a short commit, the uncommitted changes, or the whole task",
          source: "#formatDiffCommentsMessage",
        },
      ],
      notes: [
        "The scope label (`commit 7094b08`, `the uncommitted changes`, `the whole task`) names what was under review because the same file and line mean different things in different scopes.",
      ],
      variants: [
        {
          label: "One comment",
          when: "a single line comment",
          covers: ["B1", "B3"],
          text: formatDiffCommentsMessage({
            scope: { kind: "commit", sha: SHORT_SHA },
            comments: [
              {
                file: "app/scripts/render-agent-messages.ts",
                line: 88,
                side: "new",
                body: "This trims the formatter's output. That is the bug the whole script is supposed to prevent.",
              },
            ],
          }),
        },
        {
          label: "Several comments with feedback",
          when: "more than one comment, plus freeform feedback",
          covers: ["B1", "B2", "B3"],
          text: formatDiffCommentsMessage({
            scope: { kind: "uncommitted" },
            comments: [
              {
                file: "app/src/server/engine/messages/delivery.ts",
                line: 111,
                side: "new",
                body: "Is this branch ever reachable?",
              },
              {
                file: "app/scripts/agent-messages/groups/planning.ts",
                line: 42,
                side: "new",
                body: "Good — the note says which caller decides it.",
              },
            ],
            feedback: "Land it once the first one is answered.",
          }),
        },
      ],
    },
    {
      symbol: "formatDocumentDiffCommentsMessage",
      module: "delivery.ts",
      onBarrel: true,
      what: "Comments on a document diff. The first line carries the one fact an agent would otherwise guess wrong: commenting on a proposal during Result review is feedback, not a rejection, and the Result is still pending.",
      senders: ["server/engine/document-diff-comments.ts"],
      recipient: "the document's owning agent",
      trigger: "the user comments on a document proposal or a revision diff",
      branches: [
        {
          id: "B1",
          when: "a proposal diff reviewed under a Result attempt names the attempt and says the Result stands",
          source: "#formatDocumentDiffCommentsMessage",
        },
        { id: "B2", when: "a bare proposal diff", source: "#formatDocumentDiffCommentsMessage" },
        {
          id: "B3",
          when: "a revision diff between two revisions",
          source: "#formatDocumentDiffCommentsMessage",
        },
        {
          id: "B4",
          when: "a revision diff with a null `fromRef` renders `empty`",
          source: "#formatDocumentDiffCommentsMessage",
        },
        {
          id: "B5",
          when: "a comment with a line number says which line",
          source: "#formatDocumentDiffCommentsMessage",
        },
        {
          id: "B6",
          when: "`field` is `title`, `kind` or `body`",
          source: "#formatDocumentDiffCommentsMessage",
        },
        {
          id: "B7",
          when: "general feedback accompanies the anchored comments or is the entire message",
          source: "#formatDocumentDiffCommentsMessage",
        },
      ],
      variants: [
        {
          label: "Proposal diff under Result review",
          when: "`resultAttemptRef` is set",
          covers: ["B1", "B5", "B6"],
          text: formatDocumentDiffCommentsMessage({
            target: { kind: "proposal_diff", proposalRef: DOCUMENT_PROPOSAL_REF },
            resultAttemptRef: ATTEMPT_REF,
            comments: [
              {
                field: "body",
                side: "after",
                line: 214,
                quote: "Branches with no rendered block",
                body: "Name the caller that makes each one unreachable, not just the verdict.",
              },
              {
                field: "title",
                side: "after",
                quote: "Agent messages",
                body: "Title is fine, leave it.",
              },
            ],
          }),
        },
        {
          label: "Bare proposal diff",
          when: "the proposal is reviewed on its own",
          covers: ["B2"],
          text: formatDocumentDiffCommentsMessage({
            target: { kind: "proposal_diff", proposalRef: DOCUMENT_PROPOSAL_REF },
            comments: [
              {
                field: "kind",
                side: "after",
                quote: "prompts",
                body: "Right kind for this one.",
              },
            ],
          }),
        },
        {
          label: "Revision diff",
          when: "two revisions of a live document",
          covers: ["B3"],
          text: formatDocumentDiffCommentsMessage({
            target: {
              kind: "revision_diff",
              fromRef: DOCUMENT_REVISION_REF,
              toRef: NEXT_DOCUMENT_REVISION_REF,
            },
            comments: [
              {
                field: "body",
                side: "after",
                line: 7,
                quote: "One block per branch.",
                body: "Say why.",
              },
            ],
          }),
        },
        {
          label: "General feedback only",
          when: "no anchored comments",
          covers: ["B2", "B7"],
          text: formatDocumentDiffCommentsMessage({
            target: { kind: "proposal_diff", proposalRef: DOCUMENT_PROPOSAL_REF },
            comments: [],
            feedback: "Keep the document readable as a standalone guide.",
          }),
        },
        {
          label: "Anchored comments and general feedback",
          when: "both region comments and a general note",
          covers: ["B3", "B7"],
          text: formatDocumentDiffCommentsMessage({
            target: {
              kind: "revision_diff",
              fromRef: DOCUMENT_REVISION_REF,
              toRef: NEXT_DOCUMENT_REVISION_REF,
            },
            comments: [
              { field: "body", side: "after", quote: "One block per branch.", body: "Say why." },
            ],
            feedback: "Keep the structure consistent throughout.",
          }),
        },
        {
          label: "Revision diff from nothing",
          when: "`fromRef` is null, so the left side is an empty document",
          covers: ["B4"],
          text: formatDocumentDiffCommentsMessage({
            target: { kind: "revision_diff", fromRef: null, toRef: FIRST_DOCUMENT_REVISION_REF },
            comments: [
              {
                field: "body",
                side: "after",
                line: 1,
                quote: "Agent messages",
                body: "Good start.",
              },
            ],
          }),
        },
      ],
    },
    {
      symbol: "formatResultChangesRequestedMessage",
      module: "delivery.ts",
      onBarrel: true,
      what: "A member's change request on one exact Result attempt, with their required note.",
      senders: ["server/integrations/slack/review-capability.ts"],
      recipient: "the coordinator",
      trigger: "a linked Slack member requests changes from the Result review panel",
      branches: [
        {
          id: "B1",
          when: "the trimmed note follows the change-request sentence as its own block",
          source: "#formatResultChangesRequestedMessage",
        },
      ],
      notes: [
        "The capability handler requires a nonblank note. The message carries unc refs and the member's note; it carries no Slack token or provider credential.",
      ],
      variants: [
        {
          label: "Change request",
          when: "the member requests changes with a note",
          covers: ["B1"],
          text: formatResultChangesRequestedMessage({
            resultAttemptRef: ATTEMPT_REF,
            feedback:
              "The catalogue is current, but the review path still needs a recovery example.",
          }),
        },
      ],
    },
    {
      symbol: "USER_QUESTION_SUPERSEDED_BY_SUBMIT_PLAN",
      module: "sentinels.ts",
      onBarrel: true,
      what: "Closes an open `ask_user` question that the coordinator overtook by submitting its plan. Written as the todo's resolution, so the question stops waiting for an answer nobody owes any more.",
      senders: ["server/engine/plan.ts"],
      recipient: "recorded on the todo; the user sees it in the task",
      trigger: "`submit_plan` runs while a user question is still open",
      branches: [],
      variants: [
        {
          label: "Sentinel",
          when: "always",
          covers: [],
          text: USER_QUESTION_SUPERSEDED_BY_SUBMIT_PLAN,
        },
      ],
    },
    {
      symbol: "USER_QUESTION_SUPERSEDED_BY_PLAN_APPROVAL",
      module: "sentinels.ts",
      onBarrel: true,
      what: "The same closure, when plan approval is what overtook the question.",
      senders: ["server/engine/plan.ts", "server/trpc/routers/task-orchestration.ts"],
      recipient: "recorded on the todo",
      trigger: "a plan is approved while a user question is still open",
      branches: [],
      variants: [
        {
          label: "Sentinel",
          when: "always",
          covers: [],
          text: USER_QUESTION_SUPERSEDED_BY_PLAN_APPROVAL,
        },
      ],
    },
    {
      symbol: "USER_QUESTION_SUPERSEDED_BY_PLAN_REJECTION",
      module: "sentinels.ts",
      onBarrel: true,
      what: "The same closure, when rejection is what overtook the question.",
      senders: ["server/engine/plan.ts"],
      recipient: "recorded on the todo",
      trigger: "a plan is rejected while a user question is still open",
      branches: [],
      variants: [
        {
          label: "Sentinel",
          when: "always",
          covers: [],
          text: USER_QUESTION_SUPERSEDED_BY_PLAN_REJECTION,
        },
      ],
    },
    {
      symbol: "CREATE_TODO_NO_APPROVED_PLAN_WARNING",
      module: "sentinels.ts",
      onBarrel: true,
      what: "Returned from `todos create` when the agent starts tracking execution work before its plan is approved. A warning, not a refusal: the todo is created.",
      senders: ["server/engine/todos.ts"],
      recipient: "the calling agent, in the tool response",
      trigger: "`todos create` with no approved plan on the task",
      branches: [],
      variants: [
        {
          label: "Warning",
          when: "always",
          covers: [],
          text: CREATE_TODO_NO_APPROVED_PLAN_WARNING,
        },
      ],
    },
  ],
};
