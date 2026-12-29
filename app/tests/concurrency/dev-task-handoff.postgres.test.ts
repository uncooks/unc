import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { removalPending } from "@/server/engine/agent-data-removal";
import { FOLLOWUP_REMOVAL_WAIT_CODE } from "@/server/engine/agent-data-removal-state";
import { mockFixtureGitProbe } from "../helpers/verified-git-execution";
import { repositoryDeletionOwner } from "@/server/engine/repository-deletion";
import { insertFixtureCredential } from "../helpers/fixture-authority";
import { taskHeavySlicesRouter } from "@/server/trpc/routers/task-heavy-slices";

import { describeDbError } from "@/server/db/error";

import { confirmTestAgentDataRemoval, connectTestRuntime } from "../helpers/runtime-fixtures";
import { memberRouter } from "@/server/trpc/routers/member";

import { ulid } from "ulid";

import { projectRouter } from "@/server/trpc/routers/project";

import type { TRPCContext } from "@/server/trpc/init";

import { claimTaskCloseTransition } from "@/server/engine/close-transition";

import { createHandoffReturnJob, materializeHandoffNotices } from "@/server/engine/handoff-notices";

import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";

import { executeDueWorkItem } from "@/server/scheduler/due-work";

import { randomUUID } from "node:crypto";

import { consumeDeliveredInput } from "@/server/engine/pending-input-outbox";

import { lockCanvasTaskInTransaction } from "@/server/integrations/slack/canvas-lock";

import { lockRuntimeCapacity } from "@/server/task-state/runtime-capacity";

import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";

import { and, eq, sql } from "drizzle-orm";

import { prelockHandoffReadAuthority } from "@/server/mcp/tools/read";

import { withRuntimeMcpMaterializationFence } from "@/server/mcp/mutation-authority";
import { sessionAuthority } from "@/server/runtime/session-authority";

import {
  agents,
  taskChannels,
  integrationOutbox,
  projectLinks,
  projects,
  tasks,
  events,
  taskHandoffs,
  pendingAgentInputs,
  pendingInputCancellations,
  taskFollowupCycleOwners,
  taskEffects,
  members,
  users,
  runtimes,
} from "@/server/db/schema";

import { dispatchHandoffReturn } from "@/server/engine/handoff-return";

import { admitHandoffReturn } from "@/server/engine/handoff-result";

import { resolveTaskState } from "@/server/task-state/resolve";

import { seedDevTaskHandoff } from "@/server/e2e/dev-task-handoff-seed";

import { scaffoldHandoffReturn, closeHandoffFixtureTask } from "../helpers/handoff-return";

import { installLegacyTaskStatusPreset } from "../helpers/task-state-preset";

import { scaffoldDevTaskHandoff } from "../helpers/dev-task";

import {
  fixtureOutboundControls,
  registerFixtureOutboundProvider,
} from "../helpers/fixture-provider-outbound";

import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

import { countCommitted } from "../helpers/postgres-task-state";

import { deadlockCount } from "../helpers/postgres-lock-probes";

import { sendRuntimeCommand } from "@/server/runtime/commands";
import * as runtimeCommands from "@/server/runtime/commands";

checkedSpyOn(runtimeCommands, "sendRuntimeCommand").mockImplementation(acceptRuntimeCommand);

import { dispatchPendingInputsForAgent } from "@/server/engine/delivery";

