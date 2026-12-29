/**
 * The CI outcome handoff flips between stages only at commits that carry the
 * next stage's own evidence: the admission commit opens the delivery and
 * settles the head's demand together, and the settlement commit closes the
 * delivery together with the coordinator's pending input. A concurrent reader
 * on another backend therefore never sees a frame without the handoff or the
 * input.
 */
import { eq, getTableName, sql, type SQL } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import {
  artifacts,
  forgeCiHeadStates,
  integrationInbox,
  integrationInboxDeliveries,
  projectGitRemotes,
  appRelations,
  pendingAgentInputs,
  resultAttempts,
  resultItems,
  taskResults,
  runtimes,
  tasks,
  taskStates,
  taskCardChanges,
} from "@/server/db/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import { createForgeMachine } from "@/server/integrations/forge/machine";
import { createForgeMachineJobs } from "@/server/integrations/forge/machine-jobs";
import { discover } from "@/server/integrations/forge/machine-discovery";
import { placeableAccount } from "@/server/integrations/forge/machine-access";
import { contentionRetryClock } from "@/server/db/retry";
import { RuntimeGitProvider } from "@/server/git/provider";
import { admitEvidence, mergeCiHeadDemand } from "@/server/integrations/forge/ci-demand";
import { runTasklessExpiry, TASKLESS_EXPIRY_TABLES } from "@/server/scheduler/taskless-expiry";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
import { setFileStorageForTests } from "@/server/storage";
import { MemoryFileStorage } from "../helpers/memory-file-storage";
import { ciInventory, ciLanes, ciLoopFixture, LOOP_CI_HEAD } from "../helpers/ci-loop";
import { scaffoldTask } from "../helpers/fixtures";
import {
  parkReviewDormantFixture,
  seedCiOutcomeDelivery,
  seedVerifiedCi,
} from "../helpers/task-review-state";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const headSha = "c".repeat(40);

