import { RUNTIME_TOOL_ENTRIES } from "./runtime-tools";
import {
  INTERNAL_SERVER_ERROR_MESSAGE,
  formatArtifactUploadFailure,
  formatAssignmentCompactionCapError,
  formatColleagueJoinedNotice,
  formatForkFailureNotice,
  formatForkSourceAssignmentError,
  formatForkTargetErrors,
  FORK_FAILURE_REASONS,
  formatUserMentionNotice,
  formatTodoCancelledLine,
  formatWorkerErroredLine,
  formatWorkerExitedLine,
  formatWorkerSpawnFailedLine,
  formatTaskPauseForkCancellationNotice,
} from "@/server/engine/messages";
import { USER_WIRE, WORKER_WIRE } from "../fixtures";
import type { Group } from "../types";

export const WORKERS_GROUP: Group = {
  slug: "worker-lifecycle",
  title: "Worker lifecycle",
  blurb: "Worker lifecycle, assignment and runtime-tool failures, with recovery steps.",
  entries: [
    {
      symbol: "formatForkFailureNotice",
      module: "worker-state.ts",
      onBarrel: true,
      what: "A deferred fork request failed; names the forks that did not start and whether the source's own assignment was withheld.",
      senders: ["server/engine/plan.ts", "server/engine/dream-wake.ts"],
      recipient: "the agent that requested the fork",
      trigger: "a deferred fork batch fails before its forks start",
      branches: [
        {
          id: "B1",
          when: "no fork wire names are known: the bare error reason",
          source: "#formatForkFailureNotice",
        },
        {
          id: "B2",
          when: "the batch carried a source assignment, which was not delivered",
          source: "#formatForkFailureNotice",
        },
        {
          id: "B3",
          when: "a rested fork source's dream wake fails: the whole batch is named with a fixed reason",
          source: "#formatForkFailureNotice",
        },
      ],
      notes: [
        "Error reasons come from `FORK_FAILURE_REASONS`, `formatForkSourceAssignmentError` and `formatForkTargetErrors`.",
      ],
      variants: [
        {
          label: "Named forks, source assignment withheld",
          when: "fork targets failed and the batch carried a source assignment",
          covers: ["B2"],
          text: formatForkFailureNotice({
            failedWireNames: ["fe", "be"],
            error: formatForkTargetErrors([
              { wireName: "fe", error: FORK_FAILURE_REASONS.contextSetupFailed },
              { wireName: "be", error: "runtime offline" },
            ]),
            sourceAssignmentUndelivered: true,
          }),
        },
        {
          label: "Dream capture interrupted",
          when: "the rested source's capture was interrupted before settlement",
          covers: ["B3"],
          text: formatForkFailureNotice({
            failedWireNames: ["fe", "be"],
            error: FORK_FAILURE_REASONS.captureInterrupted,
            sourceAssignmentUndelivered: false,
          }),
        },
        {
          label: "Dream wake spawn failed",
          when: "the rested source's wake spawn failed without a retry",
          covers: ["B3"],
          text: formatForkFailureNotice({
            failedWireNames: ["fe", "be"],
            error: FORK_FAILURE_REASONS.dreamSpawnFailed,
            sourceAssignmentUndelivered: false,
          }),
        },
        {
          label: "Source superseded",
          when: "the source's request was replaced before any fork was named",
          covers: ["B1"],
          text: formatForkFailureNotice({
            failedWireNames: [],
            error: FORK_FAILURE_REASONS.sourceSuperseded,
            sourceAssignmentUndelivered: false,
          }),
        },
        {
          label: "Source assignment failed",
          when: "the source's own assignment could not be delivered",
          covers: ["B1"],
          text: formatForkFailureNotice({
            failedWireNames: [],
            error: formatForkSourceAssignmentError("runtime offline"),
            sourceAssignmentUndelivered: false,
          }),
        },
      ],
    },
    {
      symbol: "formatTaskPauseForkCancellationNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "The task's coordinator learns which fork roots were cancelled during Pause.",
      senders: ["server/engine/task-pause-fork-notices.ts"],
      recipient: "the resumed task's own coordinator",
      trigger:
        "Resume admits retained fork-cancellation receipts and enqueues their deduplicated notice",
      notes: [
        "The transaction deduplicates by root attempt and sorts roots before formatting; retries reuse the notice identity.",
      ],
      branches: [],
      variants: [
        {
          label: "One cancelled fork",
          when: "one root was cancelled",
          covers: [],
          text: formatTaskPauseForkCancellationNotice([
            { wireName: "dev_2", reason: "cancelled: task paused" },
          ]),
        },
        {
          label: "Several cancelled forks",
          when: "multiple roots were cancelled",
          covers: [],
          text: formatTaskPauseForkCancellationNotice([
            { wireName: "dev_2", reason: "cancelled: task paused" },
            { wireName: "reviewer_3", reason: "cancelled: task paused" },
          ]),
        },
      ],
    },
    {
      symbol: "formatArtifactUploadFailure",
      module: "slack.ts",
      onBarrel: true,
      what: "An unexpected artifact upload failure with the exact upload intent needed for repair. Diagnostic exception text stays in server logs and the error cause.",
      senders: ["server/engine/mcp-tool-error.ts"],
      recipient: "the agent calling post_message with an artifact and no text",
      trigger: "an artifact-only upload throws an unexpected exception",
      notes: [
        "Retry the artifact alone with the returned upload_intent_id. Slack may have shared the file before the database settlement failed; reusing the intent discovers that share and avoids a duplicate upload.",
      ],
      branches: [],
      variants: [
        {
          label: "Upload failure with recovery identity",
          when: "the upload intent is a valid ULID",
          covers: [],
          text: formatArtifactUploadFailure("01ARZ3NDEKTSV4RRFFQ69G5FAV"),
        },
      ],
    },
    {
      symbol: "INTERNAL_SERVER_ERROR_MESSAGE",
      module: "sentinels.ts",
      onBarrel: true,
      what: "Public copy for an unexpected control-plane failure.",
      senders: ["server/public-error.ts", "server/mcp/register-tools.ts", "server/tracing.ts"],
      recipient:
        "the agent receiving a failed MCP call or a partial result from `workers fork` or `workers add`",
      trigger:
        "an unexpected exception or an explicit server failure reaches a public error boundary",
      notes: [
        "Known failure recovery metadata retains the validated upload intent ID. Arbitrary exception messages remain hidden.",
        "Partial results retain each worker's identity and spawned/failed status. Only the failed item's error text uses this copy.",
        "The same policy covers newly written user-visible failure events and status fields. User content and agent transcripts are unchanged.",
      ],
      branches: [],
      variants: [
        {
          label: "Unexpected failure",
          when: "the failure has no deliberately public refusal message",
          covers: [],
          text: INTERNAL_SERVER_ERROR_MESSAGE,
        },
      ],
    },
    ...RUNTIME_TOOL_ENTRIES,
    {
      symbol: "formatAssignmentCompactionCapError",
      module: "worker-state.ts",
      onBarrel: true,
      what: "An assignment is refused because the worker has reached the configured compaction cap for its model.",
      senders: ["server/engine/todo-create.ts"],
      recipient: "the coordinator running `workers assign`",
      trigger:
        "`workers assign` targets a worker whose completed compactions meet or exceed its model cap",
      branches: [],
      variants: [
        {
          label: "Assignment cap reached",
          when: "always",
          covers: [],
          text: formatAssignmentCompactionCapError(WORKER_WIRE, 3, 3),
        },
      ],
    },
    {
      symbol: "formatColleagueJoinedNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "The user added a colleague from the sidebar Agents `+`, or mentioned a new one in task chat with no text.",
      senders: [
        "server/trpc/routers/task-orchestration.ts",
        "server/engine/chat-mentions.ts",
        "server/engine/task-colleagues.ts",
      ],
      recipient: "the coordinator, or the goalie",
      trigger:
        "`task.addColleague` or a mention-only chat message joins a new role while the task is in `plan` or `execute`. A validator joined to a regular task sends nothing.",
      branches: [
        {
          id: "B1",
          when: "a validator joined a goal reads as a goal reviewer",
          source: "#formatColleagueJoinedNotice",
        },
      ],
      variants: [
        {
          label: "Worker joined",
          when: "a worker role joined",
          covers: [],
          text: formatColleagueJoinedNotice({
            userWire: USER_WIRE,
            agentWire: "docs",
            roleSlug: "docs",
            roleDescription: "Writes the docs",
            goalValidator: false,
          }),
        },
        {
          label: "Validator joined a goal",
          when: "a validator role joined a goal",
          covers: ["B1"],
          text: formatColleagueJoinedNotice({
            userWire: USER_WIRE,
            agentWire: "reviewer",
            roleSlug: "reviewer",
            roleDescription: "Reviews plans and Results",
            goalValidator: true,
          }),
        },
      ],
    },
    {
      symbol: "formatUserMentionNotice",
      module: "notices.ts",
      onBarrel: true,
      what: "The user sent colleagues a message with text in task chat without mentioning the coordinator.",
      senders: ["server/engine/chat-mentions.ts"],
      recipient: "the coordinator, or the goalie",
      trigger:
        "a task-chat message with text mentions a colleague and not the coordinator, and the task is in `plan` or `execute` once the steps ran",
      branches: [],
      notes: [
        "A mention with no text sends `formatColleagueJoinedNotice` for each new colleague instead. A validator joined to a regular task is left out of the joined lines. Warnings come from validation refusals, a missing plan or Result, and goal tasks.",
      ],
      variants: [
        {
          label: "Assignment, review, and a skipped step",
          when: "a message with text for a worker and a validator",
          covers: [],
          text: formatUserMentionNotice({
            userWire: USER_WIRE,
            text: "[@docs](agent://docs) [@reviewer](agent://reviewer) check the error paths",
            joined: [],
            assignments: [{ wire: "docs", seq: 7 }],
            validations: [{ wire: "reviewer_2", kind: "result" }],
            warnings: ["@security: there is no submitted Result to review"],
          }),
        },
      ],
    },
    {
      symbol: "formatWorkerExitedLine",
      module: "worker-state.ts",
      onBarrel: true,
      what: "A worker process exited. Reports the raw exit code and signal without a remedy, because an exit is not by itself a failure.",
      senders: ["server/runtime/signals/agent-state.ts"],
      recipient: "the coordinator",
      trigger: "a worker's process exits",
      branches: [
        { id: "B1", when: "a missing signal reads `none`", source: "#formatWorkerExitedLine" },
        {
          id: "B2",
          when: "a null exit code renders as the string `null`",
          source: "#formatWorkerExitedLine",
        },
      ],
      variants: [
        {
          label: "Clean exit",
          when: "an exit code, no signal",
          covers: ["B1"],
          text: formatWorkerExitedLine(WORKER_WIRE, 0, null),
        },
        {
          label: "Killed by a signal",
          when: "no exit code, a signal",
          covers: ["B2"],
          text: formatWorkerExitedLine(WORKER_WIRE, null, "SIGKILL"),
        },
      ],
    },
    {
      symbol: "formatWorkerErroredLine",
      module: "worker-state.ts",
      onBarrel: true,
      what: "A worker moved to `errored`. Carries the remedy: get the environment fixed, or retire the worker so its open assignment is voided and the task can finish.",
      senders: ["server/runtime/signals/agent-state.ts", "server/engine/restart-loop-fence.ts"],
      recipient: "the coordinator",
      trigger: "a worker's state becomes `errored`",
      branches: [],
      notes: ["`errorSuffix` is built by the caller; this function does not assemble it."],
      variants: [
        {
          label: "Errored",
          when: "always",
          covers: [],
          text: formatWorkerErroredLine(
            WORKER_WIRE,
            ": authentication failed for the model provider",
          ),
        },
      ],
    },
    {
      symbol: "formatWorkerSpawnFailedLine",
      module: "worker-state.ts",
      onBarrel: true,
      what: "A worker never started. Spawning a replacement with `workers add` does not retry the failed worker and leaves its assignment stranded.",
      senders: ["server/runtime/signals/agent-state.ts"],
      recipient: "the coordinator",
      trigger: "a worker fails to spawn",
      branches: [],
      variants: [
        {
          label: "Spawn failed",
          when: "always",
          covers: [],
          text: formatWorkerSpawnFailedLine(
            WORKER_WIRE,
            "worktree creation failed: no space left on device",
          ),
        },
      ],
    },
    {
      symbol: "formatTodoCancelledLine",
      module: "worker-state.ts",
      onBarrel: true,
      what: "A todo was cancelled because the agent that owned it retired. Says outright that no outcome is coming, since the counterpart would otherwise keep waiting for one.",
      senders: ["server/engine/agent-retire.ts"],
      recipient: "the todo's counterpart, normally the assigning coordinator",
      trigger: "an agent retires holding an open todo",
      branches: [],
      notes: ["`kind` and `reason` are caller-supplied."],
      variants: [
        {
          label: "Todo cancelled",
          when: "always",
          covers: [],
          text: formatTodoCancelledLine({
            kind: "assignment",
            seq: 14,
            agentWire: WORKER_WIRE,
            reason: "the worker was stopped before it reported an outcome",
          }),
        },
      ],
    },
  ],
};