function browserContext(db: TRPCContext["db"], userId: string): TRPCContext {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "handoff-test",
        userId,
        expiresAt: new Date(Date.now() + 60000),
        token: "handoff-test",
        createdAt: now,
        updatedAt: now,
      },
      user: {
        id: userId,
        name: "Reader",
        email: `${userId}@example.test`,
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

const CONNECTION_ID = "dev-task-handoff-connection";
const assessment = vi.hoisted(() => ({
  log: [] as string[],
}));
vi.mock("@/server/runtime/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/connection")>();
  const { currentRuntimeConnectionMock } = await import("../helpers/runtime-connection-mocks");
  return currentRuntimeConnectionMock(actual, {
    isRuntimeConnected: vi.fn(() => true),
    runtimeHasCapability: vi.fn(() => true),
    authorityForRuntime: vi.fn((runtimeId: string) =>
      sessionAuthority(runtimeId, CONNECTION_ID, 1),
    ),
  });
});
vi.mock("@/server/runtime/commands", { spy: true });
describePostgres("development handoff: authority fences on existing records", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let actor: PostgresSession;
  let other: PostgresSession;
  let remover: PostgresSession;
  beforeAll(async () => {
    env = await createPostgresTestEnv({
      label: "dev-task-handoff",
      schema: { kind: "app" },
    });
    seed = await env.session("handoff seed");
    actor = await env.session("handoff actor", {
      onQuery: (query) => {
        assessment.log.push(query);
      },
    });
    other = await env.session("second handoff actor");
    remover = await env.session("unlink");
  }, 180_000);
  afterAll(async () => {
    await env.destroy();
  });
  beforeEach(() => {
    assessment.log.length = 0;
  });

  it("rename retries an admission fence and records a handoff committed before the rename", async () => {
    const f = await scaffoldDevTaskHandoff(seed.db);
    const retried = barrier();
    let attempts = 0;
    const renamer = await env.session("history rename retry", {
      onQuery: (query) => {
        if (
          query.includes('from "projects"') &&
          query.includes("for update nowait") &&
          ++attempts === 2
        )
          retried.release();
      },
    });
    await other.query("BEGIN");
    await other.query("SELECT id FROM projects WHERE id = $1 FOR KEY SHARE", [f.target.projectId]);
    const slug = `rename-${ulid().toLowerCase()}`;
    const renamed = projectRouter
      .createCaller(browserContext(renamer.db, f.source.userId))
      .update({ id: f.target.projectId, slug });
    const settled = Promise.allSettled([renamed]);
    try {
      await Promise.race([
        retried.wait,
        renamed.then(() => {
          throw new Error("rename passed held admission fence");
        }),
      ]);
      const made = await seedDevTaskHandoff(
        actor.db,
        f.session,
        input(f, "admitted-before-rename"),
      );
      await other.query("COMMIT");
      await renamed;
      expect(attempts).toBeGreaterThanOrEqual(2);
      const [saved] = await env.readCommitted<{
        target_label_history: {
          projectId: string;
          projectSlug: string;
          validUntil: string | null;
        }[];
      }>("SELECT target_label_history FROM task_handoffs WHERE target_task_identity = $1", [
        made.taskId,
      ]);
      expect(saved?.target_label_history.map((label) => label.projectSlug)).toEqual([
        f.target.projectSlug,
        slug,
      ]);
      expect(
        saved?.target_label_history.every((label) => label.projectId === f.target.projectId),
      ).toBe(true);
      expect(saved?.target_label_history[0]?.validUntil).not.toBeNull();
      expect(saved?.target_label_history[1]?.validUntil).toBeNull();
    } finally {
      await other.query("ROLLBACK");
      await settled;
      await renamer.end();
    }
  });

  it("exhausted rename contention reports conflict without changing label history", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await other.query("BEGIN");
    await other.query("SELECT id FROM projects WHERE id = $1 FOR KEY SHARE", [f.target.projectId]);
    try {
      await expect(
        projectRouter.createCaller(browserContext(remover.db, f.source.userId)).update({
          id: f.target.projectId,
          slug: `busy-${ulid().toLowerCase()}`,
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        message: "busy, try again",
      });
      const [saved] = await env.readCommitted<{
        slug: string;
        target_label_history: { validUntil: string | null }[];
      }>(
        "SELECT p.slug, h.target_label_history FROM projects p JOIN task_handoffs h ON h.target_project_identity = p.id WHERE h.id = $1",
        [f.handoff.id],
      );
      expect(saved?.slug).toBe(f.target.projectSlug);
      expect(saved?.target_label_history).toHaveLength(1);
      expect(saved?.target_label_history[0]?.validUntil).toBeNull();
    } finally {
      await other.query("ROLLBACK");
    }
  });

  it("deletion retries a busy settled handoff history without changing consumption", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    const consumedAt = new Date();
    await seed.db
      .update(taskHandoffs)
      .set({ returnState: "consumed", consumedAt })
      .where(eq(taskHandoffs.id, f.handoff.id));
    const retried = barrier();
    let attempts = 0;
    const deleter = await env.session("history deletion retry", {
      onQuery: (query) => {
        if (
          query.includes('from "task_handoffs"') &&
          query.includes("for update nowait") &&
          ++attempts === 2
        )
          retried.release();
      },
    });
    await other.query("BEGIN");
    await other.query("SELECT id FROM task_handoffs WHERE id = $1 FOR UPDATE", [f.handoff.id]);
    const deletion = createRemoteDeletion(deleter.db, repositoryDeletionOwner(deleter.db)).remove({
      target: { kind: "project", accountId: f.source.accountId, projectId: f.target.projectId },
      actorUserId: f.source.userId,
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    });
    const settled = Promise.allSettled([deletion]);
    try {
      await Promise.race([
        retried.wait,
        deletion.then(() => {
          throw new Error("deletion passed held history row");
        }),
      ]);
      await other.query("COMMIT");
      await deletion;
      const [saved] = await env.readCommitted<{
        return_state: string;
        consumed_at: Date;
        target_label_history: { validUntil: string | null }[];
      }>(
        "SELECT return_state, consumed_at, target_label_history FROM task_handoffs WHERE id = $1",
        [f.handoff.id],
      );
      expect(saved?.return_state).toBe("consumed");
      expect(saved?.consumed_at).toEqual(consumedAt);
      expect(saved?.target_label_history[0]?.validUntil).not.toBeNull();
      expect(attempts).toBeGreaterThanOrEqual(2);
    } finally {
      await other.query("ROLLBACK");
      await settled;
      await deleter.end();
    }
  });

  it.each(["failure", "unlink", "member removal", "target deletion"] as const)(
    "winning %s withdraws a claimed return before a blocked late receipt",
    async (winner) => {
      const f = await scaffoldHandoffReturn(seed.db);
      await dispatchHandoffReturn(seed.db, f.handoff.id);
      const [pending] = await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id));
      if (!pending) throw new Error("return input missing");
      const deliveryAttemptId = randomUUID();
      const spawnIncarnationId = randomUUID();
      await seed.db
        .update(agents)
        .set({ turnIncarnationId: spawnIncarnationId })
        .where(eq(agents.id, f.source.coordinator.id));
      await seed.db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId,
          sentSpawnIncarnationId: spawnIncarnationId,
        })
        .where(eq(pendingAgentInputs.id, pending.id));
      await seed.db
        .update(members)
        .set({ role: "owner" })
        .where(
          and(eq(members.organizationId, f.source.accountId), eq(members.userId, f.source.userId)),
        );
      const adminId = ulid();
      await seed.db
        .insert(users)
        .values({ id: adminId, name: "Admin", email: `${adminId}@handoff.test` });
      await seed.db.insert(members).values({
        id: ulid(),
        organizationId: f.source.accountId,
        userId: adminId,
        role: "owner",
        createdAt: new Date(),
      });
      const [membership] = await seed.db
        .select()
        .from(members)
        .where(
          and(eq(members.organizationId, f.source.accountId), eq(members.userId, f.source.userId)),
        );
      if (!membership) throw new Error("membership missing");
      if (winner === "member removal")
        await seed.db.update(members).set({ role: "member" }).where(eq(members.id, membership.id));
      const entered = barrier();
      const release = barrier();
      const held = other.db.transaction(async (tx) => {
        await tx
          .select({ id: taskHandoffs.id })
          .from(taskHandoffs)
          .where(eq(taskHandoffs.id, f.handoff.id))
          .for("update");
        entered.release();
        await release.wait;
      });
      await entered.wait;
      const state = await resolveTaskState(seed.db, f.source.taskId);
      if (!state) throw new Error("source state missing");
      const winning =
        winner === "failure"
          ? claimTaskCloseTransition(remover.db, f.source.taskId, {
              status: "failed",
              cause: "runtime",
              commandId: `pg-failed-before-receipt:${randomUUID()}`,
              ingress: "browser",
              expectedRevision: state.revision,
              eagerDevNotification: false,
            })
          : winner === "member removal"
            ? memberRouter
                .createCaller(browserContext(remover.db, adminId))
                .remove({ accountId: f.source.accountId, memberId: membership.id })
            : winner === "target deletion"
              ? createRemoteDeletion(remover.db, repositoryDeletionOwner(remover.db)).remove({
                  target: {
                    kind: "project",
                    accountId: f.source.accountId,
                    projectId: f.target.projectId,
                  },
                  actorUserId: f.source.userId,
                  forceAbandonSlackCanvases: false,
                  forceAbandonSlackTokens: false,
                })
              : projectRouter.createCaller(browserContext(remover.db, f.source.userId)).removeLink({
                  projectId: f.source.projectId,
                  targetProjectId: f.target.projectId,
                });
      const winningDone = Promise.allSettled([winning]);
      let receipt: Promise<boolean> | undefined;
      let receiptDone: Promise<PromiseSettledResult<boolean>[]> | undefined;
      try {
        await env.waitUntilBlocked(remover, { operation: winning });
        receipt = consumeDeliveredInput(actor.db, {
          agentId: f.source.coordinator.id,
          executionGeneration: 0,
          spawnIncarnationId,
          deliveryAttemptId,
        });
        receiptDone = Promise.allSettled([receipt]);
        await env.waitUntilBlocked(actor, { operation: receipt });
      } finally {
        release.release();
      }
      await held;
      const outcome = (await winningDone)[0];
      if (outcome.status === "rejected") throw outcome.reason;
      expect((await receiptDone)[0]).toEqual({ status: "fulfilled", value: false });
      expect(
        (await seed.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0]
          ?.removedAt,
      ).toBeInstanceOf(Date);
      expect(
        (await seed.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
      ).toMatchObject({
        returnState: "exempted",
        coordinatorExemption:
          winner === "failure"
            ? "source_failed"
            : winner === "unlink"
              ? "project_link_removed"
              : winner === "member removal"
                ? "principal_ineligible"
                : "target_deleted",
        consumedAt: null,
        coordinatorNextAttemptAt: null,
      });
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.id, pending.id)),
      ).toHaveLength(0);
      if (winner === "member removal") {
        expect(
          await seed.db.select().from(members).where(eq(members.id, membership.id)),
        ).toHaveLength(0);
        expect(
          (await seed.db.select().from(runtimes).where(eq(runtimes.id, f.runtimeId)))[0]?.status,
        ).toBe("connected");
      }
      if (winner === "target deletion") {
        expect(
          (await seed.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
        ).toMatchObject({
          targetTaskId: null,
          targetProjectId: null,
          tombstoneState: "target_deleted",
        });
      }
      await dispatchHandoffReturn(seed.db, f.handoff.id);
      await materializeHandoffNotices(seed.db, f.handoff.id);
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.handoff.id)),
      ).toHaveLength(0);
      if (winner === "member removal" || winner === "target deletion") {
        const transcript = await seed.db
          .select()
          .from(events)
          .where(
            and(
              eq(events.taskId, f.source.taskId),
              eq(
                events.dedupeKey,
                `${f.handoff.id}:return:exempt:${winner === "member removal" ? "principal_ineligible" : "target_deleted"}`,
              ),
            ),
          );
        expect(transcript).toHaveLength(1);
        expect(JSON.stringify(transcript[0]?.payload)).toContain(
          winner === "target deletion"
            ? "Result withheld: target deleted"
            : "Result withheld: execution principal is no longer authorized",
        );
        expect(JSON.stringify(transcript[0]?.payload)).not.toContain("Build the feature");
      }
      expect(
        await seed.db
          .select()
          .from(pendingInputCancellations)
          .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId)),
      ).toMatchObject([
        { agentId: f.source.coordinator.id, runtimeId: f.runtimeId, spawnIncarnationId },
      ]);
    },
  );
  it.each([false, true])(
    "retries a fresh artifact snapshot after concurrent source change (unlink=%s)",
    async (unlink) => {
      const f = await scaffoldDevTaskHandoff(seed.db);
      const created = await create(f);
      const targetId = created.taskId;
      const sourceSnapshot = barrier();
      const writerCommitted = barrier();
      const errors: (string | undefined)[] = [];
      const transaction = actor.db.transaction.bind(actor.db);
      let attempts = 0;
      const wrapped = vi.spyOn(actor.db, "transaction").mockImplementation((callback, options) => {
        if (options?.isolationLevel !== "repeatable read") return transaction(callback, options);
        return transaction(async (tx) => {
          attempts++;
          if (attempts === 1) {
            await tx.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, f.source.taskId));
            sourceSnapshot.release();
            await writerCommitted.wait;
          }
          try {
            return await callback(tx);
          } catch (error) {
            errors.push(describeDbError(error)?.code);
            throw error;
          }
        }, options);
      });
      try {
        const caller = taskHeavySlicesRouter.createCaller(
          browserContext(actor.db, f.source.userId),
        );
        const reading = caller.artifactSlice({ projectId: f.target.projectId, taskId: targetId });
        await sourceSnapshot.wait;
        await other.db.transaction(async (tx) => {
          await tx
            .update(tasks)
            .set({
              title: "Current handoff source",
              cardChangeSeq: sql`${tasks.cardChangeSeq} + 1`,
            })
            .where(eq(tasks.id, f.source.taskId));
          await tx
            .update(tasks)
            .set({ cardChangeSeq: sql`${tasks.cardChangeSeq} + 1` })
            .where(eq(tasks.id, targetId));
          if (unlink)
            await tx
              .delete(projectLinks)
              .where(
                and(
                  eq(projectLinks.sourceProjectId, f.source.projectId),
                  eq(projectLinks.targetProjectId, f.target.projectId),
                ),
              );
        });
        writerCommitted.release();
        const result = await reading;
        expect(errors).toEqual(["40001"]);
        expect(attempts).toBe(2);
        const [target] = await seed.db
          .select({ version: tasks.cardChangeSeq })
          .from(tasks)
          .where(eq(tasks.id, targetId));
        expect(result.viewVersion).toBe(target?.version);
        const sources = result.artifacts.filter(
          (artifact) => artifact.refData.handoff_direction === "source",
        );
        if (unlink) expect(sources).toEqual([]);
        else {
          expect(sources).toHaveLength(1);
          expect(sources[0]).toMatchObject({
            title: "Source: Current handoff source",
            refData: { target_task_id: f.source.taskId, target_project_id: f.source.projectId },
          });
        }
        expect(
          wrapped.mock.calls.filter(([, options]) => options?.isolationLevel === "repeatable read"),
        ).toHaveLength(2);
      } finally {
        writerCommitted.release();
        wrapped.mockRestore();
      }
    },
  );

  type Fixture = Awaited<ReturnType<typeof scaffoldDevTaskHandoff>>;
  function input(f: Fixture, key = "brief-1") {
    return {
      target_project_id: f.target.projectId,
      workflow_id: f.target.workflowId,
      idempotency_key: key,
      title: "Post-commit assessment",
      brief: "brief",
    };
  }
  function create(f: Fixture) {
    return seedDevTaskHandoff(seed.db, f.session, input(f), { dispatch: true });
  }
  async function read(f: Fixture, beforeRead?: () => Promise<void>) {
    const [handoff] = await actor.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.sourceTaskIdentity, f.source.taskId));
    if (!handoff) throw new Error("read requires a handoff");
    return withRuntimeMcpMaterializationFence(
      actor.db,
      f.session,
      "read",
      async (tx) => {
        const [task] = await tx
          .select({ title: tasks.title })
          .from(tasks)
          .where(eq(tasks.id, handoff.targetTaskIdentity))
          .limit(1);
        return task?.title;
      },
      {
        beforeTaskLock: async (tx) => {
          await prelockHandoffReadAuthority(tx, f.session, {
            kind: "task",
            projectSlug: f.target.projectSlug,
            taskNumber: handoff.targetNumber,
          });
          await beforeRead?.();
        },
      },
    );
  }
  /** Routes the source's notices to a network-free postable provider. */
  async function useFixtureOutboundSource(f: Fixture) {
    registerFixtureOutboundProvider();
    fixtureOutboundControls.reset();
    const keyId = randomUUID();
    await insertFixtureCredential(seed.db, {
      id: keyId,
      projectId: f.source.projectId,
      label: "Notices",
    });
    await seed.db
      .update(taskChannels)
      .set({
        provider: "fixture-outbound",
        kind: "plain",
        coordinates: { connectionKey: keyId, conversation: "plain" },
        result: true,
      })
      .where(eq(taskChannels.taskId, f.source.taskId));
  }

  async function unlinkWithOwnerLock(
    f: Fixture,
    entered: ReturnType<typeof barrier>,
    release: ReturnType<typeof barrier>,
  ) {
    await remover.db.transaction(async (tx) => {
      await tx.delete(projectLinks).where(eq(projectLinks.sourceProjectId, f.source.projectId));
      entered.release();
      await release.wait;
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.source.taskId))
        .for("no key update");
    });
  }

  it("takes a return admission's handoff prelock before its task locks while an unlink holds the edge", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await dispatchHandoffReturn(seed.db, f.handoff.id);
    const [pending] = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.refId, f.handoff.id));
    if (!pending) throw new Error("return input missing");
    await seed.db
      .update(agents)
      .set({ state: "idle", pid: 4242, turnIncarnationId: randomUUID() })
      .where(eq(agents.id, f.source.coordinator.id));
    vi.mocked(sendRuntimeCommand).mockClear();
    // The real authority fence must name the same durable session as the socket mock.
    await connectTestRuntime(seed.db, f.runtimeId, {
      session: { runtimeId: f.runtimeId, connectionId: CONNECTION_ID, activeConnectionSeq: 1 },
    });
    const dispatcher = await env.session("return dispatcher");
    const before = await deadlockCount(env, [remover, dispatcher]);
    const entered = barrier();
    const release = barrier();
    // The unlink holds the edge, then takes the source task lock.
    const unlinkDone = Promise.allSettled([unlinkWithOwnerLock(f, entered, release)]);
    await entered.wait;
    const dispatch = dispatchPendingInputsForAgent(dispatcher.db, f.source.coordinator.id, {
      authority: sessionAuthority(f.runtimeId, CONNECTION_ID, 1),
    });
    const dispatchDone = Promise.allSettled([dispatch]);
    try {
      await env.waitUntilBlocked(dispatcher, { operation: dispatch });
    } finally {
      release.release();
    }
    expect((await unlinkDone)[0].status).toBe("fulfilled");
    expect((await dispatchDone)[0].status).toBe("fulfilled");
    expect(await deadlockCount(env, [remover, dispatcher])).toBe(before);
    // The refusal settles the return under the handoff settlement, before any send.
    const { calls, settledResults } = vi.mocked(sendRuntimeCommand).mock;
    expect(
      calls.filter(
        ([, command], index) =>
          command.type === "SendInput" && settledResults[index]?.type === "fulfilled",
      ),
    ).toEqual([]);
    expect(
      await seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.id, pending.id)),
    ).toHaveLength(0);
    expect(
      (await seed.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
    ).toMatchObject({ returnState: "exempted", coordinatorExemption: "project_link_removed" });
    await dispatcher.end();
  });

  it("unlink wins against a handoff read before any source-task lock", async () => {
    const f = await scaffoldDevTaskHandoff(seed.db);
    await create(f);
    const entered = barrier();
    const release = barrier();
    const unlink = unlinkWithOwnerLock(f, entered, release);
    const unlinkDone = Promise.allSettled([unlink]);
    await entered.wait;
    assessment.log.length = 0;
    const request = read(f);
    const done = Promise.allSettled([request]);
    try {
      await env.waitUntilBlocked(actor, { operation: request });
      expect(
        assessment.log.some((query) => /from "tasks"[\s\S]*for no key update/i.test(query)),
      ).toBe(false);
    } finally {
      release.release();
    }
    await unlinkDone;
    expect((await done)[0].status).toBe("rejected");
    await expect(request).rejects.toThrow("Ref not found: Requested ref");
    expect(
      await countCommitted(env, "task_handoffs", "source_task_identity = $1", [f.source.taskId]),
    ).toBe(1);
  });

  it("a handoff read wins its authority fence; unlink waits and a later read refuses", async () => {
    const f = await scaffoldDevTaskHandoff(seed.db);
    await create(f);
    const entered = barrier();
    const release = barrier();
    const request = read(f, async () => {
      entered.release();
      await release.wait;
    });
    const done = Promise.allSettled([request]);
    await entered.wait;
    const unlinkEntered = barrier();
    const unlinkRelease = barrier();
    unlinkRelease.release();
    const unlink = unlinkWithOwnerLock(f, unlinkEntered, unlinkRelease);
    const unlinkDone = Promise.allSettled([unlink]);
    try {
      await env.waitUntilBlocked(remover, { operation: unlink });
    } finally {
      release.release();
    }
    expect((await done)[0].status).toBe("fulfilled");
    await unlinkDone;
    await expect(read(f)).rejects.toThrow("Ref not found: Requested ref");
  });

  it("unlink wins the final notice-send fence without exposing target content", async () => {
    const f = await scaffoldDevTaskHandoff(seed.db);
    await useFixtureOutboundSource(f);
    const created = await create(f);
    const [handoff] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.targetTaskId, created.taskId));
    if (!handoff) throw new Error("handoff missing");
    await materializeHandoffNotices(seed.db, handoff.id);
    const job = createIntegrationOutboxDispatchJob(actor.db);
    const claimed = await job.claim(actor.db, { limit: 16 });
    const entered = barrier();
    const release = barrier();
    const unlink = unlinkWithOwnerLock(f, entered, release);
    const unlinkDone = Promise.allSettled([unlink]);
    await entered.wait;
    const send = Promise.all(claimed.map((row) => executeDueWorkItem(job, row)));
    const done = Promise.allSettled([send]);
    try {
      await env.waitUntilBlocked(actor, { operation: send });
    } finally {
      release.release();
    }
    await unlinkDone;
    await done;
    const ops = await seed.db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.taskId, f.source.taskId));
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ status: "failed", lastErrorCode: "destination_unauthorized" });
    expect(JSON.stringify(ops[0]?.payload)).not.toContain(input(f).title);
    expect(fixtureOutboundControls.calls).toHaveLength(0);
  });

  it("a committed terminal fact fences a claimed progress retry", async () => {
    const f = await scaffoldDevTaskHandoff(seed.db);
    await useFixtureOutboundSource(f);
    await connectTestRuntime(seed.db, f.runtimeId, {
      session: { runtimeId: f.runtimeId, connectionId: CONNECTION_ID, activeConnectionSeq: 1 },
    });
    await mockFixtureGitProbe();
    const created = await create(f);
    expect(created.started).toBe(true);
    const [handoff] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.targetTaskId, created.taskId));
    if (!handoff) throw new Error("handoff missing");
    await materializeHandoffNotices(seed.db, handoff.id);
    const job = createIntegrationOutboxDispatchJob(actor.db);
    const claimed = await job.claim(actor.db, { limit: 16 });
    await closeHandoffFixtureTask(other.db, created.taskId, "cancelled");
    for (const row of claimed) await executeDueWorkItem(job, row);
    await materializeHandoffNotices(seed.db, handoff.id);
    for (const row of await job.claim(actor.db, { limit: 16 })) await executeDueWorkItem(job, row);
    const ops = await seed.db
      .select()
      .from(integrationOutbox)
      .where(eq(integrationOutbox.taskId, f.source.taskId));
    expect(ops.find((row) => row.payload.notice?.kind === "handoff_started")?.status).toBe(
      "failed",
    );
    expect(ops.find((row) => row.payload.notice?.kind === "handoff_result_returned")?.status).toBe(
      "sent",
    );
    expect(fixtureOutboundControls.calls.map((row) => row.payload.notice?.kind)).toEqual([
      "handoff_result_returned",
    ]);
  });

  it("two independent returns to a closed source converge on one lifecycle owner and wake", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    const second = await seedDevTaskHandoff(seed.db, f.session, {
      ...input(f),
      idempotency_key: "second-return",
    });
    await installLegacyTaskStatusPreset(seed.db, second.taskId, "running");
    await closeHandoffFixtureTask(seed.db, second.taskId);
    await seed.db.transaction((tx) => admitHandoffReturn(tx, second.taskId));
    const [handoff2] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.targetTaskId, second.taskId));
    if (!handoff2) throw new Error("second handoff missing");
    await closeHandoffFixtureTask(seed.db, f.source.taskId);
    await confirmTestAgentDataRemoval(seed.db, f.runtimeId, f.source.coordinator.id);
    await Promise.all([
      dispatchHandoffReturn(actor.db, f.handoff.id),
      dispatchHandoffReturn(other.db, handoff2.id),
    ]);
    // Runtime/cleanup admission may defer a losing attempt; durable repair uses the same owner.
    await dispatchHandoffReturn(actor.db, f.handoff.id);
    await dispatchHandoffReturn(other.db, handoff2.id);
    const rows = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.sourceTaskIdentity, f.source.taskId));
    expect(
      rows.map((row) => row.returnState),
      JSON.stringify(rows.map((row) => row.coordinatorLastError)),
    ).toEqual(["enqueued", "enqueued"]);
    expect(
      new Set(rows.flatMap((row) => (row.reopenEventId ? [row.reopenEventId] : []))).size,
    ).toBe(1);
    expect(rows.some((row) => row.reopenEventId !== null)).toBe(true);
    const owners = await seed.db
      .select()
      .from(taskFollowupCycleOwners)
      .where(eq(taskFollowupCycleOwners.taskId, f.source.taskId));
    expect(owners).toHaveLength(1);
    const inputs = await seed.db
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.taskId, f.source.taskId));
    expect(inputs).toHaveLength(2);
    expect(new Set(inputs.map((row) => row.targetAgentId))).toEqual(new Set([owners[0]?.agentId]));
    const wakes = await seed.db
      .select()
      .from(taskEffects)
      .where(
        and(eq(taskEffects.taskId, f.source.taskId), eq(taskEffects.effectKind, "runtime_wake")),
      );
    expect(wakes).toHaveLength(1);
  });

  it("holds an offline return until removal confirmation then enqueues it once", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await seed.db
      .update(runtimes)
      .set({
        status: "disconnected",
        activeConnectionId: null,
        activeConnectionSeq: null,
        connectionLeaseAt: null,
      })
      .where(eq(runtimes.id, f.runtimeId));
    await closeHandoffFixtureTask(remover.db, f.source.taskId);

    const job = createHandoffReturnJob(actor.db);
    const handoff = async () =>
      (await seed.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0];
    const inputs = () =>
      seed.db.select().from(pendingAgentInputs).where(eq(pendingAgentInputs.refId, f.handoff.id));
    const removal = await removalPending(seed.db, f.runtimeId, f.source.coordinator.id);
    expect(removal?.scope).toBe("checkout");
    await dispatchHandoffReturn(actor.db, f.handoff.id);
    await dispatchHandoffReturn(other.db, f.handoff.id);
    const waiting = await handoff();
    expect(waiting).toMatchObject({
      returnState: "admitted",
      coordinatorLastError: FOLLOWUP_REMOVAL_WAIT_CODE,
      coordinatorAttempts: f.handoff.coordinatorAttempts,
      coordinatorClaimToken: null,
      pendingInputId: null,
      reopenEventId: null,
    });
    expect(await inputs()).toEqual([]);
    expect((await resolveTaskState(seed.db, f.source.taskId))?.phase).toBe("closed");

    await connectTestRuntime(seed.db, f.runtimeId, {
      session: { runtimeId: f.runtimeId, connectionId: CONNECTION_ID, activeConnectionSeq: 1 },
    });
    await confirmTestAgentDataRemoval(seed.db, f.runtimeId, f.source.coordinator.id);
    const woken = (await handoff())?.coordinatorNextAttemptAt;
    const deferred = waiting?.coordinatorNextAttemptAt;
    if (!woken || !deferred) throw new Error("Missing return deadline");
    expect(woken.getTime()).toBeLessThan(deferred.getTime());
    const claimed = (await job.claim(actor.db, { limit: 500, now: woken })).find(
      ({ id }) => id === f.handoff.id,
    );
    if (!claimed) throw new Error("Confirmed removal did not wake the return");
    await executeDueWorkItem(job, claimed);
    await dispatchHandoffReturn(other.db, f.handoff.id);
    const [queued] = await inputs();
    expect(await inputs()).toHaveLength(1);
    expect(queued?.payload).toContain(f.handoff.targetTitle);
    expect(await handoff()).toMatchObject({
      returnState: "enqueued",
      pendingInputId: queued?.id,
      coordinatorLastError: null,
    });
    expect((await resolveTaskState(seed.db, f.source.taskId))?.cycle).toBe(2);
  });

  it.each(["completed", "cancelled", "failed", "deleted"] as const)(
    "source %s wins before initial enqueue in an independent session",
    async (status) => {
      await closeWinningRace(status, false);
    },
  );
  it.each(["completed", "cancelled", "failed", "deleted"] as const)(
    "source %s wins after enqueue but before consumption in an independent session",
    async (status) => {
      await closeWinningRace(status, true);
    },
  );

  async function closeWinningRace(
    status: "completed" | "cancelled" | "failed" | "deleted",
    afterEnqueue: boolean,
  ) {
    const f = await scaffoldHandoffReturn(seed.db);
    if (afterEnqueue) await dispatchHandoffReturn(actor.db, f.handoff.id);
    const [before] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    const delivered = {
      agentId: f.source.coordinator.id,
      executionGeneration: 0,
      spawnIncarnationId: randomUUID(),
      deliveryAttemptId: randomUUID(),
    };
    if (afterEnqueue) {
      expect(before?.returnState).toBe("enqueued");
      await seed.db
        .update(pendingAgentInputs)
        .set({
          dispatchClaimedAt: new Date(),
          deliveryAttemptId: delivered.deliveryAttemptId,
          sentSpawnIncarnationId: delivered.spawnIncarnationId,
        })
        .where(eq(pendingAgentInputs.refId, f.handoff.id));
    }
    const holder = await env.session(`source close holder ${status}`);
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.source.taskId]);
    const close =
      status === "deleted"
        ? remover.db
            .delete(tasks)
            .where(eq(tasks.id, f.source.taskId))
            .then(() => undefined)
        : closeHandoffFixtureTask(remover.db, f.source.taskId, status);
    const closeDone = Promise.allSettled([close]);
    await env.waitUntilBlocked(remover, { operation: close });
    const returned = dispatchHandoffReturn(actor.db, f.handoff.id);
    const returnDone = Promise.allSettled([returned]);
    try {
      await env.waitUntilBlocked(actor, { operation: returned });
    } finally {
      await holder.query("COMMIT");
    }
    const closed = await closeDone;
    if (closed[0].status === "rejected") throw closed[0].reason;
    await returnDone;
    if (status === "completed")
      await confirmTestAgentDataRemoval(seed.db, f.runtimeId, f.source.coordinator.id);
    await dispatchHandoffReturn(actor.db, f.handoff.id);
    const [row] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    if (status === "completed") {
      expect(row?.returnState, row?.coordinatorLastError ?? "not enqueued").toBe("enqueued");
      expect(row?.reopenEventId).toBeTruthy();
      expect((await resolveTaskState(seed.db, f.source.taskId))?.cycle).toBe(2);
      expect(row?.pendingInputId).not.toBe(afterEnqueue ? before?.pendingInputId : null);
    } else {
      expect(row).toMatchObject({
        returnState: "exempted",
        coordinatorExemption:
          status === "deleted"
            ? "source_deleted"
            : status === "failed"
              ? "source_failed"
              : "source_cancelled",
      });
      expect(
        await seed.db
          .select()
          .from(pendingAgentInputs)
          .where(eq(pendingAgentInputs.refId, f.handoff.id)),
      ).toHaveLength(0);
    }
    if (afterEnqueue) {
      expect(row?.removedAt).not.toBeNull();
      expect(await consumeDeliveredInput(other.db, delivered)).toBe(false);
      if (status !== "deleted") {
        expect(
          await seed.db
            .select()
            .from(pendingInputCancellations)
            .where(eq(pendingInputCancellations.deliveryAttemptId, delivered.deliveryAttemptId)),
        ).toMatchObject([
          {
            agentId: delivered.agentId,
            runtimeId: f.runtimeId,
            spawnIncarnationId: delivered.spawnIncarnationId,
          },
        ]);
      }
    }
    const pendingInputId = row?.pendingInputId;
    await dispatchHandoffReturn(actor.db, f.handoff.id);
    expect(
      (await seed.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
    ).toMatchObject({ returnState: row?.returnState, pendingInputId });
    if (status === "deleted") expect(row?.tombstoneState).toBe("source_deleted");
    if (status !== "deleted") {
      const transcript = await seed.db
        .select()
        .from(events)
        .where(and(eq(events.taskId, f.source.taskId), eq(events.eventType, "SystemInput")));
      expect(JSON.stringify(transcript)).toContain("Build the feature");
    }
  }

  it("correlated consumption winning source close settles without a reopen or replacement", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await dispatchHandoffReturn(actor.db, f.handoff.id);
    const receipt = {
      agentId: f.source.coordinator.id,
      executionGeneration: 0,
      spawnIncarnationId: randomUUID(),
      deliveryAttemptId: randomUUID(),
    };
    await seed.db
      .update(agents)
      .set({ turnIncarnationId: receipt.spawnIncarnationId })
      .where(eq(agents.id, receipt.agentId));
    await seed.db
      .update(pendingAgentInputs)
      .set({
        dispatchClaimedAt: new Date(),
        deliveryAttemptId: receipt.deliveryAttemptId,
        sentSpawnIncarnationId: receipt.spawnIncarnationId,
      })
      .where(eq(pendingAgentInputs.refId, f.handoff.id));
    const holder = await env.session("consumption before source close");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.source.taskId]);
    const consumed = consumeDeliveredInput(actor.db, receipt);
    const consumedDone = Promise.allSettled([consumed]);
    let closed: Promise<void> | undefined;
    let closedDone: Promise<PromiseSettledResult<void>[]> | undefined;
    try {
      await env.waitUntilBlocked(actor, { operation: consumed });
      closed = closeHandoffFixtureTask(remover.db, f.source.taskId);
      closedDone = Promise.allSettled([closed]);
      await env.waitUntilBlocked(remover, { operation: closed });
    } finally {
      await holder.query("COMMIT");
    }
    const [consumption] = await consumedDone;
    if (consumption.status === "rejected") throw consumption.reason;
    expect(consumption.value).toBe(true);
    const [closure] = await closedDone;
    if (!closure) throw new Error("source close did not settle");
    if (closure.status === "rejected") throw closure.reason;
    expect(closure.status).toBe("fulfilled");
    await dispatchHandoffReturn(other.db, f.handoff.id);
    expect(await consumeDeliveredInput(actor.db, receipt)).toBe(false);
    expect(
      (await seed.db.select().from(taskHandoffs).where(eq(taskHandoffs.id, f.handoff.id)))[0],
    ).toMatchObject({
      returnState: "consumed",
      deliveryAttemptId: receipt.deliveryAttemptId,
      reopenEventId: null,
      coordinatorNextAttemptAt: null,
    });
    expect((await resolveTaskState(seed.db, f.source.taskId))?.phase).toBe("closed");
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id)),
    ).toHaveLength(0);
    expect(
      await seed.db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, f.source.taskId)),
    ).toHaveLength(0);
  });

  it("a second success-close after the one return reopen settles and never resurrects", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await closeHandoffFixtureTask(remover.db, f.source.taskId);
    await confirmTestAgentDataRemoval(seed.db, f.runtimeId, f.source.coordinator.id);
    await dispatchHandoffReturn(actor.db, f.handoff.id);
    const [initial] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    expect(initial?.reopenEventId, initial?.coordinatorLastError ?? "no reopen").toBeTruthy();
    await closeHandoffFixtureTask(remover.db, f.source.taskId);
    await Promise.all([
      dispatchHandoffReturn(actor.db, f.handoff.id),
      dispatchHandoffReturn(other.db, f.handoff.id),
    ]);
    await dispatchHandoffReturn(actor.db, f.handoff.id);
    const [settled] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    expect(settled).toMatchObject({
      returnState: "exempted",
      coordinatorExemption: "source_closed_again_before_consumption",
    });
    expect(
      await seed.db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, f.source.taskId)),
    ).toHaveLength(1);
    expect((await resolveTaskState(seed.db, f.source.taskId))?.phase).toBe("closed");
    const transcript = await seed.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.source.taskId), eq(events.eventType, "SystemInput")));
    expect(JSON.stringify(transcript)).toContain("source closed again before consumption");
    const notices = (await seed.db.select().from(integrationOutbox)).filter(
      (op) => op.payload.notice?.kind === "handoff_source_closed_again",
    );
    expect(notices).toHaveLength(1);
    expect(JSON.stringify(notices[0]?.payload)).not.toContain("Build the feature");
  });

  it("unlink wins the return authority fence without a source reopen or content transfer", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await closeHandoffFixtureTask(seed.db, f.source.taskId);
    const entered = barrier();
    const release = barrier();
    const unlink = unlinkWithOwnerLock(f, entered, release);
    const unlinkDone = Promise.allSettled([unlink]);
    await entered.wait;
    const returned = dispatchHandoffReturn(actor.db, f.handoff.id);
    const returnedDone = Promise.allSettled([returned]);
    try {
      await env.waitUntilBlocked(actor, { operation: returned });
    } finally {
      release.release();
    }
    await unlinkDone;
    await returnedDone;
    const [settled] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    expect(settled).toMatchObject({
      returnState: "exempted",
      coordinatorExemption: "project_link_removed",
      reopenEventId: null,
    });
    expect(
      await seed.db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, f.source.taskId)),
    ).toHaveLength(0);
    const transcript = await seed.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.source.taskId), eq(events.eventType, "SystemInput")));
    expect(JSON.stringify(transcript)).toContain("Result withheld: project link removed");
    expect(JSON.stringify(transcript)).not.toContain("Build the feature");
  });

  it("duplicate workers for one closed-source return enqueue and reopen only once", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await closeHandoffFixtureTask(seed.db, f.source.taskId);
    await confirmTestAgentDataRemoval(seed.db, f.runtimeId, f.source.coordinator.id);
    const holder = await env.session("duplicate return holder");
    await holder.query("BEGIN");
    await holder.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.source.taskId]);
    const first = dispatchHandoffReturn(actor.db, f.handoff.id);
    const done = Promise.allSettled([first]);
    try {
      await env.waitUntilBlocked(actor, { operation: first });
      await dispatchHandoffReturn(other.db, f.handoff.id);
    } finally {
      await holder.query("COMMIT");
    }
    await done;
    await dispatchHandoffReturn(other.db, f.handoff.id);
    const [row] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    expect(row?.returnState, row?.coordinatorLastError ?? "return not enqueued").toBe("enqueued");
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id)),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(taskFollowupCycleOwners)
        .where(eq(taskFollowupCycleOwners.taskId, f.source.taskId)),
    ).toHaveLength(1);
    expect(
      await seed.db
        .select()
        .from(taskEffects)
        .where(
          and(eq(taskEffects.taskId, f.source.taskId), eq(taskEffects.effectKind, "runtime_wake")),
        ),
    ).toHaveLength(1);
  });

  it("member removal wins the Canvas/runtime authority prefix before a return reopen", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await closeHandoffFixtureTask(seed.db, f.source.taskId);
    await confirmTestAgentDataRemoval(seed.db, f.runtimeId, f.source.coordinator.id);
    const entered = barrier();
    const release = barrier();
    const revoked = remover.db.transaction(async (tx) => {
      await lockCanvasTaskInTransaction(tx, f.source.taskId);
      await lockRuntimeCapacity(tx, f.runtimeId);
      entered.release();
      await release.wait;
      await tx
        .select({ id: members.id })
        .from(members)
        .where(
          and(eq(members.organizationId, f.source.accountId), eq(members.userId, f.source.userId)),
        )
        .for("update");
      await tx
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.id, f.source.taskId))
        .for("no key update");
      await tx
        .delete(members)
        .where(
          and(eq(members.organizationId, f.source.accountId), eq(members.userId, f.source.userId)),
        );
    });
    const revokedDone = Promise.allSettled([revoked]);
    await entered.wait;
    const returned = dispatchHandoffReturn(actor.db, f.handoff.id);
    const returnedDone = Promise.allSettled([returned]);
    try {
      await env.waitUntilBlocked(actor, { operation: returned });
    } finally {
      release.release();
    }
    const removed = await revokedDone;
    if (removed[0].status === "rejected") throw removed[0].reason;
    await returnedDone;
    const [row] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    expect(row, row?.coordinatorLastError ?? "return not settled").toMatchObject({
      returnState: "exempted",
      coordinatorExemption: "principal_ineligible",
      reopenEventId: null,
    });
    expect((await resolveTaskState(seed.db, f.source.taskId))?.phase).toBe("closed");
    const transcript = await seed.db
      .select()
      .from(events)
      .where(and(eq(events.taskId, f.source.taskId), eq(events.eventType, "SystemInput")));
    expect(JSON.stringify(transcript)).toContain(
      "Result withheld: execution principal is no longer authorized",
    );
    expect(JSON.stringify(transcript)).not.toContain("Build the feature");
  });
  it("winning retention deletion withdraws a claimed return before an independent-session late receipt", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await dispatchHandoffReturn(seed.db, f.handoff.id);
    const spawnIncarnationId = randomUUID(),
      deliveryAttemptId = randomUUID();
    await seed.db
      .update(agents)
      .set({ turnIncarnationId: spawnIncarnationId })
      .where(eq(agents.id, f.source.coordinator.id));
    await seed.db
      .update(pendingAgentInputs)
      .set({
        dispatchClaimedAt: new Date(),
        deliveryAttemptId,
        sentSpawnIncarnationId: spawnIncarnationId,
      })
      .where(eq(pendingAgentInputs.refId, f.handoff.id));
    const { taskStates } = await import("@/server/db/schema");
    const { retainArchivedTask, shifted, DAY_MS } =
      await import("../helpers/task-retention-due-work");
    await seed.db
      .update(taskStates)
      .set({ finishedAt: shifted(-31 * DAY_MS) })
      .where(eq(taskStates.taskId, f.devTask.taskId));
    await seed.db
      .update(projects)
      .set({ taskDataRetentionDays: 30 })
      .where(eq(projects.id, f.target.projectId));
    const entered = barrier();
    const release = barrier();
    const held = other.db.transaction(async (tx) => {
      await tx
        .select({ id: taskHandoffs.id })
        .from(taskHandoffs)
        .where(eq(taskHandoffs.id, f.handoff.id))
        .for("update");
      entered.release();
      await release.wait;
    });
    await entered.wait;
    const deleting = retainArchivedTask(remover.db, f.devTask.taskId);
    const deletionDone = Promise.allSettled([deleting]);
    let receipt: Promise<boolean> | undefined;
    let receiptDone: Promise<PromiseSettledResult<boolean>[]> | undefined;
    try {
      await env.waitUntilBlocked(remover, { operation: deleting });
      receipt = consumeDeliveredInput(actor.db, {
        agentId: f.source.coordinator.id,
        executionGeneration: 0,
        spawnIncarnationId,
        deliveryAttemptId,
      });
      receiptDone = Promise.allSettled([receipt]);
      await env.waitUntilBlocked(actor, { operation: receipt });
    } finally {
      release.release();
    }
    await held;
    const deletion = (await deletionDone)[0];
    if (deletion.status === "rejected") throw deletion.reason;
    expect((await receiptDone)[0]).toEqual({ status: "fulfilled", value: false });
    const [deleted] = await env.readCommitted<{ tombstone_state: string; return_state: string }>(
      "SELECT tombstone_state, return_state FROM task_handoffs WHERE id=$1",
      [f.handoff.id],
    );
    expect(deleted?.tombstone_state).toBe("target_deleted");
    const lateReceipt = await consumeDeliveredInput(actor.db, {
      agentId: f.source.coordinator.id,
      executionGeneration: 0,
      spawnIncarnationId,
      deliveryAttemptId,
    });
    const [after] = await env.readCommitted<{
      return_state: string;
      coordinator_exemption: string | null;
    }>("SELECT return_state, coordinator_exemption FROM task_handoffs WHERE id=$1", [f.handoff.id]);
    expect({
      receipt: lateReceipt,
      state: after?.return_state,
      exemption: after?.coordinator_exemption,
    }).toEqual({ receipt: false, state: "exempted", exemption: "target_deleted" });
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id)),
    ).toHaveLength(0);
    expect(
      await seed.db
        .select()
        .from(pendingInputCancellations)
        .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId)),
    ).toMatchObject([
      {
        agentId: f.source.coordinator.id,
        runtimeId: f.runtimeId,
        spawnIncarnationId,
        deliveryAttemptId,
      },
    ]);
    const transcript = await seed.db
      .select()
      .from(events)
      .where(
        and(
          eq(events.taskId, f.source.taskId),
          eq(events.dedupeKey, `${f.handoff.id}:return:exempt:target_deleted`),
        ),
      );
    expect(transcript).toHaveLength(1);
    expect(JSON.stringify(transcript)).toContain("Result withheld: target deleted");
    expect(JSON.stringify(transcript)).not.toContain("Build the feature");
    await dispatchHandoffReturn(seed.db, f.handoff.id);
    await materializeHandoffNotices(seed.db, f.handoff.id);
    expect(
      await seed.db
        .select()
        .from(pendingAgentInputs)
        .where(eq(pendingAgentInputs.refId, f.handoff.id)),
    ).toHaveLength(0);
  });
  it("retention preserves exact consumption that commits before target deletion", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await dispatchHandoffReturn(seed.db, f.handoff.id);
    const spawnIncarnationId = randomUUID(),
      deliveryAttemptId = randomUUID();
    await seed.db
      .update(agents)
      .set({ turnIncarnationId: spawnIncarnationId })
      .where(eq(agents.id, f.source.coordinator.id));
    await seed.db
      .update(pendingAgentInputs)
      .set({
        dispatchClaimedAt: new Date(),
        deliveryAttemptId,
        sentSpawnIncarnationId: spawnIncarnationId,
      })
      .where(eq(pendingAgentInputs.refId, f.handoff.id));
    expect(
      await consumeDeliveredInput(actor.db, {
        agentId: f.source.coordinator.id,
        executionGeneration: 0,
        spawnIncarnationId,
        deliveryAttemptId,
      }),
    ).toBe(true);
    const [before] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    const { taskStates } = await import("@/server/db/schema");
    const { retainArchivedTask, shifted, DAY_MS } =
      await import("../helpers/task-retention-due-work");
    await seed.db
      .update(taskStates)
      .set({ finishedAt: shifted(-31 * DAY_MS) })
      .where(eq(taskStates.taskId, f.devTask.taskId));
    await seed.db
      .update(projects)
      .set({ taskDataRetentionDays: 30 })
      .where(eq(projects.id, f.target.projectId));
    await retainArchivedTask(remover.db, f.devTask.taskId);
    const [after] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    expect(after).toMatchObject({
      tombstoneState: "target_deleted",
      returnState: "consumed",
      coordinatorExemption: null,
      deliveryAttemptId,
      consumedAt: before?.consumedAt,
    });
    expect(after?.consumedAt).toBeInstanceOf(Date);
    expect(
      await seed.db
        .select()
        .from(pendingInputCancellations)
        .where(eq(pendingInputCancellations.deliveryAttemptId, deliveryAttemptId)),
    ).toHaveLength(0);
  });
  it("retention retries source-owner contention in a fresh final DB unit", async () => {
    const f = await scaffoldHandoffReturn(seed.db);
    await dispatchHandoffReturn(seed.db, f.handoff.id);
    const { taskStates } = await import("@/server/db/schema");
    const { retainArchivedTask, shifted, DAY_MS } =
      await import("../helpers/task-retention-due-work");
    await seed.db
      .update(taskStates)
      .set({ finishedAt: shifted(-31 * DAY_MS) })
      .where(eq(taskStates.taskId, f.devTask.taskId));
    await seed.db
      .update(projects)
      .set({ taskDataRetentionDays: 30 })
      .where(eq(projects.id, f.target.projectId));
    const retried = barrier();
    let attempts = 0,
      deletions = 0;
    const retainer = await env.session("retention source-owner retry", {
      onQuery(query) {
        if (query.includes('delete from "tasks"')) deletions++;
        if (
          query.includes('from "tasks"') &&
          query.includes("for no key update nowait") &&
          ++attempts === 2
        )
          retried.release();
      },
    });
    await other.query("BEGIN");
    await other.query("SELECT id FROM tasks WHERE id=$1 FOR NO KEY UPDATE", [f.source.taskId]);
    const deleting = retainArchivedTask(retainer.db, f.devTask.taskId);
    const done = Promise.allSettled([deleting]);
    try {
      await Promise.race([
        retried.wait,
        deleting.then(() => {
          throw new Error("retention passed a held source owner");
        }),
      ]);
    } finally {
      await other.query("COMMIT");
    }
    const outcome = (await done)[0];
    if (outcome.status === "rejected") throw outcome.reason;
    expect(attempts).toBeGreaterThanOrEqual(2);
    expect(deletions).toBe(1);
    const [handoff] = await seed.db
      .select()
      .from(taskHandoffs)
      .where(eq(taskHandoffs.id, f.handoff.id));
    expect(handoff).toMatchObject({
      tombstoneState: "target_deleted",
      returnState: "exempted",
      coordinatorExemption: "target_deleted",
    });
  });
});
