import { withTaskExecutionPolicy } from "@/lib/task-policy";
/**
 * Clone-source fixtures for the frozen `buildTaskCloneSpec` contract.
 *
 * `TaskCloneSource` carries every column the field matrix marks `copy` for
 * interactive duplication, so `BASE` below sets a distinctive value for each of them:
 * the materialization tests assert that those exact values come back out. A
 * column newly marked `copy` breaks this file until it gets a value here, which
 * is the compile-side half of "the matrix and the materializer cannot drift".
 *
 * Not a suite (no `.test.ts` suffix) — vitest's `include` is
 * `tests/**\/*.test.ts`, so a plain module under `tests/` is importable
 * without being collected.
 */
import type { TaskCloneInteractiveRequest, TaskCloneSource } from "@/lib/task-state/clone-policy";

/** Who created the source tasks below. */
export const SOURCE_CREATOR_ID = "user_source_creator";
/** A DIFFERENT user invoking an interactive duplicate — cross-user attribution. */
export const ACTING_USER_ID = "user_acting_duplicator";

const BASE: TaskCloneSource = {
  id: "task_source_1",
  slug: "ship-the-thing",
  projectId: "proj_1",
  kind: "regular",
  origin: "ui",
  source: "user",
  integrationProvenance: null,
  loopRevisionId: null,
  executionPolicy: withTaskExecutionPolicy({}).executionPolicy,
  deliveryCode: "required",
  resultRequirement: "required",
  workflowId: "wf_standard",
  integrationOriginChannelKey: null,
  title: "Ship the thing",
  content: "Ship the thing. See upload://aaaaaaaa-1111-2222-3333-444444444444",
  brief: "",
  requirePlanApproval: true,
  runDevServer: false,
  validationEffort: "medium",
  goalChildValidationEffort: { role_worker: "light" },
  remoteId: "repo-1",
  goalTaskId: null,
  baseBranch: "release/1.x",
  coordinatorAgentOverride: { type: "claude", model: "sonnet" },
  workerAgentOverrides: { worker: { type: "claude", model: "opus" } },
  createdBy: SOURCE_CREATOR_ID,
};

export function cloneSource(overrides: Partial<TaskCloneSource> = {}): TaskCloneSource {
  return { ...BASE, ...overrides };
}

/** A plain, fully set-up `regular` UI task — the happy path for interactive duplication. */
export const regularUiSource: TaskCloneSource = cloneSource();

/** A brief-only quick task: brief + workflow, blank content (fill_task_details re-runs). */
export const quickBriefSource: TaskCloneSource = cloneSource({
  id: "task_source_quick",
  brief: "Just do the thing, see upload://bbbbbbbb-1111-2222-3333-444444444444",
  content: "",
});

/** Neither brief nor content — never set up. */
export const notSetUpSource: TaskCloneSource = cloneSource({
  id: "task_source_blank",
  brief: "",
  content: "",
});

export const goalSource: TaskCloneSource = cloneSource({
  id: "task_source_goal",
  kind: "goal",
  workflowId: "wf_goal",
});

export const managerSource: TaskCloneSource = cloneSource({
  id: "task_source_manager",
  kind: "manager",
});

export const collabSource: TaskCloneSource = cloneSource({
  id: "task_source_collab",
  kind: "collab",
  workflowId: "wf_collab",
});

/**
 * A Slack/channel-bound task exactly as `integrations/slack/create.ts` writes
 * it: `kind='regular'` derived from the bound workflow, `origin='channel'`,
 * Channel attachments belong to the task and do not copy into a clone.
 */
export const channelBoundRegularSource: TaskCloneSource = cloneSource({
  id: "task_source_channel",
  kind: "regular",
  origin: "channel",
  integrationOriginChannelKey: "slack:installation-1:C1:1.0",
  workflowId: "wf_standard",
});

/** A collab task with a frozen Slack origin channel. */
export const boundCollabSource: TaskCloneSource = cloneSource({
  id: "task_source_collab_bound",
  kind: "collab",
  origin: "channel",
  integrationOriginChannelKey: "slack:installation-2:C2:2.0",
  workflowId: "wf_collab",
});

/**
 * A conversational collab task created in the UI: no external binding, so the
 * binding gate lets it through.
 */
export const uiConversationalSource: TaskCloneSource = cloneSource({
  id: "task_source_ui_conversation",
  kind: "collab",
  origin: "ui",
  workflowId: "wf_collab",
});

export function interactiveRequest(
  source: TaskCloneSource = regularUiSource,
  actor: TaskCloneInteractiveRequest["actor"] = { userId: ACTING_USER_ID },
): TaskCloneInteractiveRequest {
  return { purpose: "interactive_duplicate", source, actor };
}