describePostgres("CI outcome handoff commits", () => {
  let env: PostgresTestEnv;
  let seeder: PostgresSession;
  let writer: PostgresSession;
  let reader: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "forge_ci_handoff", schema: { kind: "app" } });
    seeder = await env.session("seeder");
    writer = await env.session("writer");
    reader = await env.session("reader");
  }, 180_000);
  afterEach(async () => {
    vi.restoreAllMocks();
    setFileStorageForTests("local", null);
    // One lane pass takes at most four rows of the whole database. Rows left
    // due here would compete with those of the next test.
    await seeder.db.update(forgeCiHeadStates).set({ dueAt: null });
    await seeder.db.update(integrationInboxDeliveries).set({ dueAt: null });
  });
  afterAll(async () => {
    await env.destroy();
  });

  /** A dormant parked review whose PR head just failed, its demand not yet read. */
  async function seedPreparing() {
    const db = seeder.db;
    const fixture = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await parkReviewDormantFixture(db, fixture.taskId);
    await db.insert(artifacts).values({
      seq: 1,
      id: `handoff-${fixture.taskId}`,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      agentId: fixture.coordinator.id,
      type: "pr",
      title: "Handoff PR",
      prNumber: 9,
      refData: await seedVerifiedCi(db, fixture.taskId, { headSha, ci_build: "failure" }),
    });
    await db
      .update(forgeCiHeadStates)
      .set({ demandRevision: 2, terminalDemand: true, dueAt: new Date() })
      .where(eq(forgeCiHeadStates.accountId, fixture.accountId));
    return fixture;
  }

  async function readHandoff(taskId: string) {
    const result = await reader.db.transaction((tx) =>
      recomputeTaskEntityFields(tx, taskId, {
        entityFields: ["ciOutcomeHandoff", "agentInputPending"],
        internalFields: [],
      }),
    );
    return result?.entity;
  }

  /** Run `write` in one writer transaction, reading from the other backend before it commits. */
  async function holdOpen(write: (tx: Tx) => Promise<void>, whileOpen: () => Promise<void>) {
    const written = barrier();
    const commit = barrier();
    const transaction = writer.db.transaction(async (tx) => {
      await write(tx);
      written.release();
      await commit.wait;
    });
    const drained = Promise.allSettled([transaction]);
    try {
      await written.wait;
      await whileOpen();
    } finally {
      commit.release();
      await drained;
    }
    await transaction;
  }

  /** No runtime could be placed: the head holds no deadline until the sweep wakes it. */
  async function parkHead(accountId: string) {
    await seeder.db
      .update(forgeCiHeadStates)
      .set({ dueAt: null, runtimeUnplaceableSince: new Date() })
      .where(eq(forgeCiHeadStates.accountId, accountId));
  }
  async function asleepRuntime(accountId: string) {
    const { runtimeId } = await createTestRuntime(seeder.db, { accountId });
    await seeder.db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
  }
  async function headDueAt(accountId: string) {
    const [row] = await seeder.db
      .select({ dueAt: forgeCiHeadStates.dueAt })
      .from(forgeCiHeadStates)
      .where(eq(forgeCiHeadStates.accountId, accountId));
    return row?.dueAt ?? null;
  }

  function machineFor(db: AppDb) {
    return createForgeMachine(db, { upgrade: () => Promise.reject(new Error("No CI hooks")) });
  }

  const placeable = (accountId: string) => {
    const api = createForgeMachineJobs(reader.db, machineFor(reader.db));
    return reader.db.transaction((tx) => api.placeable(tx, accountId));
  };
  async function headId(accountId: string) {
    const [row] = await reader.db
      .select({ id: forgeCiHeadStates.id })
      .from(forgeCiHeadStates)
      .where(eq(forgeCiHeadStates.accountId, accountId));
    if (!row) throw Error("missing CI head");
    return row.id;
  }

  /** Run expiry on the writer up to the commit that decides `id`. */
  async function pauseExpiry(id: string, now: Date) {
    const entry = TASKLESS_EXPIRY_TABLES.find(
      (entry) => getTableName(entry.table) === "forge_ci_head_states",
    );
    if (!entry?.handler) throw new Error("CI expiry handler missing");
    const handle = entry.handler;
    const expired = barrier();
    const commit = barrier();
    const expiry = runTasklessExpiry(writer.db, {
      now,
      tables: [
        {
          ...entry,
          handler: async (tx, candidate, guards) => {
            const result = await handle(tx, candidate, guards);
            if (candidate.keys[0] === id) {
              expired.release();
              await commit.wait;
            }
            return result;
          },
        },
      ],
    });
    void expiry.catch(() => {
      expired.release();
    });
    await expired.wait;
    return { expiry, commit };
  }

  it("exact placement skips a locked parked head without waiting", async () => {
    const fixture = await seedPreparing();
    await parkHead(fixture.accountId);
    expect((await readHandoff(fixture.taskId))?.ciOutcomeHandoff).toBeNull();
    await placeable(fixture.accountId);
    expect(await headDueAt(fixture.accountId)).toBeNull();
    await asleepRuntime(fixture.accountId);
    await holdOpen(
      async (tx) => {
        await tx
          .select({ id: forgeCiHeadStates.id })
          .from(forgeCiHeadStates)
          .where(eq(forgeCiHeadStates.accountId, fixture.accountId))
          .for("update");
      },
      async () => {
        await placeable(fixture.accountId);
        expect(await headDueAt(fixture.accountId)).toBeNull();
      },
    );
    await placeable(fixture.accountId);
    expect(await headDueAt(fixture.accountId)).toBeInstanceOf(Date);
  });

  it("exact CI preflight retires the placed head of a closed task", async () => {
    const fixture = await seedPreparing();
    await parkHead(fixture.accountId);
    await asleepRuntime(fixture.accountId);
    await seeder.db
      .update(taskStates)
      .set({
        phase: "closed",
        outcome: "abandoned",
        closureCause: "user",
        finishedAt: new Date(),
      })
      .where(eq(taskStates.taskId, fixture.taskId));
    await placeable(fixture.accountId);
    expect(
      await machineFor(reader.db).ci.scheduledClaim(await headId(fixture.accountId)),
    ).toBeNull();
    expect(await headDueAt(fixture.accountId)).toBeNull();
  });

  it("exact CI discovery returns unrelated work without waiting for a task lock", async () => {
    const parked = await seedPreparing();
    await parkHead(parked.accountId);
    await asleepRuntime(parked.accountId);
    const due = await seedPreparing();
    await seeder.db
      .update(forgeCiHeadStates)
      .set({ dueAt: new Date(0) })
      .where(eq(forgeCiHeadStates.accountId, due.accountId));
    const pooled = withDispatchCollection(
      drizzle({ client: env.pool(4), relations: appRelations }),
    );
    const machine = machineFor(pooled);
    const api = createForgeMachineJobs(pooled, machine);
    const job = api.jobs.find((lane) => lane.name === "forge-pinned-ci");
    if (!job) throw Error("missing exact CI lane");
    const id = await headId(due.accountId);
    await holdOpen(
      async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, parked.taskId))
          .for("update");
      },
      async () => {
        const [claim] = await job.claim(pooled, { limit: 1 });
        expect(claim?.id).toBe(id);
      },
    );
  });

  /** One poll over this account's heads only; other cases leave old heads behind. */
  async function expireHeads(session: PostgresSession, accountId: string, now: Date) {
    const entry = TASKLESS_EXPIRY_TABLES.find(
      (entry) => getTableName(entry.table) === "forge_ci_head_states",
    );
    if (!entry) throw new Error("CI expiry entry missing");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const { deleted } = await runTasklessExpiry(session.db, {
        now,
        tables: [{ ...entry, ownerFree: eq(forgeCiHeadStates.accountId, accountId) }],
      });
      return {
        deleted,
        overdueHours: warn.mock.calls
          .filter(([event]) => event === "taskless_expiry_overdue")
          .map(([, detail]) => (detail as { oldestAgeSeconds: number }).oldestAgeSeconds / 3600),
      };
    } finally {
      warn.mockRestore();
    }
  }

  it.each([
    { name: "a head a live task uses", kept: true, stuck: false },
    { name: "a head whose task another session holds", kept: true, stuck: false, busy: true },
    { name: "a stuck head behind a kept one", kept: true, stuck: true },
    { name: "only a stuck head", kept: false, stuck: true },
  ])("expiry warns about stuck CI heads only: $name", async ({ kept, stuck, busy }) => {
    const fixture = await seedPreparing();
    const now = new Date();
    const hoursAgo = (hours: number) => new Date(now.getTime() - hours * 3600_000);
    const [head] = await seeder.db
      .update(forgeCiHeadStates)
      .set({ createdAt: hoursAgo(48) })
      .where(eq(forgeCiHeadStates.accountId, fixture.accountId))
      .returning();
    if (!head) throw new Error("CI head missing");
    if (stuck) {
      // No task uses this commit, but a pinned delivery for the head has not settled.
      const ownerless = crypto.randomUUID();
      await seeder.db.insert(forgeCiHeadStates).values({
        ...head,
        id: ownerless,
        headSha: "d".repeat(40),
        createdAt: hoursAgo(30),
      });
      const [inbox] = await seeder.db
        .insert(integrationInbox)
        .values({
          accountId: fixture.accountId,
          provider: "github",
          connectionKey: "forge_machine:ci:v1",
          occurrenceId: ownerless,
          payloadHash: "a".repeat(64),
          eventClass: "provider_state_fact",
          eventType: "forge_machine:ci:v1",
          actor: sql`'{}'::jsonb`,
          envelope: sql`'{}'::jsonb`,
          payload: {},
          accessTarget: sql`jsonb_build_object('frozen',
            jsonb_build_object('mode', 'pinned_machine', 'head', ${ownerless}::text))`,
          receivedAt: now,
        })
        .returning({ id: integrationInbox.id });
      if (!inbox) throw new Error("pinned delivery missing");
      await seeder.db
        .insert(integrationInboxDeliveries)
        .values({ accountId: fixture.accountId, inboxId: inbox.id, machineKind: "ci" });
    }
    if (!kept) await seeder.db.delete(forgeCiHeadStates).where(eq(forgeCiHeadStates.id, head.id));

    const expected = { deleted: 0, overdueHours: stuck ? [30] : [] };
    const expire = async () => {
      expect(await expireHeads(reader, fixture.accountId, now)).toEqual(expected);
    };
    if (busy)
      await holdOpen(async (tx) => {
        await tx.select().from(tasks).where(eq(tasks.id, fixture.taskId)).for("update");
      }, expire);
    else await expire();
    expect(
      await seeder.db.$count(forgeCiHeadStates, eq(forgeCiHeadStates.accountId, fixture.accountId)),
    ).toBe(Number(kept) + Number(stuck));
  });

  /** Submits an open Result whose snapshot is at the fixture's head. */
  async function submitLiveAttempt({ taskId, projectId }: { taskId: string; projectId: string }) {
    const owner = { taskId, projectId };
    const attemptId = crypto.randomUUID();
    const resultId = crypto.randomUUID();
    await seeder.db.transaction(async (tx) => {
      await tx.insert(taskResults).values({ ...owner, id: resultId, cycle: 1, number: 1 });
      await tx.insert(resultAttempts).values({
        ...owner,
        id: attemptId,
        resultId,
        cycle: 1,
        attemptNumber: 1,
        commandId: attemptId,
        summary: "Head to retain",
        requestHash: "0".repeat(64),
        validationRequired: false,
      });
      await tx.insert(resultItems).values({
        id: crypto.randomUUID(),
        projectId,
        attemptId,
        position: 0,
        registeredType: "repository_snapshot",
        role: "primary",
        title: "Snapshot",
        snapshotSourceTaskId: taskId,
        displayMetadata: {},
        snapshotHeadSha: headSha,
        snapshotProvider: "github",
        snapshotBranch: "b1",
      });
      await tx
        .update(taskResults)
        .set({ currentAttemptId: attemptId })
        .where(eq(taskResults.id, resultId));
    });
    return { attemptId, ...owner };
  }

  it.each([
    { name: "stays quiet for a live attempt", live: true },
    { name: "warns when nothing uses it", live: false },
  ])("expiry of a CI head whose row another session holds $name", async ({ live }) => {
    const fixture = await seedPreparing();
    const now = new Date();
    const attempt = live ? await submitLiveAttempt(fixture) : null;
    await seeder.db.delete(artifacts).where(eq(artifacts.id, `handoff-${fixture.taskId}`));
    const heads = eq(forgeCiHeadStates.accountId, fixture.accountId);
    await seeder.db
      .update(forgeCiHeadStates)
      .set({
        createdAt: new Date(now.getTime() - 48 * 3600_000),
        pendingAttempts: attempt ? [attempt] : [],
      })
      .where(heads);
    await holdOpen(
      async (tx) => {
        await tx.select().from(forgeCiHeadStates).where(heads).for("update");
      },
      async () => {
        expect(await expireHeads(reader, fixture.accountId, now)).toEqual({
          deleted: 0,
          overdueHours: live ? [] : [48],
        });
      },
    );
    expect(await expireHeads(reader, fixture.accountId, now)).toEqual({
      deleted: live ? 0 : 1,
      overdueHours: [],
    });
  });

  it("expiry keeps a create loop's unfinished head quietly, even while its remote is held", async () => {
    const f = await ciLoopFixture(seeder.db, "github");
    await f.hook();
    await f.age("48 hours", { demand: false });
    const now = new Date();
    const expire = async () => {
      const { deleted, overdueHours } = await expireHeads(reader, f.accountId, now);
      return { deleted, overdueHours: overdueHours.map(Math.round) };
    };
    const whileHeld = (outcome: Awaited<ReturnType<typeof expire>>) =>
      holdOpen(
        async (tx) => {
          await tx
            .select()
            .from(projectGitRemotes)
            .where(eq(projectGitRemotes.projectId, f.projectId))
            .for("update");
        },
        async () => {
          expect(await expire()).toEqual(outcome);
        },
      );
    const kept = { deleted: 0, overdueHours: [] };
    await whileHeld(kept);
    expect(await expire()).toEqual(kept);

    // Its last webhook is now too old for a loop to still want the verdict.
    await f.age("25 hours");
    await whileHeld({ deleted: 0, overdueHours: [73] });
    expect(await expire()).toEqual({ deleted: 1, overdueHours: [] });
  });

  it.each([false, true])(
    "serializes CI demand behind expiry or retains a live attempt (pending attempt: %s)",
    async (withPendingAttempt) => {
      const fixture = await seedPreparing();
      const now = new Date();
      const attempt = withPendingAttempt ? await submitLiveAttempt(fixture) : null;
      await seeder.db.delete(artifacts).where(eq(artifacts.id, `handoff-${fixture.taskId}`));
      const [head] = await seeder.db
        .update(forgeCiHeadStates)
        .set({
          createdAt: new Date(now.getTime() - 24 * 3600_000),
          pendingAttempts: attempt ? [attempt] : [],
        })
        .where(eq(forgeCiHeadStates.accountId, fixture.accountId))
        .returning();
      if (!head) throw new Error("CI head missing");
      const { expiry, commit } = await pauseExpiry(head.id, now);
      const merge = reader.db.transaction((tx) =>
        mergeCiHeadDemand(tx, {
          authority: head.authority,
          sha: head.headSha,
          projectIds: [fixture.projectId],
          observation: true,
        }),
      );
      const results = Promise.allSettled([expiry, merge]);
      try {
        if (!withPendingAttempt)
          expect(await env.waitUntilBlocked(reader, { operation: merge })).toContain(writer.pid);
      } finally {
        commit.release();
        await results;
      }
      expect((await expiry).byTable.forge_ci_head_states).toBe(withPendingAttempt ? 0 : 1);
      await merge;
      const [recreated] = await seeder.db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.accountId, fixture.accountId));
      if (withPendingAttempt) expect(recreated?.id).toBe(head.id);
      else expect(recreated?.id).not.toBe(head.id);
      expect(recreated).toMatchObject({
        generation: 0,
        observationRevision: 1,
        pendingAttempts: attempt ? [attempt] : [],
      });
      expect(recreated?.dueAt).toBeInstanceOf(Date);
    },
  );

  it("starts over for a hook on an unowned commit whose old demand is expiring", async () => {
    const f = await ciLoopFixture(seeder.db, "github");
    await f.hook();
    await f.age("24 hours");
    const old = await f.head();
    const { expiry, commit } = await pauseExpiry(old.id, new Date());
    // The stored fact meets the expiry's locks and retries once it has committed.
    const contention = vi.spyOn(contentionRetryClock, "sleep").mockImplementation(async () => {
      commit.release();
      await expiry;
    });
    try {
      await f.hook({ id: 302 });
    } finally {
      commit.release();
      await Promise.allSettled([expiry]);
    }
    expect(contention).toHaveBeenCalled();
    expect((await expiry).byTable.forge_ci_head_states).toBe(1);
    const fresh = await f.head();
    expect(fresh.id).not.toBe(old.id);
    expect(fresh).toMatchObject({ generation: 0, observedBranches: ["main"] });
    expect(fresh.dueAt).toBeInstanceOf(Date);
    await f.expire();
    expect(await f.head()).toMatchObject({ id: fresh.id });
  });

  it("gives an unowned read to the task whose claim commits during its settlement", async () => {
    const f = await ciLoopFixture(seeder.db, "github");
    const claimed = barrier();
    const contended = barrier();
    const commit = barrier();
    let claim: Promise<void> | undefined;
    const failure = ciInventory("github", [{ id: 301, conclusion: "failure" }]);
    setFileStorageForTests("local", new MemoryFileStorage());
    vi.spyOn(RuntimeGitProvider.prototype, "getCheckRunDetails").mockResolvedValue({
      annotations: [],
      logText: "FAIL one test",
    });
    vi.spyOn(RuntimeGitProvider.prototype, "readCommitChecks")
      .mockImplementationOnce(async () => {
        claim = writer.db.transaction(async (tx) => {
          await f.own(undefined, tx);
          await admitEvidence(tx, { taskId: f.taskId, sha: LOOP_CI_HEAD });
          claimed.release();
          await commit.wait;
        });
        await claimed.wait;
        return failure;
      })
      .mockResolvedValue(failure);
    vi.spyOn(contentionRetryClock, "sleep").mockImplementation(async () => {
      contended.release();
      await commit.wait;
      await claim;
    });
    await f.hook();
    const read = ciLanes(reader.db).drain("ci");
    const done = Promise.allSettled([read]);
    try {
      await Promise.race([contended.wait, read]);
      expect(await f.events()).toEqual([]);
    } finally {
      commit.release();
      await done;
      await claim;
    }
    await read;
    expect(await f.head()).toMatchObject({ generation: 0 });
    await f.read();
    await f.route();
    expect(await f.followUps()).toHaveLength(1);
    expect(await f.events()).toEqual([]);
    expect(await f.created()).toEqual([]);
  });

  it("expiry skips a head whose demand producer holds the identity, then retries", async () => {
    const fixture = await seedPreparing();
    const now = new Date();
    const [head] = await seeder.db
      .update(forgeCiHeadStates)
      .set({ createdAt: new Date(now.getTime() - 24 * 3600_000) })
      .where(eq(forgeCiHeadStates.accountId, fixture.accountId))
      .returning();
    if (!head) throw new Error("CI head missing");
    await seeder.db.delete(artifacts).where(eq(artifacts.id, `handoff-${fixture.taskId}`));
    const holder = await env.session("hold CI row before merge select");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM forge_ci_head_states WHERE id = $1 FOR UPDATE", [head.id]);
    const producer = writer.db.transaction((tx) =>
      mergeCiHeadDemand(tx, {
        authority: head.authority,
        sha: head.headSha,
        projectIds: [fixture.projectId],
        observation: true,
      }),
    );
    const producerDone = Promise.allSettled([producer]);
    try {
      expect(await env.waitUntilBlocked(writer, { operation: producer })).toContain(holder.pid);
      const [activity] = await env.readCommitted<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [writer.pid],
      );
      expect(activity?.query).toMatch(/^select .*forge_ci_head_states.*for update/i);
      expect(await expireHeads(reader, fixture.accountId, now)).toEqual({
        deleted: 0,
        overdueHours: [24],
      });
      await holder.query("COMMIT");
      await producer;
      expect(await expireHeads(reader, fixture.accountId, now)).toEqual({
        deleted: 1,
        overdueHours: [],
      });
    } finally {
      await holder.query("ROLLBACK");
      await producerDone;
      await holder.end();
    }
  });

  it("retains a CI head for an open reader in a different project", async () => {
    const fixture = await seedPreparing();
    const peer = await scaffoldTask(seeder.db, {
      accountId: fixture.accountId,
      userId: fixture.userId,
      withWorker: false,
      coordinatorState: "idle",
    });
    expect(peer.projectId).not.toBe(fixture.projectId);
    await parkReviewDormantFixture(seeder.db, peer.taskId);
    const [artifact] = await seeder.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, `handoff-${fixture.taskId}`));
    if (!artifact) throw new Error("shared CI artifact missing");
    await seeder.db.insert(artifacts).values({
      seq: 2,
      id: `handoff-${peer.taskId}`,
      projectId: peer.projectId,
      taskId: peer.taskId,
      agentId: peer.coordinator.id,
      type: "pr",
      title: "Peer project PR",
      prNumber: artifact.prNumber,
      refData: artifact.refData,
    });
    await seeder.db.delete(artifacts).where(eq(artifacts.id, artifact.id));
    const now = new Date();
    await seeder.db
      .update(forgeCiHeadStates)
      .set({ createdAt: new Date(now.getTime() - 24 * 3600_000) })
      .where(eq(forgeCiHeadStates.accountId, fixture.accountId));
    const peerChanges = () =>
      reader.db
        .select({ seq: taskCardChanges.cardChangeSeq })
        .from(taskCardChanges)
        .where(eq(taskCardChanges.taskId, peer.taskId));
    const before = await peerChanges();
    expect((await readHandoff(peer.taskId))?.ciOutcomeHandoff).toMatchObject({
      stage: "preparing",
    });
    expect(await expireHeads(writer, fixture.accountId, now)).toEqual({
      deleted: 0,
      overdueHours: [],
    });
    expect(await peerChanges()).toEqual(before);
    expect((await readHandoff(peer.taskId))?.ciOutcomeHandoff).toMatchObject({
      stage: "preparing",
    });
  });

  it("admission shows sending only once the delivery and the settled demand commit", async () => {
    const fixture = await seedPreparing();
    expect(await readHandoff(fixture.taskId)).toEqual({
      ciOutcomeHandoff: { headSha, stage: "preparing" },
      agentInputPending: false,
    });
    await holdOpen(
      async (tx) => {
        await seedCiOutcomeDelivery(tx, { accountId: fixture.accountId, taskId: fixture.taskId });
        await tx
          .update(forgeCiHeadStates)
          .set({ coveredDemandRevision: 2, terminalDemand: false, dueAt: null })
          .where(eq(forgeCiHeadStates.accountId, fixture.accountId));
      },
      async () => {
        expect((await readHandoff(fixture.taskId))?.ciOutcomeHandoff).toEqual({
          headSha,
          stage: "preparing",
        });
      },
    );
    expect((await readHandoff(fixture.taskId))?.ciOutcomeHandoff).toEqual({
      headSha,
      stage: "sending",
    });
  });

  it("settlement clears the handoff in the commit that queues the coordinator's input", async () => {
    const fixture = await seedPreparing();
    const db = seeder.db;
    const { deliveryId } = await seedCiOutcomeDelivery(db, {
      accountId: fixture.accountId,
      taskId: fixture.taskId,
    });
    await db
      .update(forgeCiHeadStates)
      .set({ coveredDemandRevision: 2, terminalDemand: false, dueAt: null })
      .where(eq(forgeCiHeadStates.accountId, fixture.accountId));
    expect(await readHandoff(fixture.taskId)).toEqual({
      ciOutcomeHandoff: { headSha, stage: "sending" },
      agentInputPending: false,
    });
    await holdOpen(
      async (tx) => {
        await tx.insert(pendingAgentInputs).values({
          id: `ci-input-${fixture.taskId}`,
          taskId: fixture.taskId,
          targetAgentId: fixture.coordinator.id,
          payload: "CI failed",
          kind: "integration_delivery",
          integrationDeliveryId: deliveryId,
        });
        await tx
          .update(integrationInboxDeliveries)
          .set({ status: "settled", decision: "followup", settledAt: new Date() })
          .where(eq(integrationInboxDeliveries.id, deliveryId));
      },
      async () => {
        expect(await readHandoff(fixture.taskId)).toEqual({
          ciOutcomeHandoff: { headSha, stage: "sending" },
          agentInputPending: false,
        });
      },
    );
    expect(await readHandoff(fixture.taskId)).toEqual({
      ciOutcomeHandoff: null,
      agentInputPending: true,
    });
  });
});

