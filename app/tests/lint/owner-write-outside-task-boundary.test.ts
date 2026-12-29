import {
  TASK_ENTITY_JOURNAL_SOURCES,
  taskEntityDependencySourceEnum,
  type TaskEntityDependencySource,
} from "@/server/task-state/entity-dependencies";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  classifyTaskStateSource,
  COMPOSITE_TASK_STATE_STORAGE_FIELDS,
} from "../contracts/task-state-zero-writer.matcher";

const TASK_ENTITY_DECLARED_SOURCES = [
  "pending_agent_inputs",
  "integration_inbox_deliveries",
  "task_channels",
  "task_participants",
  "slack_result_card_projections.provider_warnings",
  "project_webhook_destinations.name",
] as const satisfies readonly TaskEntityDependencySource[];

const nonOwnerTableSources = new Set<string>([
  "reducer",
  ...TASK_ENTITY_DECLARED_SOURCES,
  ...TASK_ENTITY_JOURNAL_SOURCES,
]);

const APP_ROOT = path.resolve(__dirname, "../../");
const OXLINT = path.join(APP_ROOT, "node_modules/.bin/oxlint");
const PLUGIN = path.join(APP_ROOT, "lint/unc-plugin.mjs");
const MARKER = "// REPORTS";
const UNCLASSIFIABLE = "// UNCLASSIFIABLE:";

const OWNER_WRITE_ALLOWLIST_CEILING = new Set([
  "src/server/db/dev-seed.ts",
  "src/server/db/wave1-deletion.ts",
  "src/server/engine/agent-launch.ts",
  "src/server/engine/artifacts.ts",
  "src/server/engine/wireframe-attachments.ts",
  "src/server/engine/conversation-containers.ts",
  "src/server/engine/delivery.ts",
  "src/server/engine/document-attachment-producers.ts",
  "src/server/engine/document-attachments.ts",
  "src/server/engine/document-proposals.ts",
  "src/server/engine/documents.ts",
  "src/server/engine/dormancy-wake.ts",
  "src/server/engine/goal-tools.ts",
  "src/server/engine/hard-deletion.ts",
  "src/server/engine/lifecycle.ts",
  "src/server/engine/goal-terminal-cascade.ts",
  "src/server/engine/plan.ts",
  "src/server/engine/result-validation-lifecycle.ts",
  "src/server/engine/results/cancellation.ts",
  "src/server/engine/results/document-application.ts",
  "src/server/engine/results/invalidation.ts",
  "src/server/engine/results/provider-document-application.ts",
  "src/server/engine/results/provider-merge-binding-repair.ts",
  "src/server/engine/results/provider-merge-reconciliation.ts",
  "src/server/engine/results/provider-terminal.ts",
  "src/server/engine/results/publication.ts",
  "src/server/engine/results/review.ts",
  "src/server/engine/results/submission.ts",
  "src/server/engine/review.ts",
  "src/server/engine/runtime-pinning.ts",
  "src/server/engine/spawn-repair.ts",
  "src/server/engine/system-input-counter.ts",
  "src/server/engine/task-ref-attachments.ts",
  "src/server/engine/validation.ts",
  "src/server/engine/validator-session-lifecycle.ts",
  "src/server/integrations/entity-names.ts",
  "src/server/integrations/provider-e2e-fixtures.ts",
  "src/server/integrations/provider-entities.ts",
  "src/server/integrations/slack/canvas-round-trip-service.ts",
  "src/server/integrations/slack/create.ts",
  "src/server/integrations/slack/dm-press-ack.ts",
  "src/server/integrations/slack/inbound-payload.ts",
  "src/server/integrations/slack/message-revisions.ts",
  "src/server/integrations/slack/question-todos.ts",
  "src/server/integrations/slack/refs.ts",
  "src/server/integrations/slack/router.ts",
  "src/server/lifecycle/projector.ts",
  "src/server/runtime/signals.ts",
  "src/server/runtime/signals/lifecycle.ts",
  "src/server/task-state/card-cursor.ts",
  "src/server/task-state/create.ts",
  "src/server/task-state/effects/arm.ts",
  "src/server/task-state/effects/lease.ts",
  "src/server/task-state/effects/runtime-spawn-settlement.ts",
  "src/server/task-state/effects/runtime-spawn.ts",
  "src/server/task-state/effects/runtime-stop.ts",
  "src/server/task-state/fixture-preset.ts",
  "src/server/task-state/owner-mutations.ts",
  "src/server/task-state/plan-approval-owners.ts",
  "src/server/task-state/plan-cycle.ts",
  "src/server/task-state/runtime-capacity.ts",
  "src/server/task-state/seams/first-start.ts",
  "src/server/task-state/setup-owner-mutation.ts",
  "src/server/task-state/terminal-writers.ts",
  "src/server/trpc/routers/e2e.ts",
  "src/server/trpc/routers/project.ts",
]);
const POSTHOC_PUBLICATION_ALLOWLIST_CEILING = new Map([
  ["src/server/engine/agent-execution-repo.ts", 1],
  ["src/server/engine/agent-retire.ts", 1],
  ["src/server/engine/archive-failure.ts", 1],
  ["src/server/engine/artifacts.ts", 1],
  ["src/server/engine/browser-agent-actions.ts", 1],
  ["src/server/engine/conversation-inbound.ts", 2],
  ["src/server/engine/conversation-terminal.ts", 1],
  ["src/server/engine/delivery.ts", 2],
  ["src/server/engine/dormancy-wake.ts", 2],
  ["src/server/engine/dormancy.ts", 1],
  ["src/server/engine/events.ts", 1],
  ["src/server/engine/followup-repair.ts", 1],
  ["src/server/engine/goal-tools.ts", 3],
  ["src/server/engine/lifecycle.ts", 1],
  ["src/server/engine/long-idle-workers.ts", 1],
  ["src/server/engine/goal-terminal-cascade.ts", 2],
  ["src/server/engine/plan-validation.ts", 2],
  ["src/server/engine/plan.ts", 5],
  ["src/server/engine/quiescence-nudges.ts", 4],
  ["src/server/engine/result-validation-lifecycle.ts", 2],
  ["src/server/engine/results/invalidation.ts", 1],
  ["src/server/engine/results/provider-terminal.ts", 1],
  ["src/server/engine/results/publication.ts", 3],
  ["src/server/engine/results/review.ts", 2],
  ["src/server/engine/review.ts", 4],
  ["src/server/engine/spawn-repair.ts", 2],
  ["src/server/engine/system-input-counter.ts", 1],
  ["src/server/engine/terminal-teardown-backfill.ts", 1],
  ["src/server/engine/todos.ts", 4],
  ["src/server/engine/validation.ts", 3],
  ["src/server/engine/validator-session-lifecycle.ts", 1],
  ["src/server/integrations/slack/question-todos.ts", 1],
  ["src/server/integrations/slack/router.ts", 1],
  ["src/server/runtime/signals.ts", 5],
  ["src/server/runtime/signals/lifecycle.ts", 1],
  ["src/server/task-state/effects/slack-question-answer.ts", 1],
  ["src/server/task-state/runtime-capacity.ts", 1],
  ["src/server/task-state/seams/first-start.ts", 2],
  ["src/server/task-state/seams/runtime-reconciliation.ts", 1],
  ["src/server/task-state/terminal-writers.ts", 2],
  ["src/server/trpc/routers/e2e.ts", 1],
]);
const ownerTableSchemaExports = [
  ...new Set(
    taskEntityDependencySourceEnum
      .filter((source) => !nonOwnerTableSources.has(source))
      .map((source) => source.split(".")[0] ?? source),
  ),
  "task_states",
].map((table) => table.replace(/_([a-z])/g, (_match, letter: string) => letter.toUpperCase()));

