/**
 * The CI outcome handoff flips between stages only at commits that carry the
 * next stage's own evidence: the admission commit opens the delivery and
 * settles the head's demand together, and the settlement commit closes the
 * delivery together with the coordinator's pending input. A concurrent reader
 * on another backend therefore never sees a frame without the handoff or the
 * input.
 */
import { eq, getTableName, sql, type SQL } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import {
  artifacts,
  forgeCiHeadStates,
  integrationInboxDeliveries,
  appRelations,
  pendingAgentInputs,
  projects,
  resultAttempts,
  resultItems,
  taskResults,
  runtimes,
  tasks,
  taskStates,
  taskCardChanges,
} from "@/server/db/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  createForgeCiHeadJob,
  FORGE_CI_LEASE_MS,
  forgeCiHeadDueClaim,
  wakeParkedCiHeads,
} from "@/server/integrations/forge/ci-settle";
import { mergeCiHeadDemand } from "@/server/integrations/forge/ci-demand";
import { runTasklessExpiry, TASKLESS_EXPIRY_TABLES } from "@/server/scheduler/taskless-expiry";
import { wakePlaceableParkedCiHeadsSql } from "@/server/runtime/repository-reach";
import { withDispatchCollection } from "@/server/scheduler/dispatch-collection";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import type { Tx } from "@/server/task-state/tx";
import { recomputeTaskEntityFields } from "@/server/task-state/entity-recompute";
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
  afterAll(async () => {
    await env.destroy();
  });

  /** A dormant parked review whose PR head just failed, its demand not yet read. */
  async function seedPreparing() {
    const db = seeder.db;
    const fixture = await scaffoldTask(db, { withWorker: false, coordinatorState: "idle" });
    await parkReviewDormantFixture(db, fixture.taskId);
    await db.insert(artifacts).values({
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

  it("the wake sweep skips a locked parked head without waiting, and the next sweep wakes it", async () => {
    const fixture = await seedPreparing();
    await parkHead(fixture.accountId);
    expect((await readHandoff(fixture.taskId))?.ciOutcomeHandoff).toBeNull();
    await wakeParkedCiHeads(reader.db);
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
        await wakeParkedCiHeads(reader.db);
        expect(await headDueAt(fixture.accountId)).toBeNull();
      },
    );
    await wakeParkedCiHeads(reader.db);
    expect(await headDueAt(fixture.accountId)).toBeInstanceOf(Date);
    expect((await readHandoff(fixture.taskId))?.ciOutcomeHandoff).toEqual({
      headSha,
      stage: "preparing",
    });
  });

  it("the wake sweep leaves a head parked while all its owner tasks are closed", async () => {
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
    await wakeParkedCiHeads(reader.db);
    expect(await headDueAt(fixture.accountId)).toBeNull();
  });

  it("a claim returns while the wake sweep's publication waits on its owner task's lock", async () => {
    const parked = await seedPreparing();
    await parkHead(parked.accountId);
    await asleepRuntime(parked.accountId);
    const due = await seedPreparing();
    // Keep the in-flight claim on unrelated work even if the parked head is
    // rearmed before the claimant's snapshot.
    await seeder.db
      .update(forgeCiHeadStates)
      .set({ dueAt: new Date(0) })
      .where(eq(forgeCiHeadStates.accountId, due.accountId));
    const pooled = withDispatchCollection(
      drizzle({ client: env.pool(4), relations: appRelations }),
    );
    const job = createForgeCiHeadJob(pooled);
    await holdOpen(
      async (tx) => {
        await tx
          .select({ id: tasks.id })
          .from(tasks)
          .where(eq(tasks.id, parked.taskId))
          .for("update");
      },
      async () => {
        const claimed = await job.claim(pooled, { limit: 1 });
        expect(claimed.map((row) => row.accountId)).toEqual([due.accountId]);
        const sweep = job.wakeSweep();
        expect(sweep).not.toBeNull();
        // The sweep's handoff publication waits on the owner task's lock.
        let waiting = 0;
        for (let poll = 0; poll < 1000 && waiting === 0; poll++) {
          const [row] = await env.readCommitted<{ n: number }>(
            `SELECT count(*)::int AS n FROM pg_stat_activity
             WHERE datname = current_database() AND wait_event_type = 'Lock'`,
          );
          waiting = row?.n ?? 0;
        }
        expect(waiting).toBeGreaterThan(0);
        expect(job.wakeSweep()).toBe(sweep);
      },
    );
    await job.wakeSweep();
    expect(await headDueAt(parked.accountId)).toBeInstanceOf(Date);
    expect((await readHandoff(parked.taskId))?.ciOutcomeHandoff).toEqual({
      headSha,
      stage: "preparing",
    });
  });

  it.each([false, true])(
    "serializes CI demand behind expired head replacement (pending attempt: %s)",
    async (withPendingAttempt) => {
      const fixture = await seedPreparing();
      const now = new Date();
      const attempt = {
        attemptId: crypto.randomUUID(),
        taskId: fixture.taskId,
        projectId: fixture.projectId,
      };
      if (withPendingAttempt) {
        // Exercise an actual live attempt on the replacement path.
        const resultId = crypto.randomUUID();
        const owner = { taskId: fixture.taskId, projectId: fixture.projectId };
        await seeder.db.transaction(async (tx) => {
          await tx.insert(taskResults).values({ ...owner, id: resultId, cycle: 1, number: 1 });
          await tx.insert(resultAttempts).values({
            ...owner,
            id: attempt.attemptId,
            resultId,
            cycle: 1,
            attemptNumber: 1,
            commandId: attempt.attemptId,
            summary: "Head to retain",
            requestHash: "0".repeat(64),
            validationRequired: false,
          });
          await tx.insert(resultItems).values({
            id: crypto.randomUUID(),
            projectId: fixture.projectId,
            attemptId: attempt.attemptId,
            position: 0,
            registeredType: "repository_snapshot",
            role: "primary",
            title: "Snapshot",
            snapshotSourceTaskId: fixture.taskId,
            displayMetadata: {},
            snapshotHeadSha: headSha,
            snapshotProvider: "github",
            snapshotBranch: "b1",
          });
          await tx
            .update(taskResults)
            .set({ currentAttemptId: attempt.attemptId })
            .where(eq(taskResults.id, resultId));
        });
      }
      const [head] = await seeder.db
        .update(forgeCiHeadStates)
        .set({
          createdAt: new Date(now.getTime() - 24 * 3600_000),
          pendingAttempts: withPendingAttempt ? [attempt] : [],
        })
        .where(eq(forgeCiHeadStates.accountId, fixture.accountId))
        .returning();
      const entry = TASKLESS_EXPIRY_TABLES.find(
        (entry) => getTableName(entry.table) === "forge_ci_head_states",
      );
      if (!head || !entry?.handler) throw new Error("CI expiry handler missing");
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
              if (candidate.keys[0] === head.id) {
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
        expect(await env.waitUntilBlocked(reader, { operation: merge })).toContain(writer.pid);
      } finally {
        commit.release();
        await results;
      }
      expect((await expiry).byTable.forge_ci_head_states).toBe(1);
      await merge;
      const [recreated] = await seeder.db
        .select()
        .from(forgeCiHeadStates)
        .where(eq(forgeCiHeadStates.accountId, fixture.accountId));
      expect(recreated?.id).not.toBe(head.id);
      expect(recreated).toMatchObject({
        generation: 0,
        observationRevision: 1,
        pendingAttempts: withPendingAttempt ? [attempt] : [],
      });
      expect(recreated?.dueAt).toBeInstanceOf(Date);
    },
  );

  it("keeps the CI head behind a producer that passed its conflict-no-op insert", async () => {
    const fixture = await seedPreparing();
    const now = new Date();
    const [head] = await seeder.db
      .update(forgeCiHeadStates)
      .set({ createdAt: new Date(now.getTime() - 24 * 3600_000) })
      .where(eq(forgeCiHeadStates.accountId, fixture.accountId))
      .returning();
    if (!head) throw new Error("CI head missing");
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
      const expiry = runTasklessExpiry(reader.db, { tables: ["forge_ci_head_states"], now });
      const finished = Promise.allSettled([producer, expiry]);
      try {
        expect(await env.waitUntilBlocked(reader, { operation: expiry })).toContain(writer.pid);
      } finally {
        await holder.query("COMMIT");
        await finished;
      }
      await producer;
      expect(await expiry).toMatchObject({ deleted: 1 });
    } finally {
      await holder.query("ROLLBACK");
      await producerDone;
      await holder.end();
    }
  });

  it("publishes the expired CI head for an open reader in a different project", async () => {
    const fixture = await seedPreparing();
    const peer = await scaffoldTask(seeder.db, {
      accountId: fixture.accountId,
      userId: fixture.userId,
      withWorker: false,
      coordinatorState: "idle",
    });
    expect(peer.projectId).not.toBe(fixture.projectId);
    await parkReviewDormantFixture(seeder.db, peer.taskId);
    // Both scalar projects independently bind the same immutable repository.
    await seeder.db
      .update(projects)
      .set({
        forgeRepoId: sql`(SELECT forge_repo_id FROM projects WHERE id=${fixture.projectId})`,
      })
      .where(eq(projects.id, peer.projectId));
    const [artifact] = await seeder.db
      .select()
      .from(artifacts)
      .where(eq(artifacts.id, `handoff-${fixture.taskId}`));
    if (!artifact) throw new Error("shared CI artifact missing");
    await seeder.db.insert(artifacts).values({
      id: `handoff-${peer.taskId}`,
      projectId: peer.projectId,
      taskId: peer.taskId,
      agentId: peer.coordinator.id,
      type: "pr",
      title: "Peer project PR",
      prNumber: artifact.prNumber,
      refData: artifact.refData,
    });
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
    expect(
      await runTasklessExpiry(writer.db, { tables: ["forge_ci_head_states"], now }),
    ).toMatchObject({ deleted: 1 });
    expect(await peerChanges()).toHaveLength(before.length + 1);
    expect((await readHandoff(peer.taskId))?.ciOutcomeHandoff).toBeNull();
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
  const setPlaceable = (runtimeIds: string[], placeable: boolean) =>
    Promise.all(
      runtimeIds.map((id) =>
        session.db
          .update(runtimes)
          .set({ status: placeable ? "idle" : "disconnected" })
          .where(eq(runtimes.id, id)),
      ),
    );
  function expectBounded(
    backlog: Awaited<ReturnType<typeof work>>,
    none: Awaited<ReturnType<typeof work>>,
  ) {
    // The wake sweep must not read the unrelated backlog. ModifyTable also
    // counts buffer activity from index/heap writes, which is not scan cost.
    const bounded =
      backlog.scanBuffers <= none.scanBuffers + 8 && backlog.headRows <= none.headRows + 8;
    const observed = (root: PlanNode) =>
      nodes(root)
        .filter((node) => node["Relation Name"] && node["Actual Loops"] > 0)
        .map((node) =>
          [
            node["Relation Name"],
            node["Node Type"],
            node["Index Name"],
            `rows=${node["Actual Rows"]}`,
            `removed=${node["Rows Removed by Filter"] ?? 0}`,
            `loops=${node["Actual Loops"]}`,
            `blocks=${node["Shared Hit Blocks"] + node["Shared Read Blocks"]}`,
          ]
            .filter(Boolean)
            .join(" "),
        )
        .join("\n");
    const detail = bounded
      ? undefined
      : `Unparked:\n${observed(none.plan)}\nParked:\n${observed(backlog.plan)}`;
    expect(backlog.scanBuffers, detail).toBeLessThanOrEqual(none.scanBuffers + 8);
    expect(backlog.headRows, detail).toBeLessThanOrEqual(none.headRows + 8);
  }

  it("an unplaceable account's parked backlog adds at most 8 pages to the wake sweep", async () => {
    const sweep = () => work(wakePlaceableParkedCiHeadsSql());
    const unplaceable = await seedHeadAccount(false);
    const backlogHeads = eq(forgeCiHeadStates.accountId, unplaceable.accountId);
    const runtimeIds: string[] = [];
    for (let index = 0; index < 4; index++) {
      const account = await seedHeadAccount(true);
      if (!account.runtimeId) throw new Error("placeable runtime missing");
      runtimeIds.push(account.runtimeId);
      await park(eq(forgeCiHeadStates.id, account.headId));
    }
    await session.query("ANALYZE forge_ci_head_states");
    const empty = await sweep();
    expect(empty.headRows).toBeGreaterThanOrEqual(4);
    // Reclaim the empty sweep's rolled-back updates before introducing the backlog.
    await session.query("VACUUM (INDEX_CLEANUP ON) forge_ci_head_states");
    // The account's 770 heads as runs leave them: overdue, then settled, then parked.
    await cloneHead(unplaceable.headId, 769);
    await session.db
      .update(forgeCiHeadStates)
      .set({ dueAt: new Date(Date.now() - 3600_000) })
      .where(backlogHeads);
    await session.db
      .update(forgeCiHeadStates)
      .set({ dueAt: null, runtimeUnplaceableSince: null })
      .where(backlogHeads);
    // Start the comparison without dead versions from the overdue fixture stage.
    await session.query("VACUUM (INDEX_CLEANUP ON) forge_ci_head_states");
    await setPlaceable(runtimeIds, false);
    const unparkedAsleep = await sweep();
    await setPlaceable(runtimeIds, true);
    // Both active samples probe and update the same rows, including each head's
    // artifact and task; only the unrelated account's heads become parked.
    const unparked = await sweep();
    // Clear the rolled-back sample's dead row/index versions before parking.
    // Do not vacuum the parked backlog: its fresh index entries are the witness.
    await session.query("VACUUM (INDEX_CLEANUP ON) forge_ci_head_states");
    await park(backlogHeads);
    const parked = await sweep();
    expectBounded(parked, unparked);
    // No parked backlog row is read: the sweep scans what it scans on an empty table.
    expect(parked.headRows).toBe(empty.headRows);
    const lookup = nodes(parked.plan).find(
      (node) =>
        node["Index Name"] === "forge_ci_head_states_parked_idx" && node["Actual Loops"] > 0,
    );
    expect(lookup?.["Index Cond"]).toContain("account_id >= ready.account_id");
    expect(lookup?.["Index Cond"]).toContain("account_id <= ready.account_id");
    expect(lookup?.["Actual Loops"]).toBe(4);
    expect(lookup?.["Actual Rows"]).toBe(1);
    expect(lookup?.["Rows Removed by Filter"] ?? 0).toBe(0);
    const updateRead = nodes(parked.plan).find(
      (node) =>
        node["Node Type"] === "Tid Scan" && node["Relation Name"] === "forge_ci_head_states",
    );
    expect(updateRead?.["Actual Rows"]).toBe(4);
    await setPlaceable(runtimeIds, false);
    expectBounded(await sweep(), unparkedAsleep);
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
    await session.query("ANALYZE forge_ci_head_states");
    const claim = () =>
      work(
        // No injected `now`: the compiled statement production claims with.
        forgeCiHeadDueClaim().query(session.db, {
          limit: 4,
          leaseMs: FORGE_CI_LEASE_MS,
          at: new Date(),
        }),
      );
    const overdue = await claim();
    await park(eq(forgeCiHeadStates.accountId, backlog.accountId));
    const parked = await claim();
    expect(parked.buffers).toBeLessThanOrEqual(overdue.buffers);
    expect(parked.headRows).toBeLessThanOrEqual(overdue.headRows);
  });
});
