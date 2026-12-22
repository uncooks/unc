import * as connection from "@/server/runtime/connection";
import * as commands from "@/server/runtime/commands";
import { checkedSpyOn } from "../helpers/runtime-command-mocks";
import { setRuntimeStateStream } from "../helpers/runtime-fixtures";
/**
 * Two quiescence passes fire the unfixed-CI reminder at once. Both take the
 * task row first and the event insert is deduped on (task, dedupe_key), so
 * exactly one SystemInput event and one outbox row commit.
 */
import { eq } from "drizzle-orm";
import { beforeEach, afterAll, beforeAll, expect, it, vi } from "vitest";
import { ulid } from "ulid";
import {
  agents,
  members,
  users,
  pendingAgentInputs,
  artifacts,
  events,
  projectGitRemotes,
  resultAttemptPublications,
  resultAttempts,
  resultItems,
  runtimes,
  taskResults,
  tasks,
} from "@/server/db/schema";
import { maybeFireCiFailureUnfixedNudge } from "@/server/engine/ci-failure-unfixed-nudge";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import {
  connectRemoteForgeAutomation,
  getRemoteForgeAutomationStatus,
} from "@/server/integrations/forge/automation";
import { forgeAutomationChoices } from "../helpers/forge-routing";
import { seedProjectGitToken, seedTestGitPat } from "../helpers/secrets";
import { attachFixtureRepository, scaffoldTask } from "../helpers/fixtures";
import { seedAgentLifecycleProjection } from "../helpers/lifecycle";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  TEST_CONNECTION_ID,
  TEST_SPAWN_INCARNATION_ID,
  TEST_STREAM_EPOCH,
} from "../helpers/runtime-signal";
import { ensureDeliverableReviewFixture, seedVerifiedCi } from "../helpers/task-review-state";
import {
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import type { AppDb } from "@/server/db/client";

vi.mock("@/server/runtime/connection", { spy: true });
vi.mock("@/server/runtime/commands", { spy: true });

const HEAD = "a".repeat(40);
const PR_URL = "https://github.com/o/r/pull/7";
interface Ref {
  projectId: string;
  accountId: string;
  remoteId: string;
}

async function activate(
  db: AppDb,
  ref: Ref,
  userId: string,
  choices: Awaited<ReturnType<typeof forgeAutomationChoices>>,
) {
  const { status } = await getRemoteForgeAutomationStatus(db, ref, userId);
  if (!status.authorityVersion) throw new Error("Missing exact automation authority");
  await connectRemoteForgeAutomation(
    db,
    {
      ...ref,
      ...choices,
      expectedEpoch: status.epoch,
      expectedAuthorityVersion: status.authorityVersion,
    },
    userId,
  );
}

/** An idle coordinator whose submitted attempt is under review with red CI. */
async function seedReviewWithRedCi(db: AppDb, separateRunAs = false) {
  const fixture = await scaffoldTask(db, {
    withWorker: false,
    coordinatorState: "idle",
    repository: { repoUrl: "https://github.com/o/r", forgeRepoId: "7", defaultBranch: "main" },
  });
  const [task] = await db
    .select({ remoteId: tasks.remoteId })
    .from(tasks)
    .where(eq(tasks.id, fixture.taskId));
  if (!task?.remoteId) throw new Error("Missing repository");
  const ref = {
    accountId: fixture.accountId,
    projectId: fixture.projectId,
    remoteId: task.remoteId,
  };
  await seedProjectGitToken(db, ref);
  const choices = await forgeAutomationChoices(db, fixture);
  const runAsMemberId = ulid();
  if (separateRunAs) {
    choices.runAsUserId = ulid();
    await db.insert(users).values({
      id: choices.runAsUserId,
      name: "Selected member",
      email: `${choices.runAsUserId}@example.test`,
    });
    await db.insert(members).values({
      id: runAsMemberId,
      userId: choices.runAsUserId,
      organizationId: fixture.accountId,
      role: "member",
      createdAt: new Date(),
    });
  }
  await activate(db, ref, fixture.userId, choices);
  const runtime = await createTestRuntime(db, { accountId: fixture.accountId });
  await db
    .update(runtimes)
    .set({
      status: "connected",
      activeConnectionId: TEST_CONNECTION_ID,
      activeConnectionSeq: 1,
      connectionLeaseAt: new Date(),
    })
    .where(eq(runtimes.id, runtime.runtimeId));
  connection.markRuntimeReady(runtime.runtimeId, TEST_CONNECTION_ID, 1);
  await setRuntimeStateStream(db, runtime.runtimeId, { epoch: TEST_STREAM_EPOCH });
  await db.update(tasks).set({ runtimeId: runtime.runtimeId }).where(eq(tasks.id, fixture.taskId));
  await db
    .update(agents)
    .set({ runtimeId: runtime.runtimeId, pid: 4400, turnIncarnationId: TEST_SPAWN_INCARNATION_ID })
    .where(eq(agents.id, fixture.coordinator.id));
  await seedAgentLifecycleProjection(db, fixture.coordinator.id);
  await db.insert(events).values({
    id: ulid(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    eventType: "AgentStateChanged",
    source: "runtime",
    payload: {
      type: "AgentStateChanged",
      agentId: String(fixture.coordinator.id),
      state: { newState: "idle" },
    },
  });
  await ensureDeliverableReviewFixture(db, fixture.taskId);
  const resultId = ulid();
  const attemptId = ulid();
  const primaryItemId = ulid();
  await db.insert(taskResults).values({
    id: resultId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    cycle: 1,
    number: 1,
    state: "open",
  });
  await db.insert(resultAttempts).values({
    id: attemptId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    resultId,
    cycle: 1,
    attemptNumber: 1,
    coordinatorAgentId: fixture.coordinator.id,
    commandId: ulid(),
    summary: "done",
    requestHash: "0".repeat(64),
    validationRequired: false,
    state: "submitted",
  });
  await db.insert(resultItems).values({
    id: primaryItemId,
    projectId: fixture.projectId,
    attemptId,
    position: 0,
    registeredType: "repository_snapshot",
    role: "primary",
    title: "Submitted repository head",
    displayMetadata: {},
    snapshotSourceTaskId: fixture.taskId,
    snapshotBranch: "feature",
    snapshotHeadSha: HEAD,
    snapshotProvider: "github",
  });
  await db
    .update(taskResults)
    .set({ currentAttemptId: attemptId })
    .where(eq(taskResults.id, resultId));
  await db.insert(resultAttemptPublications).values({
    id: ulid(),
    resultId,
    attemptId,
    primaryItemId,
    projectId: fixture.projectId,
    taskId: fixture.taskId,
    provider: "github",
    providerPullRequestId: "501",
    providerPullRequestNumber: 7,
    providerPullRequestUrl: PR_URL,
    baseBranch: "main",
    headBranch: "feature",
    submittedHeadSha: HEAD,
    publicationCommandId: ulid(),
  });
  await db.insert(artifacts).values({
    seq: 1,
    id: ulid(),
    taskId: fixture.taskId,
    projectId: fixture.projectId,
    agentId: fixture.coordinator.id,
    type: "pr",
    title: "PR 7",
    refData: await seedVerifiedCi(db, fixture.taskId, {
      headSha: HEAD,
      headBranch: "feature",
      providerId: "501",
      providerTargetBranch: "main",
      ci_test_app: "failure",
    }),
    prNumber: 7,
    prUrl: PR_URL,
  });
  await db.insert(events).values({
    id: ulid(),
    taskId: fixture.taskId,
    agentId: fixture.coordinator.id,
    eventType: "WebhookCheckCompleted",
    source: "system",
    payload: {
      type: "WebhookCheckCompleted",
      prNumber: 7,
      headSha: HEAD,
      succeeded: [],
      failed: ["test-app"],
    },
  });
  const [coordinator] = await db.select().from(agents).where(eq(agents.id, fixture.coordinator.id));
  if (!coordinator) throw new Error("missing coordinator");
  return { ...fixture, coordinator, choices, runAsMemberId, ref };
}

beforeEach(() => {
  vi.mocked(connection.isRuntimeConnected).mockReturnValue(true);
  checkedSpyOn(commands, "sendRuntimeCommand").mockImplementation(() =>
    Promise.reject(new Error("runtime gone")),
  );
});

describePostgres("unfixed-CI reminder receipt", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let blocker: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "ci_unfixed_nudge", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    first = await env.session("first");
    second = await env.session("second");
    blocker = await env.session("blocker");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });

  it("rejects a retained CI seed when activation belongs to another repository", async () => {
    const f = await seedReviewWithRedCi(seeder.db);
    const sibling = await attachFixtureRepository(seeder.db, f.ref, {
      name: "sibling",
      repoUrl: "https://github.com/acme/second",
      forgeRepoId: "8",
    });
    const siblingRef = { ...f.ref, remoteId: sibling.id };
    await seedTestGitPat(seeder.db, {
      accountId: f.accountId,
      gitProvider: sibling.gitProvider,
      origin: sibling.origin,
      plaintext: "fixture-sibling-pat",
      projectIds: [f.projectId],
      repositories: [sibling],
    });
    await activate(seeder.db, siblingRef, f.userId, f.choices);
    const [setup] = await seeder.db
      .select({ choices: projectGitRemotes.forgeAutomation })
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, sibling.id));
    if (!setup?.choices) throw new Error("Missing sibling activation");
    await seeder.db
      .update(projectGitRemotes)
      .set({ forgeAutomation: setup.choices })
      .where(eq(projectGitRemotes.id, f.ref.remoteId));
    expect((await getRemoteForgeAutomationStatus(seeder.db, f.ref, f.userId)).status.state).toBe(
      "suspended",
    );
    vi.mocked(sendRuntimeCommand).mockClear();
    expect(await maybeFireCiFailureUnfixedNudge(first.db, f.taskId, f.coordinator)).toBe(false);
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toEqual([]);
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter((c) => c[1].type === "SendInput"),
    ).toEqual([]);
    await activate(seeder.db, f.ref, f.userId, f.choices);
    expect(await maybeFireCiFailureUnfixedNudge(first.db, f.taskId, f.coordinator)).toBe(true);
  });

  it("rejects a departed live CI Run-as even when the task creator is eligible", async () => {
    const f = await seedReviewWithRedCi(seeder.db, true);
    await seeder.db.delete(members).where(eq(members.id, f.runAsMemberId));
    expect((await getRemoteForgeAutomationStatus(seeder.db, f.ref, f.userId)).status).toMatchObject(
      {
        state: "invalid",
      },
    );
    expect(await seeder.db.select().from(members).where(eq(members.userId, f.userId))).toHaveLength(
      1,
    );
    vi.mocked(sendRuntimeCommand).mockClear();
    expect(await maybeFireCiFailureUnfixedNudge(first.db, f.taskId, f.coordinator)).toBe(false);
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toEqual([]);
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter((c) => c[1].type === "SendInput"),
    ).toEqual([]);
    await seeder.db.insert(members).values({
      id: f.runAsMemberId,
      organizationId: f.accountId,
      userId: f.choices.runAsUserId,
      role: "member",
      createdAt: new Date(),
    });
    expect(await maybeFireCiFailureUnfixedNudge(first.db, f.taskId, f.coordinator)).toBe(true);
  });

  it("waits for selected-member revocation before inserting a reminder", async () => {
    const f = await seedReviewWithRedCi(seeder.db, true);
    await blocker.query("BEGIN");
    await blocker.query("DELETE FROM members WHERE id = $1", [f.runAsMemberId]);
    vi.mocked(sendRuntimeCommand).mockClear();
    const firing = maybeFireCiFailureUnfixedNudge(first.db, f.taskId, f.coordinator);
    void firing.catch(() => undefined);
    try {
      await env.waitUntilBlocked(first, { operation: firing });
    } finally {
      await blocker.query("COMMIT");
    }
    expect(await firing).toBe(false);
    expect(
      await seeder.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.taskId, f.taskId)),
    ).toEqual([]);
    expect(
      vi.mocked(sendRuntimeCommand).mock.calls.filter((c) => c[1].type === "SendInput"),
    ).toEqual([]);
  });

  it("commits one reminder and one outbox row for two concurrent passes", async () => {
    const f = await seedReviewWithRedCi(seeder.db);
    const fire = (session: PostgresSession) =>
      maybeFireCiFailureUnfixedNudge(session.db, f.taskId, f.coordinator);

    await blocker.query("BEGIN");
    await blocker.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.taskId]);
    const racers: Promise<boolean>[] = [];
    try {
      const a = fire(first);
      void a.catch(() => undefined);
      racers.push(a);
      await env.waitUntilBlocked(first, { operation: a });
      const b = fire(second);
      void b.catch(() => undefined);
      racers.push(b);
      await env.waitUntilBlocked(second, { operation: b });
    } finally {
      await blocker.query("COMMIT");
      await Promise.allSettled(racers);
    }
    const outcomes = await Promise.all(racers);

    const reminders = await env.readCommitted<{ id: string }>(
      "SELECT id FROM events WHERE task_id = $1 AND event_type = 'SystemInput' AND payload->>'kind' = 'ci_failure_unfixed_nudge'",
      [f.taskId],
    );
    const queued = await env.readCommitted<{ triggering_event_id: string }>(
      "SELECT triggering_event_id FROM pending_agent_inputs WHERE target_agent_id = $1",
      [f.coordinator.id],
    );
    expect(outcomes.filter(Boolean)).toHaveLength(1);
    expect(reminders).toHaveLength(1);
    expect(queued.map((row) => row.triggering_event_id)).toEqual([reminders[0]?.id]);
  });
});