const PREAMBLE = `
import {
  agents,
  projects,
  taskEffects,
  taskStates,
  tasks,
  todos,
  users,
} from "@/server/db/schema";
import * as schema from "@/server/db/schema";
import { alias, sql } from "drizzle-orm";
declare const db: {
  insert: (table: unknown) => { values: (row: unknown) => Promise<void> };
  update: (table: unknown) => { set: (row: unknown) => Promise<void> };
  delete: (table: unknown) => Promise<void>;
  execute: (statement: unknown) => Promise<void>;
};
declare const boundary: {
  mutateInTransaction: (...args: unknown[]) => Promise<void>;
  mutateBatchInTransaction: (...args: unknown[]) => Promise<void>;
};
declare const taskId: string;
declare const value: unknown;
`;

const DISPATCH_METADATA_FIXTURE = "src/server/db/provider-dispatch-lease.ts";
const DISPATCH_METADATA_FIELDS =
  "{ providerDispatchStartedAt: at, providerDispatchLeaseUntil: until }";
const dispatchMetadataRejectedPayloads = [
  '{ state: "succeeded" }',
  '{ providerDispatchStartedAt: at, providerDispatchLeaseUntil: until, state: "succeeded" }',
  "{ providerDispatchStartedAt: at }",
  "{ providerDispatchLeaseUntil: until }",
  "{ ...metadataPatch }",
  "metadataPatch",
  "opaquePatch()",
  "{ [key]: at, providerDispatchLeaseUntil: until }",
];