describePostgres("parked CI head wake and claim cost", () => {
  let env: PostgresTestEnv;
  let session: PostgresSession;
  let seeded = 0;
  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "forge_ci_park", schema: { kind: "app" } });
    session = await env.session("cost");
    seeded = 0;
    // The fixture controls cleanup; autovacuum must not change either sample.
    await session.query("ALTER TABLE forge_ci_head_states SET (autovacuum_enabled = false)");
  }, 180_000);
  afterEach(async () => {
    await env.destroy();
  });

  /** One account with one CI head; a placeable account also gets an asleep runtime. */
  async function seedHeadAccount(placeable: boolean) {
    const db = session.db;
    const fixture = await scaffoldTask(db, { withWorker: false });
    await db.insert(artifacts).values({
      seq: 3,
      id: `park-${fixture.taskId}`,
      projectId: fixture.projectId,
      taskId: fixture.taskId,
      type: "pr",
      title: "Parked PR",
      prNumber: 9,
      // A head of its own: owner lookups by head do not see other accounts' PRs.
      refData: await seedVerifiedCi(db, fixture.taskId, {
        headSha: (++seeded).toString(16).padStart(40, "d"),
        ci_build: "failure",
      }),
    });
    await db
      .update(runtimes)
      .set({ status: "disconnected", activeConnectionId: null })
      .where(eq(runtimes.accountId, fixture.accountId));
    let runtimeId: string | null = null;
    if (placeable) {
      ({ runtimeId } = await createTestRuntime(db, { accountId: fixture.accountId }));
      await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
    }
    const [head] = await db
      .select({ id: forgeCiHeadStates.id })
      .from(forgeCiHeadStates)
      .where(eq(forgeCiHeadStates.accountId, fixture.accountId));
    if (!head) throw new Error("CI head missing");
    return { accountId: fixture.accountId, headId: head.id, runtimeId };
  }
  const park = (where: SQL) =>
    session.db
      .update(forgeCiHeadStates)
      .set({ dueAt: null, runtimeUnplaceableSince: new Date() })
      .where(where);
  /** `count` more heads of the head's account as fresh rows. */
  const cloneHead = (headId: string, count: number) =>
    session.query(
      `INSERT INTO forge_ci_head_states
       SELECT (jsonb_populate_record(h, jsonb_build_object(
         'id', gen_random_uuid(), 'head_sha', lpad(to_hex(g), 40, '0')))).*
       FROM forge_ci_head_states h, generate_series(1, $2::int) g WHERE h.id = $1`,
      [headId, count],
    );
  interface PlanNode {
    "Node Type": string;
    "Index Name"?: string;
    "Index Cond"?: string;
    "Relation Name"?: string;
    "Rows Removed by Filter"?: number;
    "Actual Rows": number;
    "Actual Loops": number;
    "Shared Hit Blocks": number;
    "Shared Read Blocks": number;
    Plans?: PlanNode[];
  }
  const nodes = (node: PlanNode): PlanNode[] => [node, ...(node.Plans ?? []).flatMap(nodes)];
  const sharedBuffers = (node: PlanNode) => node["Shared Hit Blocks"] + node["Shared Read Blocks"];
  /** Count each table/index scan once; a bitmap heap scan already includes its index scans. */
  const scanBuffers = (node: PlanNode): number =>
    node["Node Type"].endsWith("Scan") && (node["Relation Name"] || node["Index Name"])
      ? sharedBuffers(node)
      : (node.Plans ?? []).reduce((sum, child) => sum + scanBuffers(child), 0);

  /** Shared buffers and `forge_ci_head_states` scan rows of one executed statement, rolled back. */
  async function work(statement: SQL) {
    await session.query("BEGIN");
    try {
      const result = await session.db.execute<{ "QUERY PLAN": { Plan: PlanNode }[] }>(
        sql`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${statement}`,
      );
      const plan = result.rows[0]?.["QUERY PLAN"][0]?.Plan;
      if (!plan) throw new Error("missing plan");
      const headRows = nodes(plan)
        .filter((node) => node["Relation Name"] === "forge_ci_head_states")
        .reduce((sum, node) => sum + node["Actual Rows"] * node["Actual Loops"], 0);
      return {
        buffers: sharedBuffers(plan),
        scanBuffers: scanBuffers(plan),
        headRows,
        plan,
      };
    } finally {
      await session.query("ROLLBACK");
    }
  }
  it("exact parked discovery bounds a foreign backlog and keeps its cursor", async () => {
    const unavailable = await seedHeadAccount(false);
    const available = await seedHeadAccount(true);
    await park(eq(forgeCiHeadStates.id, available.headId));
    // Explain the scoped wake statement emitted by the real placement path,
    // excluding the advisory lock statement from the scan budget.
    const statements: SQL[] = [];
    await placeableAccount(
      new Proxy(session.db, {
        get(target, key) {
          if (key !== "execute") return target[key as keyof typeof target];
          return (statement: SQL) => {
            statements.push(statement);
            return Promise.resolve();
          };
        },
      }),
      available.accountId,
    );
    const [, wake] = statements;
    if (!wake || statements.length !== 2) throw new Error("Missing scoped placement statement");
    // Keep table cardinality fixed; only eligibility in the parked index differs.
    await cloneHead(unavailable.headId, 769);
    await session.query("VACUUM (ANALYZE, INDEX_CLEANUP ON) forge_ci_head_states");
    const baseline = await work(wake);
    expect(baseline.headRows).toBeGreaterThan(0);

    await park(eq(forgeCiHeadStates.accountId, unavailable.accountId));
    await session.query("VACUUM (ANALYZE, INDEX_CLEANUP ON) forge_ci_head_states");
    const backlog = await work(wake);
    expect(backlog.scanBuffers).toBeLessThanOrEqual(baseline.scanBuffers + 8);
    expect(backlog.headRows).toBeLessThanOrEqual(baseline.headRows + 8);

    const { rows } = await session.db.execute<{
      id: string;
      source: string;
      action: string | null;
    }>(discover("parked", undefined, available.accountId));
    expect(rows.filter(({ action }) => action)).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: available.headId, source: "hint" })]),
    );
    expect(rows.every(({ id, action }) => id === available.headId || action === null)).toBe(true);
  });

  it("a parked backlog costs the claim no more than the same heads overdue", async () => {
    // Four due heads in three repositories.
    const dueAccounts = [];
    for (let index = 0; index < 3; index++) dueAccounts.push(await seedHeadAccount(true));
    const first = dueAccounts[0];
    if (!first) throw new Error("due account missing");
    await cloneHead(first.headId, 1);
    const due = new Date(Date.now() - 60_000);
    for (const account of dueAccounts)
      await session.db
        .update(forgeCiHeadStates)
        .set({ dueAt: due, runtimeUnplaceableSince: null, claimToken: null })
        .where(eq(forgeCiHeadStates.accountId, account.accountId));
    const backlog = await seedHeadAccount(false);
    await cloneHead(backlog.headId, 769);
    await session.db
      .update(forgeCiHeadStates)
      .set({ dueAt: new Date(Date.now() - 3600_000), runtimeUnplaceableSince: null })
      .where(eq(forgeCiHeadStates.accountId, backlog.accountId));
    await session.query("VACUUM (ANALYZE, INDEX_CLEANUP ON) forge_ci_head_states");
    const claim = () => work(discover("ci"));
    const overdue = await claim();
    await park(eq(forgeCiHeadStates.accountId, backlog.accountId));
    await session.query("VACUUM (ANALYZE, INDEX_CLEANUP ON) forge_ci_head_states");
    const parked = await claim();
    expect(parked.buffers).toBeLessThanOrEqual(overdue.buffers);
    expect(parked.headRows).toBeLessThanOrEqual(overdue.headRows);
  });
});