const FIXTURES: Record<string, string> = {
  [DISPATCH_METADATA_FIXTURE]: `${PREAMBLE}
import {
  taskEffects as effectRows,
  resultMemberMergeCommands as mergeRows,
} from "@/server/db/schema";
import { taskEffects as unrecognizedRows } from "./not-the-canonical-schema";
declare const at: Date;
declare const until: Date;
declare const key: string;
declare const metadataPatch: object;
declare const unknownTable: object;
declare function opaquePatch(): object;
export async function run() {
  await db.update(effectRows).set(${DISPATCH_METADATA_FIELDS}); // METADATA_ALLOWED
  await db.update(mergeRows).set(${DISPATCH_METADATA_FIELDS}); // METADATA_ALLOWED
  await db.update(schema.taskEffects).set(${DISPATCH_METADATA_FIELDS}); // METADATA_ALLOWED
  await db.update(schema.resultMemberMergeCommands).set(${DISPATCH_METADATA_FIELDS}); // METADATA_ALLOWED
  await db.update(effectRows).set({ ["providerDispatchStartedAt"]: at, providerDispatchLeaseUntil: until }); // METADATA_ALLOWED
  await db.update(mergeRows).set({ ["providerDispatchStartedAt"]: at, providerDispatchLeaseUntil: until }); // METADATA_ALLOWED
${["effectRows", "mergeRows"]
  .flatMap((table) =>
    dispatchMetadataRejectedPayloads.map(
      (payload) => `  await db.update(${table}).set(${payload}); ${MARKER}`,
    ),
  )
  .join("\n")}
  await db.update(agents).set(${DISPATCH_METADATA_FIELDS}); ${MARKER}
  await db.update(unknownTable).set(${DISPATCH_METADATA_FIELDS}); ${MARKER}
  await db.update(unrecognizedRows).set(${DISPATCH_METADATA_FIELDS}); ${MARKER}
  await db.insert(effectRows).values(${DISPATCH_METADATA_FIELDS}); ${MARKER}
  await db.insert(mergeRows).values(${DISPATCH_METADATA_FIELDS}); ${MARKER}
  await db.delete(effectRows); ${MARKER}
  await db.delete(mergeRows); ${MARKER}
}
`,
  "positive-provider-dispatch-metadata-outside-canonical.ts": `${PREAMBLE}
import { resultMemberMergeCommands } from "@/server/db/schema";
declare const at: Date;
declare const until: Date;
export async function run() {
  await db.update(taskEffects).set(${DISPATCH_METADATA_FIELDS}); ${MARKER}
  await db.update(resultMemberMergeCommands).set(${DISPATCH_METADATA_FIELDS}); ${MARKER}
}
`,
  "src/server/db/provider-dispatch-lease-copy.ts": `${PREAMBLE}
import { resultMemberMergeCommands } from "@/server/db/schema";
declare const at: Date;
declare const until: Date;
export async function run() {
  await db.update(taskEffects).set(${DISPATCH_METADATA_FIELDS}); ${MARKER}
  await db.update(resultMemberMergeCommands).set(${DISPATCH_METADATA_FIELDS}); ${MARKER}
}
`,

  "positive-all-owner-tables.ts": `
import { ${ownerTableSchemaExports.join(", ")} } from "@/server/db/schema";
declare const db: { update: (table: unknown) => { set: (row: unknown) => Promise<void> } };
export async function run() {
${ownerTableSchemaExports
  .map(
    (table) =>
      `  await db.update(${table}).set(${table === "projects" ? "{ autoResumeOnQuota: false }" : "{}"}); ${MARKER}`,
  )
  .join("\n")}
}
`,
  "positive-posthoc-publication.ts": `
declare function publishCommittedTaskMutationWithoutPreImage(): Promise<void>;
export async function run() {
  await publishCommittedTaskMutationWithoutPreImage(); ${MARKER}
}
`,
  "src/server/runtime/signals.ts": `
declare function publishCommittedTaskMutationWithoutPreImage(): Promise<void>;
export async function run() {
  await publishCommittedTaskMutationWithoutPreImage();
  await publishCommittedTaskMutationWithoutPreImage();
  await publishCommittedTaskMutationWithoutPreImage();
  await publishCommittedTaskMutationWithoutPreImage();
  await publishCommittedTaskMutationWithoutPreImage();
  await publishCommittedTaskMutationWithoutPreImage(); ${MARKER}
}
`,
  "positive-posthoc-direct-import.ts": `
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
export async function run() {
  await publishCommittedTaskMutationWithoutPreImage(); ${MARKER}
}
`,
  "positive-posthoc-aliased-import.ts": `
import { publishCommittedTaskMutationWithoutPreImage as publishMutation } from "@/server/engine/user-signals";
export async function run() {
  await publishMutation(); ${MARKER}
  await publishMutation?.(); ${MARKER}
  await publishMutation.call(null); ${MARKER}
  await publishMutation.apply(null, []); ${MARKER}
  await (publishMutation as typeof publishMutation)(); ${MARKER}
}
`,
  "negative-posthoc-shadowed-alias.ts": `
import { publishCommittedTaskMutationWithoutPreImage as publishMutation } from "@/server/engine/user-signals";
export type Publisher = typeof publishMutation;
export async function viaParameter(publishMutation: () => Promise<void>) {
  await publishMutation();
}
export async function viaLocal() {
  const publishMutation = async () => undefined;
  await publishMutation();
}
export function unusedLocalAlias() {
  const alias = publishMutation;
}
export type { publishMutation as PublisherType };
export { type publishMutation as PublisherSpecifierType };
`,
  "positive-posthoc-reassigned-import.ts": `
import { publishCommittedTaskMutationWithoutPreImage as publishMutation } from "@/server/engine/user-signals";
declare const ports: { publishCommittedTaskMutationWithoutPreImage: () => Promise<void> };
declare const noop: () => Promise<void>;
export async function run() {
  const alias = publishMutation;
  await alias(); ${MARKER}
  let later = noop;
  later = publishMutation;
  await later(); ${MARKER}
  const { publishCommittedTaskMutationWithoutPreImage: destructured } = ports;
  await destructured(); ${MARKER}
}
`,
  "positive-posthoc-forwarding.ts": `
import { publishCommittedTaskMutationWithoutPreImage as publishMutation } from "@/server/engine/user-signals";
declare function register(fn: unknown): void;
register(publishMutation); ${MARKER}
export const deps = { publish: publishMutation }; ${MARKER}
export { publishMutation }; ${MARKER}
export const exportedAlias = publishMutation; ${MARKER}
let assigned: unknown;
register((assigned = publishMutation)); ${MARKER}
`,
  // Unexempted forwarding callbacks and qualified calls require a boundary.
  "src/server/trpc/routers/task-orchestration.ts": `
import { publishCommittedTaskMutationWithoutPreImage as publishMutation } from "@/server/engine/user-signals";
declare const ports: {
  delivery: { publishCommittedTaskMutationWithoutPreImage: (...args: unknown[]) => Promise<void> };
};
export const delivery = {
  publishCommittedTaskMutationWithoutPreImage: (...args: unknown[]) => publishMutation(...args), ${MARKER}
};
export async function forward(...args: unknown[]) {
  await ports.delivery.publishCommittedTaskMutationWithoutPreImage(...args); ${MARKER}
  await publishMutation(...args); ${MARKER}
}
`,
  // Reviewed ceiling 1: the direct call uses it up, so the exported alias, the consumed
  // alias assignment and the second exported alias each report.
  "src/server/engine/agent-execution-repo.ts": `
import { publishCommittedTaskMutationWithoutPreImage } from "@/server/engine/user-signals";
declare function register(fn: unknown): void;
export async function run() {
  await publishCommittedTaskMutationWithoutPreImage();
}
export const publishMutation = publishCommittedTaskMutationWithoutPreImage; ${MARKER}
let assigned: unknown;
register((assigned = publishCommittedTaskMutationWithoutPreImage)); ${MARKER}
export const secondAlias = publishCommittedTaskMutationWithoutPreImage; ${MARKER}
`,
  // Reviewed ceiling 1 with no publication site left: the stale ceiling reports.
  "src/server/engine/agent-retire.ts": `export const migrated = true; ${MARKER}
`,
  "positive-direct.ts": `${PREAMBLE}
export async function run() {
  await db.update(agents).set({ state: "working" }); ${MARKER}
  await db.insert(todos).values({ id: "todo" }); ${MARKER}
  await db.insert(tasks).values({ id: "task" }); ${MARKER}
  await db.insert(taskStates).values({ taskId: "task" }); ${MARKER}
  await db.delete(tasks); ${MARKER}
  await db.delete(taskStates); ${MARKER}
}
`,
  "positive-schema-aliases.ts": `${PREAMBLE}
const agentRows = agents;
const aliasedTodos = alias(todos, "aliased_todos");
export async function run() {
  await db.update(agentRows).set({ state: "idle" }); ${MARKER}
  await db.update(aliasedTodos).set({ status: "completed" }); ${MARKER}
  await db.update(schema.validations).set({ status: "completed" }); ${MARKER}
}
`,
  "positive-task-states.ts": `${PREAMBLE}
export async function run() {
  await db.update(taskStates).set({ ${MARKER}
    taskId,
    lifecycleVersion: 2,
    cycle: 1,
    phase: "execute",
    outcome: null,
    closureCause: null,
    planGate: "none",
    assessMode: "none",
    phaseChangedAt: new Date(),
    finishedAt: null,
    lastLifecycleEventId: "event",
    lastLifecycleSubjectKind: "task",
    projectionUpdatedAt: new Date(),
  });
}
`,
  "positive-raw-sql.ts": `${PREAMBLE}
export async function run() {
  await db.execute(sql\`UPDATE agents SET state = 'working' WHERE task_id = \${taskId}\`); ${MARKER}
  await db.execute(sql.raw("DELETE FROM todos WHERE task_id = 'task'")); ${MARKER}
  await db.execute(sql\`UPDATE \${taskStates} SET phase = 'execute'\`); ${MARKER}
  await db.execute("DELETE FROM tasks WHERE id = 'task'"); ${MARKER}
}
`,
  "positive-external-helper.ts": `${PREAMBLE}
async function writeAgent(tx: typeof db) {
  await tx.update(agents).set({ state: "working" }); ${MARKER}
}
export async function run() {
  await boundary.mutateInTransaction(db, taskId, async (ownerTx: typeof db) => {
    await writeAgent(ownerTx);
  });
}
`,
  "positive-effect-settlement.ts": `${PREAMBLE}
export async function run() {
  await db.update(taskEffects).set({ state: "succeeded", leaseToken: null }); ${MARKER}
}
`,
  "positive-unclassifiable.ts": `${PREAMBLE}
declare const tables: unknown[];
declare const tableName: string;
declare const table: unknown;
declare const patch: unknown;
declare const statement: string;
function assembledWrite(target: unknown) {
  return sql\`UPDATE \${target} SET value = 1\`;
}
function opaqueStatement() {
  return statement;
}
export async function run() {
  await db.execute(assembledWrite(table)); ${MARKER} ${UNCLASSIFIABLE}assembled-sql
  await db.execute(opaqueStatement()); ${MARKER} ${UNCLASSIFIABLE}assembled-sql
  await db.update(...tables); ${MARKER} ${UNCLASSIFIABLE}spread-table
  await db.update(schema[tableName]); ${MARKER} ${UNCLASSIFIABLE}computed-table
  await db.update(table).set({ value }); ${MARKER} ${UNCLASSIFIABLE}generic-mutation-map
  await db.update(agents).set(patch); ${MARKER} ${UNCLASSIFIABLE}generic-mutation-map
  await db.execute(sql.raw(statement)); ${MARKER} ${UNCLASSIFIABLE}assembled-sql
  await db.execute(sql\`UPDATE \${table} SET value = 1\`); ${MARKER} ${UNCLASSIFIABLE}assembled-sql
}
`,
  "negative-boundary.ts": `${PREAMBLE}
export async function run() {
  await boundary.mutateInTransaction(db, taskId, async (ownerTx: typeof db) => {
    await ownerTx.update(agents).set({ state: "working" });
    await ownerTx.insert(todos).values({ id: "todo" });
    await ownerTx.delete(tasks);
    await ownerTx.execute(sql\`UPDATE task_states SET phase = 'execute'\`);
  });
}
`,
  "positive-project-policy.ts": `${PREAMBLE}
declare const patch: object;
declare const key: string;
export async function run() {
  await db.update(projects).set({ autoResumeOnQuota: false }); ${MARKER}
  await db.update(projects).set({ ...patch }); ${MARKER}
  await db.update(projects).set({ [key]: false }); ${MARKER}
}
`,
  "negative-project-metadata.ts": `${PREAMBLE}
export async function run() {
  await db.update(projects).set({ description: "Project", memoryEmbeddingSearch: undefined });
}
`,
  "negative-project-policy-wrapper.ts": `${PREAMBLE}
import { mutateProjectQuotaPolicy as publishPolicy } from "@/server/engine/project-quota-policy";
declare const patch: object;
export async function run() {
  await publishPolicy(db, "project", false, async (tx: typeof db) => {
    await tx.update(projects).set({ ...patch, autoResumeOnQuota: false });
  });
}
`,
  "positive-project-policy-wrapper-other-owner.ts": `${PREAMBLE}
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";
export async function run() {
  await mutateProjectQuotaPolicy(db, "project", false, async (tx: typeof db) => {
    await tx.update(agents).set({ state: "working" }); ${MARKER}
  });
}
`,
  "positive-project-policy-local-helper.ts": `${PREAMBLE}
async function mutateProjectQuotaPolicy(...args: unknown[]) {}
export async function run() {
  await mutateProjectQuotaPolicy(db, "project", false, async (tx: typeof db) => {
    await tx.update(projects).set({ autoResumeOnQuota: false }); ${MARKER}
  });
}
`,
  "positive-project-policy-shadowed.ts": `${PREAMBLE}
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";
export async function run(mutateProjectQuotaPolicy: (...args: unknown[]) => Promise<void>) {
  await mutateProjectQuotaPolicy(db, "project", false, async (tx: typeof db) => {
    await tx.update(projects).set({ autoResumeOnQuota: false }); ${MARKER}
  });
}
`,
  "positive-project-policy-wrong-import.ts": `${PREAMBLE}
import { mutateProjectQuotaPolicy } from "@/server/engine/other";
export async function run() {
  await mutateProjectQuotaPolicy(db, "project", false, async (tx: typeof db) => {
    await tx.update(projects).set({ autoResumeOnQuota: false }); ${MARKER}
  });
}
`,
  "positive-project-policy-wrong-position.ts": `${PREAMBLE}
import { mutateProjectQuotaPolicy } from "@/server/engine/project-quota-policy";
export async function run() {
  await mutateProjectQuotaPolicy(db, "project", async (tx: typeof db) => {
    await tx.update(projects).set({ autoResumeOnQuota: false }); ${MARKER}
  });
}
`,
  "negative-effect-lease.ts": `${PREAMBLE}
export async function run() {
  await db.update(taskEffects).set({
    state: "leased",
    leaseToken: "lease",
    leaseExpiresAt: new Date(),
    attempts: 2,
    attemptState: "claimed",
    dispatchedAt: null,
    updatedAt: new Date(),
  });
  await db.update(taskEffects).set({ leaseExpiresAt: new Date(), updatedAt: new Date() });
  await db.execute(sql\`
    UPDATE task_effects
    SET state = 'leased', lease_token = 'lease', lease_expires_at = now(),
        attempts = attempts + 1, attempt_state = 'claimed', updated_at = now()
    WHERE id = 'effect'
  \`);
}
`,
  "positive-sql-builder.ts": `${PREAMBLE}
function agentStateWrite(state: string) {
  return sql\`UPDATE \${agents} SET state = \${state}\`;
}
export async function run() {
  await db.execute(agentStateWrite("working")); ${MARKER}
}
`,
  "positive-wrapper-local-helper.ts": `${PREAMBLE}
async function commitTaskCardMutation(
  handle: typeof db,
  _args: unknown,
  mutate: (tx: typeof db) => Promise<void>,
) {
  await mutate(handle);
}
export async function run() {
  await commitTaskCardMutation(db, { taskId }, async (ownerTx: typeof db) => {
    await ownerTx.update(agents).set({ state: "working" }); ${MARKER}
  });
}
`,
  "positive-wrapper-foreign-import.ts": `${PREAMBLE}
import { commitTaskCardMutation } from "@/server/engine/user-signals";
export async function run() {
  await commitTaskCardMutation(db, { taskId }, async (ownerTx: typeof db) => {
    await ownerTx.update(agents).set({ state: "working" }); ${MARKER}
  });
}
`,
  "positive-wrapper-shadowed.ts": `${PREAMBLE}
import { commitTaskCardMutation } from "@/server/task-state/card-publication";
export async function run() {
  await commitTaskCardMutation(db, { taskId }, async (ownerTx: typeof db) => {
    await ownerTx.update(agents).set({ state: "working" }); ${MARKER}
  });
}
export async function shadowed() {
  {
    const commitTaskCardMutation = async (
      handle: typeof db,
      _args: unknown,
      mutate: (tx: typeof db) => Promise<void>,
    ) => {
      await mutate(handle);
    };
    await commitTaskCardMutation(db, { taskId }, async (ownerTx: typeof db) => {
      await ownerTx.update(todos).set({ completed: true }); ${MARKER}
    });
  }
}
`,
  "positive-wrapper-wrong-argument.ts": `${PREAMBLE}
import { commitOptionalTaskCardMutation } from "@/server/task-state/card-publication";
export async function run() {
  await commitOptionalTaskCardMutation(async (ownerTx: typeof db) => {
    await ownerTx.update(agents).set({ state: "working" }); ${MARKER}
  }, db, { taskId });
}
`,
  "negative-card-publication-wrapper.ts": `${PREAMBLE}
import {
  commitOptionalTaskCardMutation,
  commitTaskCardMutation,
} from "@/server/task-state/card-publication";
export async function run() {
  await commitTaskCardMutation(db, { taskId }, async (ownerTx: typeof db) => {
    await ownerTx.update(agents).set({ state: "working" });
    await ownerTx.execute(sql\`UPDATE \${taskStates} SET phase = 'execute'\`);
  });
  await commitOptionalTaskCardMutation(db, { taskId }, async (ownerTx: typeof db) => {
    await ownerTx.update(todos).set({ completed: true });
  });
}
`,
  "negative-in-file-sql-builder.ts": `${PREAMBLE}
function liveAgentsQuery(id: string) {
  return sql\`SELECT id FROM \${agents} WHERE task_id = \${id}\`;
}
function expiredUsersDelete() {
  return sql\`DELETE FROM \${users} WHERE name IS NULL\`;
}
export async function run() {
  await db.execute(liveAgentsQuery(taskId));
  await db.execute(expiredUsersDelete());
}
`,
  "negative-other-table.ts": `${PREAMBLE}
export async function run() {
  await db.update(users).set({ name: "Ada" });
  await db.execute(sql\`SELECT * FROM agents WHERE task_id = \${taskId}\`);
  await db.execute("SELECT * FROM tasks");
  const hash = { update: (_text: string) => undefined };
  hash.update("not a database mutation");
}
`,
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "unc-lint-owner-boundary-"));
afterAll(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

interface OxlintDiagnostic {
  code: string;
  filename: string;
  message: string;
  labels?: { span: { line: number } }[];
}

interface OxlintJsonReport {
  diagnostics: OxlintDiagnostic[];
  number_of_files: number;
}

function runOxlint(targets: string[] = [dir]): OxlintJsonReport {
  for (const [name, source] of Object.entries(FIXTURES)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), source);
  }
  fs.writeFileSync(
    path.join(dir, ".oxlintrc.json"),
    JSON.stringify({
      plugins: [],
      categories: {},
      jsPlugins: [{ name: "unc", specifier: PLUGIN }],
      rules: { "unc/no-owner-write-outside-task-boundary": "error" },
    }),
  );
  const args = ["--config", path.join(dir, ".oxlintrc.json"), "--format", "json", ...targets];
  try {
    return JSON.parse(
      execFileSync(OXLINT, args, { cwd: dir, encoding: "utf8" }),
    ) as OxlintJsonReport;
  } catch (error) {
    const output = (error as { stdout?: string }).stdout ?? "";
    try {
      return JSON.parse(output) as OxlintJsonReport;
    } catch {
      throw new Error(`oxlint did not return JSON:\n${output}`);
    }
  }
}

function markerLines(marker: string): string[] {
  return Object.entries(FIXTURES)
    .flatMap(([name, source]) =>
      source
        .split("\n")
        .flatMap((line, index) =>
          line.includes(marker) ? [`${path.basename(name)}:${String(index + 1)}`] : [],
        ),
    )
    .sort((left, right) => left.localeCompare(right));
}

const report = runOxlint();
const diagnostics = report.diagnostics.filter((diagnostic) =>
  diagnostic.code.includes("no-owner-write-outside-task-boundary"),
);
const reported = diagnostics
  .map((diagnostic) => {
    const line = diagnostic.labels?.[0]?.span.line;
    const filename = path.basename(diagnostic.filename.replaceAll("\\", "/"));
    return `${filename}:${String(line ?? "?")}`;
  })
  .sort((left, right) => left.localeCompare(right));

function ownerTablesFromPlugin(): string[] {
  const plugin = fs.readFileSync(PLUGIN, "utf8");
  const match = /export const TASK_ENTITY_OWNER_TABLES = \[([\s\S]*?)\];/.exec(plugin);
  if (match?.[1] === undefined) throw new Error("plugin owner table registry not found");
  return [...match[1].matchAll(/"([a-z_]+)"/g)].map((item) => item[1] ?? "");
}

interface OwnerWriteAllowlistEntry {
  file: string;
  reason: string;
}

interface PosthocPublicationAllowlistEntry extends OwnerWriteAllowlistEntry {
  maxCalls: number;
}

function allowlistFromPlugin(
  exportName = "TASK_ENTITY_OWNER_WRITE_ALLOWLIST",
): OwnerWriteAllowlistEntry[] {
  const plugin = fs.readFileSync(PLUGIN, "utf8");
  const match = new RegExp(`export const ${exportName} = \\[([\\s\\S]*?)\\n\\];`).exec(plugin);
  if (match?.[1] === undefined) throw new Error("plugin owner write allowlist not found");
  return [...match[1].matchAll(/\{\s*file:\s*"([^"]+)",\s*reason:\s*"([^"]+)",?\s*\}/g)].map(
    (item) => ({ file: item[1] ?? "", reason: item[2] ?? "" }),
  );
}

function posthocPublicationAllowlistFromPlugin(): PosthocPublicationAllowlistEntry[] {
  const plugin = fs.readFileSync(PLUGIN, "utf8");
  const match = /export const TASK_ENTITY_POSTHOC_PUBLICATION_ALLOWLIST = \[([\s\S]*?)\n\];/.exec(
    plugin,
  );
  if (match?.[1] === undefined) throw new Error("plugin post-hoc publication allowlist not found");
  return [
    ...match[1].matchAll(
      /\{\s*file:\s*"([^"]+)",\s*maxCalls:\s*(\d+),\s*reason:\s*"([^"]+)",?\s*\}/g,
    ),
  ].map((item) => ({
    file: item[1] ?? "",
    maxCalls: Number(item[2] ?? "0"),
    reason: item[3] ?? "",
  }));
}

function stringArrayFromPlugin(exportName: string): string[] {
  const plugin = fs.readFileSync(PLUGIN, "utf8");
  const match = new RegExp(`export const ${exportName} = \\[([\\s\\S]*?)\\];`).exec(plugin);
  if (match?.[1] === undefined) throw new Error(`plugin registry ${exportName} not found`);
  return [...match[1].matchAll(/"([a-z-]+)"/g)].map((item) => item[1] ?? "");
}

describe("unc/no-owner-write-outside-task-boundary", () => {
  it("lints every fixture and reports the complete diagnostic set", () => {
    expect(markerLines(MARKER)).toHaveLength(117);
    expect(report.number_of_files).toBe(Object.keys(FIXTURES).length);
    expect(reported).toEqual(markerLines(MARKER));
    expect(reported.filter((hit) => hit.startsWith("negative-"))).toEqual([]);
  });

  it("allows only exact two-field metadata updates on the two canonical dispatch owners", () => {
    const allowed = FIXTURES[DISPATCH_METADATA_FIXTURE]
      ?.split("\n")
      .flatMap((line, index) =>
        line.includes("// METADATA_ALLOWED")
          ? [`provider-dispatch-lease.ts:${String(index + 1)}`]
          : [],
      );
    expect(allowed).toHaveLength(6);
    expect(reported.filter((hit) => allowed?.includes(hit))).toEqual([]);
    const expected = markerLines(MARKER).filter((hit) =>
      hit.startsWith("provider-dispatch-lease.ts:"),
    );
    expect(expected).toHaveLength(23);
    expect(reported.filter((hit) => hit.startsWith("provider-dispatch-lease.ts:"))).toEqual(
      expected,
    );
  });

  it("rejects identical metadata updates outside the exact canonical filename", () => {
    const filenames = [
      "positive-provider-dispatch-metadata-outside-canonical.ts:",
      "provider-dispatch-lease-copy.ts:",
    ];
    const expected = markerLines(MARKER).filter((hit) =>
      filenames.some((prefix) => hit.startsWith(prefix)),
    );
    expect(expected).toHaveLength(4);
    expect(reported.filter((hit) => filenames.some((prefix) => hit.startsWith(prefix)))).toEqual(
      expected,
    );
  });

  it("keeps the production allowlist file-scoped and shrink-only", () => {
    const entries = allowlistFromPlugin();
    expect(entries).toHaveLength(new Set(entries.map((entry) => entry.file)).size);
    expect(entries.every((entry) => entry.file.startsWith("src/server/"))).toBe(true);
    expect(entries.every((entry) => entry.reason.trim().length > 0)).toBe(true);
    expect(entries.filter((entry) => !OWNER_WRITE_ALLOWLIST_CEILING.has(entry.file))).toEqual([]);
    expect(entries.length).toBeLessThanOrEqual(OWNER_WRITE_ALLOWLIST_CEILING.size);
    expect(entries.every((entry) => fs.existsSync(path.join(APP_ROOT, entry.file)))).toBe(true);
  });

  it("keeps post-hoc publication on per-file shrink-only call ceilings", () => {
    const entries = posthocPublicationAllowlistFromPlugin();
    expect(entries).toHaveLength(new Set(entries.map((entry) => entry.file)).size);
    expect(entries.every((entry) => entry.file.startsWith("src/server/"))).toBe(true);
    expect(entries.every((entry) => entry.reason.trim().length > 0)).toBe(true);
    expect(
      entries.every((entry) => Number.isSafeInteger(entry.maxCalls) && entry.maxCalls > 0),
    ).toBe(true);
    expect(
      entries.filter((entry) => !POSTHOC_PUBLICATION_ALLOWLIST_CEILING.has(entry.file)),
    ).toEqual([]);
    expect(entries.length).toBeLessThanOrEqual(POSTHOC_PUBLICATION_ALLOWLIST_CEILING.size);
    expect(
      entries.filter(
        (entry) => entry.maxCalls > (POSTHOC_PUBLICATION_ALLOWLIST_CEILING.get(entry.file) ?? -1),
      ),
    ).toEqual([]);
    expect(entries.every((entry) => fs.existsSync(path.join(APP_ROOT, entry.file)))).toBe(true);
    // The rule reports sites above a ceiling and a ceiling above its sites, both resolved
    // through bindings, so a clean run over every entry pins each ceiling exactly.
    const production = runOxlint(entries.map((entry) => path.join(APP_ROOT, entry.file)));
    expect(production.number_of_files).toBe(entries.length);
    expect(
      production.diagnostics
        .filter((diagnostic) => diagnostic.code.includes("no-owner-write-outside-task-boundary"))
        .map((diagnostic) => `${diagnostic.filename}: ${diagnostic.message}`),
    ).toEqual([]);
  });

  it("keeps the plain-JS owner table list synchronized with the dependency registry", () => {
    const dependencyTables = [
      ...new Set(
        taskEntityDependencySourceEnum
          .filter((source) => !nonOwnerTableSources.has(source))
          .map((source) => source.split(".")[0] ?? source),
      ),
      "task_states",
    ].sort((left, right) => left.localeCompare(right));
    expect(ownerTablesFromPlugin().sort((left, right) => left.localeCompare(right))).toEqual(
      dependencyTables,
    );
  });

  it("inventories every fail-closed classification shape", () => {
    const expectedReasons = FIXTURES["positive-unclassifiable.ts"]
      ?.split("\n")
      .flatMap((line) => {
        const reason = line.split(UNCLASSIFIABLE)[1];
        return reason === undefined ? [] : [reason.trim()];
      })
      .sort((left, right) => left.localeCompare(right));
    const actualReasons = diagnostics
      .filter((diagnostic) => path.basename(diagnostic.filename) === "positive-unclassifiable.ts")
      .flatMap((diagnostic) => {
        const reason = /Unclassifiable database mutation \[([^\]]+)\]/.exec(
          diagnostic.message,
        )?.[1];
        return reason === undefined ? [] : [reason];
      })
      .sort((left, right) => left.localeCompare(right));
    expect(actualReasons).toEqual(expectedReasons);
    expect(new Set(actualReasons)).toEqual(
      new Set(stringArrayFromPlugin("OWNER_WRITE_UNCLASSIFIABLE_REASONS")),
    );
  });

  it("pins the 15-column reducer row plus creation, deletion and eviction", () => {
    expect(COMPOSITE_TASK_STATE_STORAGE_FIELDS).toEqual([
      "taskId",
      "lifecycleVersion",
      "cycle",
      "phase",
      "outcome",
      "closureCause",
      "planGate",
      "assessMode",
      "pausedAt",
      "pausedBy",
      "phaseChangedAt",
      "finishedAt",
      "lastLifecycleEventId",
      "lastLifecycleSubjectKind",
      "projectionUpdatedAt",
    ]);
    const classification = classifyTaskStateSource(
      "src/example.ts",
      `
        import { tasks, taskStates } from "@/server/db/schema";
        import { createTaskWithLifecycle } from "@/server/task-state/create";
        createTaskWithLifecycle(db, { task: { id: "task" } });
        db.delete(tasks);
        db.delete(taskStates);
        boundary.evict("task");
      `,
    );
    expect(classification.writers.map((writer) => writer.class)).toEqual([
      "indirect-task-create",
      "task-delete",
      "task-delete",
      "task-entity-eviction",
    ]);
  });
});
