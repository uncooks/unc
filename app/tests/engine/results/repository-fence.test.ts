import { updateTaskPolicy } from "../../helpers/fixtures";
import { setRuntimeStateStream } from "../../helpers/runtime-fixtures";
import { RUNTIME_PROTOCOL_VERSION } from "@/server/runtime/protocol";
/**
 * The temporal fence a repository Result freezes at submission.
 *
 * A submitted attempt is invalidated when its branch ref leaves the sha it
 * froze. That rule needs to tell "the ref moved after I submitted" from "a
 * signal describing something I already undid is still in flight", and the
 * fence is what does it: a sequence at or below it belongs to an observation
 * that predates the submission.
 *
 * Two sources, and the difference matters. `runtime` comes from
 * `WorktreeStatus`, which reads the runtime's own EMITTED-signal cursor before
 * its git probe, so it counts signals we have not applied yet. `control_plane`
 * is the coordinator's own applied sequence, used when a runtime answers
 * without a stream cursor. It may lag by any amount, which only admits more:
 * every later coordinator observation still lands above it. A runtime that cannot answer refuses the
 * submission. What neither may be is absent: an attempt with no fence ignores
 * every repository signal for the rest of its life.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  agents,
  artifacts,
  events,
  projects,
  resultAttempts,
  resultItems,
  taskEffects,
} from "@/server/db/schema";
import { ulid } from "ulid";
import { createTestDatabase, destroyTestDatabase } from "../../helpers/db";
import { scaffoldTask } from "../../helpers/fixtures";
import { createTestRuntime } from "../../helpers/runtime-fixtures";
import type { WorktreeStatusResult } from "@/server/runtime/protocol";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";

const STREAM_EPOCH = "00000000-0000-4000-8000-0000000006f1";
const FROZEN_SHA = "a".repeat(40);
/** Where the branch points after a rebase replayed `FROZEN_SHA` under a new sha. */
const REBASED_SHA = "d".repeat(40);
const BRANCH = "unc/t-1/coordinator";

let probe: (() => Promise<WorktreeStatusResult>) | null = null;
const sentCommands: RuntimeCommandBody[] = [];

vi.mock("@/server/runtime/connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/connection")>()),
  isRuntimeConnected: vi.fn(() => probe !== null),
}));

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const { checkedRuntimeCommandMock } = await import("../../helpers/runtime-command-mocks");
  return {
    ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(async (_runtimeId, command) => {
      sentCommands.push(command);
      if (!probe) throw new Error("runtime is unreachable");
      return {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "commandAck",
        commandId: "test",
        accepted: true,
        result: await probe(),
      };
    }),
  };
});

const { freezeResultRepositoryEvidence } =
  await import("@/server/engine/results/publication-intent");

beforeEach(() => {
  probe = null;
  sentCommands.length = 0;
  vi.clearAllMocks();
});

async function seed(db: Awaited<ReturnType<typeof createTestDatabase>>["db"], taskNumber: number) {
  const seeded = await scaffoldTask(db, {
    taskNumber,
    taskSlug: `repository-fence-${String(taskNumber)}`,
    coordinatorState: "working",
  });
  const { runtimeId } = await createTestRuntime(db, {
    accountId: crypto.randomUUID(),
  });
  await setRuntimeStateStream(db, runtimeId, { epoch: STREAM_EPOCH, sequence: 42 });
  await db
    .update(agents)
    .set({ runtimeId, branchName: BRANCH, turnIncarnationId: crypto.randomUUID() })
    .where(eq(agents.id, seeded.coordinator.id));
  await db
    .update(projects)
    .set({ repoUrl: "https://example.test/org/repo.git", gitProvider: "github" })
    .where(eq(projects.id, seeded.projectId));
  await updateTaskPolicy(db, seeded.taskId, {
    deliveryCode: "required",
    resultRequirement: "required",
    validationEffort: "off",
  });
  await db.insert(artifacts).values({
    seq: 1,
    id: `commit-${String(taskNumber)}`,
    projectId: seeded.projectId,
    taskId: seeded.taskId,
    agentId: seeded.coordinator.id,
    type: "commit",
    title: "Frozen head",
    refData: { sha: FROZEN_SHA, branch: BRANCH, message: "Frozen head" },
  });
  return { ...seeded, runtimeId };
}

function statusFor(overrides: Partial<WorktreeStatusResult> = {}): WorktreeStatusResult {
  return {
    gitBacked: true,
    // The CHECKED-OUT pair is deliberately something else in every case here.
    // It is what the commit-claim gate reads, and if the Result path ever
    // starts reading it again these tests are what says so.
    head: "f".repeat(40),
    branch: "some/detour",
    dirty: true,
    assignedBranch: BRANCH,
    assignedBranchHead: FROZEN_SHA,
    streamEpoch: STREAM_EPOCH,
    stateSequenceHighWater: 77,
    ...overrides,
  };
}

/**
 * An answer from a connected runtime too old to report the assigned ref. The
 * record fallbacks below are reachable only through an answer like this.
 */
function legacyStatus(): WorktreeStatusResult {
  return { gitBacked: true, head: "f".repeat(40), branch: "some/detour", dirty: false };
}

describe("repository Result fence", () => {
  it("distinguishes a rejected git status probe from a missing report and dedupes the later signal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { CommandAckRejectedError } = await import("@/server/runtime/commands");
      const { taskId, projectId, coordinator, runtimeId } = await seed(db, 3153);
      const policy = await (
        await import("@/server/engine/results/policy")
      ).resolveResultPolicy(db, taskId);
      const freeze = () => freezeResultRepositoryEvidence(db, { taskId, projectId, policy });
      const notices = () =>
        db.select().from(events).where(eq(events.eventType, "SystemExternalFailed"));
      probe = () => Promise.reject(new CommandAckRejectedError("probe", "unknown agent"));
      await expect(freeze()).rejects.toThrow(/runtime did not report/);
      expect(await notices()).toEqual([]);
      probe = () =>
        Promise.reject(
          new CommandAckRejectedError(
            "probe",
            "private git error",
            undefined,
            "worktree_git_failed",
          ),
        );
      await expect(freeze()).rejects.toThrow(/Git status check failed: A git command failed/);
      await expect(freeze()).rejects.toThrow(/Git status check failed/);
      const [owner] = await db.select().from(agents).where(eq(agents.id, coordinator.id));
      if (!owner?.turnIncarnationId) throw new Error("missing probe incarnation");
      const { handleRuntimeSignal } = await import("@/server/runtime/signals");
      const { testSignalContext } = await import("../../helpers/runtime-signal");
      await expect(
        handleRuntimeSignal(
          {
            type: "RuntimeOperationFailed",
            operation: "worktree_status",
            failureId: crypto.randomUUID(),
            cause: "git_command_failed",
            error: "private git error",
            scope: {
              kind: "execution",
              agentId: String(coordinator.id),
              executionGeneration: owner.executionGeneration,
              spawnIncarnationId: owner.turnIncarnationId,
              commandId: "probe",
            },
          },
          testSignalContext({ runtimeId, signalId: crypto.randomUUID() }),
        ),
      ).resolves.toMatchObject({ ack: "completed" });
      expect(await notices()).toMatchObject([
        {
          taskId,
          agentId: coordinator.id,
          payload: { type: "SystemExternalFailed", operation: "git_status" },
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("freezes the runtime's emitted high-water when the probe answers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3101);
      probe = () => Promise.resolve(statusFor());
      const observation = await freezeResultRepositoryEvidence(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        policy: await (
          await import("@/server/engine/results/policy")
        ).resolveResultPolicy(db, seeded.taskId),
      });
      expect(observation?.headSha).toBe(FROZEN_SHA);
      // 77, not the 42 we have applied: the runtime counts what it has sent,
      // which is the only number that can fence a signal still in flight.
      expect(observation?.runtimeStreamBarrier).toEqual({
        source: "runtime",
        runtimeId: seeded.runtimeId,
        streamEpoch: STREAM_EPOCH,
        stateSequenceHighWater: 77,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("marks the snapshot empty only when the runtime finds no change against the base", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3110);
      await db
        .update(projects)
        .set({ defaultBranch: "main" })
        .where(eq(projects.id, seeded.projectId));
      const policy = await (
        await import("@/server/engine/results/policy")
      ).resolveResultPolicy(db, seeded.taskId);
      const freezeWith = async (status: WorktreeStatusResult) => {
        probe = () => Promise.resolve(status);
        return freezeResultRepositoryEvidence(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          policy,
        });
      };

      const empty = await freezeWith(statusFor({ assignedBranchChangesBase: false }));
      expect(sentCommands.at(-1)).toMatchObject({ type: "WorktreeStatus", baseBranch: "main" });
      expect(empty?.providerReceipt).toMatchObject({ emptyDiff: true });

      const changed = await freezeWith(statusFor({ assignedBranchChangesBase: true }));
      expect(changed?.providerReceipt).not.toHaveProperty("emptyDiff");
      // A runtime that did not answer proves nothing: publish as before.
      const unanswered = await freezeWith(statusFor());
      expect(unanswered?.providerReceipt).not.toHaveProperty("emptyDiff");
      // Without the probe's own head the answer is not about the frozen sha.
      const legacy = await freezeWith({ ...legacyStatus(), assignedBranchChangesBase: false });
      expect(legacy?.providerReceipt).not.toHaveProperty("emptyDiff");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("submits on a detour branch, because the checkout is not the deliverable", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3102);
      // Checked out elsewhere, assigned ref untouched. Reading `head`/`branch`
      // here would refuse a submission whose deliverable never moved.
      probe = () => Promise.resolve(statusFor({ head: "c".repeat(40), branch: "scratch/poke" }));
      const observation = await freezeResultRepositoryEvidence(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        policy: await (
          await import("@/server/engine/results/policy")
        ).resolveResultPolicy(db, seeded.taskId),
      });
      expect(observation?.runtimeStreamBarrier?.source).toBe("runtime");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("freezes the ref's head when a rebase left the recorded artifact behind", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3103);
      // The wedge this task exists for. A rebase onto the base replays every
      // commit under a fresh sha, `rev_list_new_commits` drops all of them by
      // patch-id, no `CommitDetected` fires, and the newest artifact keeps the
      // pre-rebase sha forever. Refusing here refused every retry too: nothing
      // in the system would ever move either number.
      probe = () => Promise.resolve(statusFor({ assignedBranchHead: REBASED_SHA }));
      const observation = await freezeResultRepositoryEvidence(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        policy: await (
          await import("@/server/engine/results/policy")
        ).resolveResultPolicy(db, seeded.taskId),
      });
      expect(observation?.headSha).toBe(REBASED_SHA);
      // The artifact is still the receipt that work was committed on this
      // branch, and it still names which artifact answered — but the sha came
      // from the ref.
      expect(observation?.sourceArtifactId).toBe("commit-3103");
      expect(observation?.providerReceipt).toEqual({
        source: "assigned_branch_ref",
        artifactId: "commit-3103",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses to freeze a ref that no longer resolves", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3105);
      // A named branch with no head is an ANSWER, not a silence: the ref was
      // deleted or renamed away. Reading it as "this runtime is too old" would
      // freeze a Result against a branch that does not exist.
      probe = () =>
        Promise.resolve({ ...statusFor(), assignedBranchHead: undefined } as WorktreeStatusResult);
      const policy = await (
        await import("@/server/engine/results/policy")
      ).resolveResultPolicy(db, seeded.taskId);
      await expect(
        freezeResultRepositoryEvidence(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          policy,
        }),
      ).rejects.toThrow(/does not resolve in your worktree/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses when the runtime names a different branch for this agent", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3106);
      // Not a detour checkout — that is `head`/`branch` and moves nothing. The
      // runtime is saying the branch this agent was ASSIGNED is not the one the
      // control plane has on its row, so there is no agreed deliverable.
      probe = () => Promise.resolve(statusFor({ assignedBranch: "unc/t-1/someone-else" }));
      const policy = await (
        await import("@/server/engine/results/policy")
      ).resolveResultPolicy(db, seeded.taskId);
      await expect(
        freezeResultRepositoryEvidence(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          policy,
        }),
      ).rejects.toThrow(/reports branch unc\/t-1\/someone-else for this agent/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses while the coordinator's runtime is disconnected", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3104);
      // The socket is down, the newer commit's signal
      // sits in the runtime's outbox, and the newest commit artifact is an
      // earlier attempt's head. Freezing it is the bug, so nothing freezes.
      probe = null;
      await expect(
        freezeResultRepositoryEvidence(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          policy: await (
            await import("@/server/engine/results/policy")
          ).resolveResultPolicy(db, seeded.taskId),
        }),
      ).rejects.toThrow(
        /your runtime is disconnected from the control plane.*Nothing was submitted.*call submit_result again/,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses when the connected runtime does not answer", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3107);
      const { CommandAckTimeoutError } = await import("@/server/runtime/connection");
      probe = () =>
        Promise.reject(
          new CommandAckTimeoutError({
            runtimeId: seeded.runtimeId,
            commandId: "probe",
            commandType: "WorktreeStatus",
            dispatchedAt: new Date(),
            timeoutMs: 5_000,
          }),
        );
      await expect(
        freezeResultRepositoryEvidence(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          policy: await (
            await import("@/server/engine/results/policy")
          ).resolveResultPolicy(db, seeded.taskId),
        }),
      ).rejects.toThrow(/your runtime did not report where .* points.*Nothing was submitted/);
      expect(
        await db.select().from(events).where(eq(events.eventType, "SystemExternalFailed")),
      ).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a coordinator with no live runtime incarnation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3108);
      probe = () => Promise.resolve(statusFor());
      await db
        .update(agents)
        .set({ turnIncarnationId: null })
        .where(eq(agents.id, seeded.coordinator.id));
      await expect(
        freezeResultRepositoryEvidence(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          policy: await (
            await import("@/server/engine/results/policy")
          ).resolveResultPolicy(db, seeded.taskId),
        }),
      ).rejects.toThrow(/no live runtime incarnation.*Nothing was submitted/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("falls back the same way for a runtime too old to report the assigned ref", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3105);
      probe = () =>
        Promise.resolve({
          gitBacked: true,
          head: FROZEN_SHA,
          branch: BRANCH,
          dirty: false,
        });
      const observation = await freezeResultRepositoryEvidence(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        policy: await (
          await import("@/server/engine/results/policy")
        ).resolveResultPolicy(db, seeded.taskId),
      });
      // An answer that cannot speak about the assigned ref proves nothing, so
      // it is treated exactly like no answer — never as agreement.
      expect(observation?.runtimeStreamBarrier?.source).toBe("control_plane");
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("falls back to the coordinator's applied sequence, not the runtime-wide cursor", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3113);
      // The runtime-wide cursor (42) counts other tasks' frames that can be
      // applied ahead of the coordinator's in-flight ones.
      await db
        .update(agents)
        .set({ runtimeStreamEpoch: STREAM_EPOCH, runtimeStreamSequence: 30 })
        .where(eq(agents.id, seeded.coordinator.id));
      probe = () => Promise.resolve(legacyStatus());
      const observation = await freezeResultRepositoryEvidence(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        policy: await (
          await import("@/server/engine/results/policy")
        ).resolveResultPolicy(db, seeded.taskId),
      });
      expect(observation?.runtimeStreamBarrier).toMatchObject({
        source: "control_plane",
        streamEpoch: STREAM_EPOCH,
        stateSequenceHighWater: 30,
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("keeps the events table out of it when nothing landed in the gap", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3106);
      probe = () => Promise.resolve(statusFor());
      await freezeResultRepositoryEvidence(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        policy: await (
          await import("@/server/engine/results/policy")
        ).resolveResultPolicy(db, seeded.taskId),
      });
      const repositoryFacts = (
        await db
          .select({ type: events.eventType })
          .from(events)
          .where(eq(events.taskId, seeded.taskId))
      ).filter((row) => row.type === "WorktreeChanged" || row.type === "CommitDetected");
      expect(repositoryFacts).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  /**
   * The gap between the probe and the transaction that creates the attempt.
   *
   * A repository observation applied in there invalidates nothing — there is no
   * submitted attempt yet — and the artifact check inside the transaction
   * cannot see it either, because a signal reporting a reset writes no commit
   * artifact. Left alone the attempt is created already stale, and the monitor
   * never speaks again because the new sha is already its fingerprint.
   */
  describe("settlement", () => {
    async function submit(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      seeded: Awaited<ReturnType<typeof seed>>,
      fence: { streamEpoch: string | null; stateSequenceHighWater: number },
    ) {
      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      return commitResultSubmission(db, {
        taskId: seeded.taskId,
        projectId: seeded.projectId,
        coordinatorAgentId: seeded.coordinator.id,
        executionGeneration: 0,
        expectedCycle: 1,
        request: { commandId: `fence-${seeded.taskId}`, summary: "Frozen at A", include: [] },
        repository: {
          kind: "repository_snapshot",
          sourceArtifactId: `commit-${String(seeded.taskNumber)}`,
          branch: BRANCH,
          headSha: FROZEN_SHA,
          provider: "github",
          prNumber: null,
          prUrl: null,
          mergeCommitSha: null,
          providerReceipt: null,
          runtimeStreamBarrier: {
            source: "runtime",
            runtimeId: seeded.runtimeId,
            ...fence,
          },
        },
      });
    }

    async function recordObservation(
      db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
      seeded: Awaited<ReturnType<typeof seed>>,
      observation: { branch: string; headSha: string; stateSequence: number },
    ) {
      await db.insert(events).values({
        id: ulid(),
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        eventType: "WorktreeChanged",
        source: "runtime",
        payload: {
          type: "WorktreeChanged",
          uncommittedOnly: true,
          agentId: seeded.coordinator.id,
          executionGeneration: 0,
          runtimeId: seeded.runtimeId,
          spawnIncarnationId: null,
          dirty: false,
          changedFileCount: 0,
          assignedBranch: observation.branch,
          assignedBranchHead: observation.headSha,
          streamEpoch: STREAM_EPOCH,
          stateSequence: observation.stateSequence,
        },
      });
    }

    it("rejects retryably when the frozen ref moved in the gap", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seed(db, 3107);
        await recordObservation(db, seeded, {
          branch: BRANCH,
          headSha: "b".repeat(40),
          stateSequence: 78,
        });
        await expect(
          submit(db, seeded, { streamEpoch: STREAM_EPOCH, stateSequenceHighWater: 77 }),
        ).rejects.toThrow(/repository head changed during Result submission/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects when the frozen ref stopped resolving in the gap", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seed(db, 3112);
        await db.insert(events).values({
          id: ulid(),
          taskId: seeded.taskId,
          agentId: seeded.coordinator.id,
          eventType: "WorktreeChanged",
          source: "runtime",
          payload: {
            type: "WorktreeChanged",
            uncommittedOnly: true,
            agentId: seeded.coordinator.id,
            executionGeneration: 0,
            runtimeId: seeded.runtimeId,
            spawnIncarnationId: null,
            dirty: false,
            changedFileCount: 0,
            assignedBranch: BRANCH,
            streamEpoch: STREAM_EPOCH,
            stateSequence: 78,
          },
        });
        // The head column coalesces to SQL NULL for this row. It has to read
        // as a contradiction, and it must not crash the comparison.
        await expect(
          submit(db, seeded, { streamEpoch: STREAM_EPOCH, stateSequenceHighWater: 77 }),
        ).rejects.toThrow(/repository head changed during Result submission/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("is not fooled by a later observation on another branch", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seed(db, 3108);
        // The ref moved at 78; then something named branch C at 79. "Newest
        // fact wins" would read C, which says nothing about where the frozen
        // ref points, and would let the stale attempt through.
        await recordObservation(db, seeded, {
          branch: BRANCH,
          headSha: "b".repeat(40),
          stateSequence: 78,
        });
        await recordObservation(db, seeded, {
          branch: "scratch/poke",
          headSha: "c".repeat(40),
          stateSequence: 79,
        });
        await expect(
          submit(db, seeded, { streamEpoch: STREAM_EPOCH, stateSequenceHighWater: 77 }),
        ).rejects.toThrow(/repository head changed during Result submission/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("absorbs a harmless gap observation into the stored fence", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seed(db, 3109);
        // The runtime-wide cursor is past the coordinator: another task's
        // frame was applied ahead of whatever the coordinator has in flight.
        await setRuntimeStateStream(db, seeded.runtimeId, { sequence: 120 });
        await db
          .update(agents)
          .set({ runtimeStreamEpoch: STREAM_EPOCH, runtimeStreamSequence: 90 })
          .where(eq(agents.id, seeded.coordinator.id));
        await recordObservation(db, seeded, {
          branch: BRANCH,
          headSha: FROZEN_SHA,
          stateSequence: 85,
        });
        const view = await submit(db, seeded, {
          streamEpoch: STREAM_EPOCH,
          stateSequenceHighWater: 77,
        });
        const [item] = await db
          .select({ displayMetadata: resultItems.displayMetadata })
          .from(resultItems)
          .where(eq(resultItems.attemptId, view.attemptId));
        // Widened to the coordinator's applied sequence rather than left at
        // 77: its facts apply in its own order, so those already applied are
        // pre-submission. Not to the runtime-wide 120, which would hide an
        // unarrived coordinator fact between 90 and 120.
        expect(item?.displayMetadata.runtimeStreamBarrier).toMatchObject({
          source: "runtime",
          stateSequenceHighWater: 90,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("still invalidates on a coordinator fact another task's frame overtook", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seed(db, 3112);
        // Another task's frame at 120 is applied while the coordinator's
        // contradicting WorktreeChanged at 100 is still on the wire.
        await setRuntimeStateStream(db, seeded.runtimeId, { sequence: 120 });
        await db
          .update(agents)
          .set({ runtimeStreamEpoch: STREAM_EPOCH, runtimeStreamSequence: 90 })
          .where(eq(agents.id, seeded.coordinator.id));
        const view = await submit(db, seeded, {
          streamEpoch: STREAM_EPOCH,
          stateSequenceHighWater: 77,
        });
        const { invalidateCurrentRepositoryResult } =
          await import("@/server/runtime/signals/lifecycle");
        const invalidated = await db.transaction((tx) =>
          invalidateCurrentRepositoryResult(tx, {
            taskId: seeded.taskId,
            runtimeId: seeded.runtimeId,
            signalId: crypto.randomUUID(),
            agentId: seeded.coordinator.id,
            streamEpoch: STREAM_EPOCH,
            stateSequence: 100,
            observed: { branch: BRANCH, headSha: REBASED_SHA },
          }),
        );
        expect(invalidated).not.toBeNull();
        const [attempt] = await db
          .select({ state: resultAttempts.state })
          .from(resultAttempts)
          .where(eq(resultAttempts.id, view.attemptId));
        expect(attempt?.state).not.toBe("submitted");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("rejects retryably when the stream epoch turned over in the gap", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seed(db, 3110);
        // The runtime restarted. Sequences from E1 cannot order a fact applied
        // in E2, so there is nothing to compare and folding E2's high-water in
        // would swallow whatever landed there. Retry re-probes under E2.
        await setRuntimeStateStream(db, seeded.runtimeId, {
          epoch: "00000000-0000-4000-8000-0000000006f2",
        });
        await expect(
          submit(db, seeded, { streamEpoch: STREAM_EPOCH, stateSequenceHighWater: 77 }),
        ).rejects.toThrow(/repository head changed during Result submission/);
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("has nothing to compare when no stream was installed at either end", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await seed(db, 3111);
        await setRuntimeStateStream(db, seeded.runtimeId, { epoch: null });
        // An uninstalled epoch is refused as `epoch_not_installed` before a
        // handler ever sees it, so nothing can have been applied in the gap.
        const view = await submit(db, seeded, { streamEpoch: null, stateSequenceHighWater: 0 });
        const [item] = await db
          .select({ displayMetadata: resultItems.displayMetadata })
          .from(resultItems)
          .where(eq(resultItems.attemptId, view.attemptId));
        expect(item?.displayMetadata.runtimeStreamBarrier).toMatchObject({ streamEpoch: null });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});

/**
 * Which row a freeze picks once a rebase has withdrawn some of them, and what
 * the receipt says about how sure it is.
 *
 * Nothing here may refuse a submission. A withdrawn row is one the branch
 * provably does not carry, so it is never the answer — but "no answer" is not
 * a refusal either: the branch journal still knows where the ref points.
 */
describe("repository freeze over withdrawn commit artifacts", () => {
  const JOURNALED_HEAD = "c".repeat(40);

  beforeEach(() => {
    probe = () => Promise.resolve(legacyStatus());
  });

  async function journalHead(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof seed>>,
    head: string,
  ) {
    await db.insert(events).values({
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      eventType: "WorktreeChanged",
      source: "runtime",
      payload: {
        type: "WorktreeChanged",
        uncommittedOnly: true,
        agentId: seeded.coordinator.id,
        executionGeneration: 0,
        runtimeId: seeded.runtimeId,
        spawnIncarnationId: null,
        dirty: false,
        changedFileCount: 0,
        assignedBranch: BRANCH,
        assignedBranchHead: head,
        streamEpoch: STREAM_EPOCH,
        stateSequence: 90,
      },
    });
  }

  async function reconcile(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof seed>>,
    head: string,
    state: "pending" | "succeeded",
    lastError: string | null = null,
  ) {
    await db.insert(taskEffects).values({
      id: ulid(),
      taskId: seeded.taskId,
      effectKind: "commit_artifact_reconcile",
      target: `${BRANCH}@${head}`,
      state,
      lastError,
      originCycle: 1,
      availableAt: new Date(),
      payload: {
        agentId: seeded.coordinator.id,
        branch: BRANCH,
        baseBranch: "main",
        observedHead: head,
      },
    });
  }

  async function retire(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    artifactId: string,
  ) {
    await db
      .update(artifacts)
      .set({
        refData: sql`jsonb_set(${artifacts.refData}, '{rewriteRetired}', 'true'::jsonb, true)`,
      })
      .where(eq(artifacts.id, artifactId));
  }

  async function freeze(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof seed>>,
  ) {
    return (
      await import("@/server/engine/results/publication-intent")
    ).freezeResultRepositoryEvidence(db, {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      policy: await (
        await import("@/server/engine/results/policy")
      ).resolveResultPolicy(db, seeded.taskId),
    });
  }

  it("calls a live row proven only when the newest reconcile for that head succeeded", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3201);
      await journalHead(db, seeded, FROZEN_SHA);
      await reconcile(db, seeded, FROZEN_SHA, "pending");

      expect((await freeze(db, seeded))?.providerReceipt).toMatchObject({
        source: "commit_artifact_unverified",
      });

      await reconcile(db, seeded, FROZEN_SHA, "succeeded");
      expect((await freeze(db, seeded))?.providerReceipt).toMatchObject({
        source: "commit_artifact",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("does not call a row proven when the newest reconcile settled on a partial walk", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3290);
      await journalHead(db, seeded, FROZEN_SHA);
      await reconcile(
        db,
        seeded,
        FROZEN_SHA,
        "succeeded",
        "settled on a partial walk: the branch's base is gone and 1 artifact(s) stayed unpaired",
      );

      expect((await freeze(db, seeded))?.providerReceipt).toMatchObject({
        source: "commit_artifact_unverified",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("picks the older live row when the newest is withdrawn, and the submission agrees", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3202);
      await db.insert(artifacts).values({
        seq: 2,
        id: "commit-3202-newer",
        projectId: seeded.projectId,
        taskId: seeded.taskId,
        agentId: seeded.coordinator.id,
        type: "commit",
        title: "Rewritten away",
        refData: { sha: "e".repeat(40), branch: BRANCH, message: "Rewritten away" },
        createdAt: new Date(Date.now() + 60_000),
      });
      await retire(db, "commit-3202-newer");
      // The ref sits back on the older commit, which is what a reset that
      // dropped the newer one leaves behind.
      await journalHead(db, seeded, FROZEN_SHA);

      const observation = await freeze(db, seeded);
      expect(observation?.sourceArtifactId).toBe("commit-3202");
      expect(observation?.headSha).toBe(FROZEN_SHA);

      // The freshness check has to select the same way, or it would see the
      // withdrawn row as "newest" and reject this forever.
      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      await expect(
        commitResultSubmission(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          coordinatorAgentId: seeded.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: { commandId: `withdrawn-${seeded.taskId}`, summary: "Frozen", include: [] },
          repository: observation,
        }),
      ).resolves.toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("falls back to the branch journal when every row is withdrawn", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3203);
      await retire(db, "commit-3203");
      await journalHead(db, seeded, JOURNALED_HEAD);

      const observation = await freeze(db, seeded);
      expect(observation).toMatchObject({
        headSha: JOURNALED_HEAD,
        providerReceipt: { source: "branch_head_journal" },
      });
      // Never the withdrawn row's sha, and never an artifact id that would put
      // the freshness check back in charge of a row the branch dropped.
      expect(observation?.sourceArtifactId).toBeUndefined();

      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      await expect(
        commitResultSubmission(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          coordinatorAgentId: seeded.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: { commandId: `journal-${seeded.taskId}`, summary: "Frozen", include: [] },
          repository: observation,
        }),
      ).resolves.toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("still refuses a coordinator that has committed nothing", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await seed(db, 3204);
      await db.delete(artifacts).where(eq(artifacts.taskId, seeded.taskId));
      await journalHead(db, seeded, JOURNALED_HEAD);

      await expect(freeze(db, seeded)).rejects.toThrow(/commit all work before submitting/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("repository freeze for a coordinator fast-forwarded onto a worker head", () => {
  // The fast-forward's `CommitDetected(W)` finds W's artifact already owned by
  // the worker, so until the reconcile runs the coordinator has a journaled
  // commit fact and no `commit` artifact of its own.

  beforeEach(() => {
    probe = () => Promise.resolve(legacyStatus());
  });
  const WORKER_HEAD = "b".repeat(40);
  const JOURNALED_HEAD = "c".repeat(40);

  async function fastForwarded(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    taskNumber: number,
    commitFact: { branch: string; obsolete?: boolean },
  ) {
    const seeded = await seed(db, taskNumber);
    if (!seeded.worker) throw new Error("expected worker");
    await db.delete(artifacts).where(eq(artifacts.taskId, seeded.taskId));
    await db.insert(artifacts).values({
      seq: 3,
      id: ulid(),
      projectId: seeded.projectId,
      taskId: seeded.taskId,
      agentId: seeded.worker.id,
      type: "commit",
      title: "Worker head",
      refData: { sha: WORKER_HEAD, branch: "worker-branch", message: "Worker head" },
    });
    await db.insert(events).values({
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      eventType: "CommitDetected",
      source: "runtime",
      payload: {
        type: "CommitDetected",
        agentId: seeded.coordinator.id,
        executionGeneration: 0,
        runtimeId: seeded.runtimeId,
        spawnIncarnationId: null,
        sha: WORKER_HEAD,
        branch: commitFact.branch,
        message: "Worker head",
        changedFileCount: 1,
        streamEpoch: STREAM_EPOCH,
        stateSequence: 80,
        ...(commitFact.obsolete
          ? { streamObsoleteReason: "execution repository is read-only" }
          : {}),
      },
      createdAt: new Date(Date.now() - 60_000),
    });
    return seeded;
  }

  async function journal(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof seed>>,
    head: string | null,
  ) {
    await db.insert(events).values({
      id: ulid(),
      taskId: seeded.taskId,
      agentId: seeded.coordinator.id,
      eventType: "WorktreeChanged",
      source: "runtime",
      payload: {
        type: "WorktreeChanged",
        uncommittedOnly: true,
        agentId: seeded.coordinator.id,
        executionGeneration: 0,
        runtimeId: seeded.runtimeId,
        spawnIncarnationId: null,
        dirty: false,
        changedFileCount: 0,
        assignedBranch: BRANCH,
        ...(head ? { assignedBranchHead: head } : {}),
        streamEpoch: STREAM_EPOCH,
        stateSequence: 81,
      },
    });
  }

  async function freeze(
    db: Awaited<ReturnType<typeof createTestDatabase>>["db"],
    seeded: Awaited<ReturnType<typeof seed>>,
  ) {
    return freezeResultRepositoryEvidence(db, {
      taskId: seeded.taskId,
      projectId: seeded.projectId,
      policy: await (
        await import("@/server/engine/results/policy")
      ).resolveResultPolicy(db, seeded.taskId),
    });
  }

  it("freezes the ref the probe reports", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await fastForwarded(db, 3301, { branch: BRANCH });
      probe = () => Promise.resolve(statusFor({ assignedBranchHead: WORKER_HEAD }));

      const observation = await freeze(db, seeded);
      expect(observation).toMatchObject({
        headSha: WORKER_HEAD,
        providerReceipt: { source: "assigned_branch_ref" },
      });
      expect(observation?.sourceArtifactId).toBeUndefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("falls back to the commit fact when neither probe nor journal names the head", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await fastForwarded(db, 3302, { branch: BRANCH });

      const observation = await freeze(db, seeded);
      expect(observation).toMatchObject({
        headSha: WORKER_HEAD,
        providerReceipt: { source: "commit_detected" },
      });
      expect(observation?.sourceArtifactId).toBeUndefined();

      const { commitResultSubmission } = await import("@/server/engine/results/submission");
      await expect(
        commitResultSubmission(db, {
          taskId: seeded.taskId,
          projectId: seeded.projectId,
          coordinatorAgentId: seeded.coordinator.id,
          executionGeneration: 0,
          expectedCycle: 1,
          request: { commandId: `ff-${seeded.taskId}`, summary: "Frozen", include: [] },
          repository: observation,
        }),
      ).resolves.toBeDefined();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("prefers the journaled head over the commit fact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await fastForwarded(db, 3303, { branch: BRANCH });
      await journal(db, seeded, JOURNALED_HEAD);

      expect(await freeze(db, seeded)).toMatchObject({
        headSha: JOURNALED_HEAD,
        providerReceipt: { source: "branch_head_journal" },
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses when the journal says the assigned ref no longer resolves", async () => {
    // Renamed or deleted after the fast-forward. The older commit fact names a
    // sha the ref is known not to carry any more.
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await fastForwarded(db, 3304, { branch: BRANCH });
      await journal(db, seeded, null);

      await expect(freeze(db, seeded)).rejects.toThrow(
        `branch ${BRANCH} does not resolve in your worktree`,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses a commit fact on a detour branch", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await fastForwarded(db, 3305, { branch: "some/detour" });

      await expect(freeze(db, seeded)).rejects.toThrow(/commit all work before submitting/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("refuses an obsolete commit fact", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const seeded = await fastForwarded(db, 3306, { branch: BRANCH, obsolete: true });

      await expect(freeze(db, seeded)).rejects.toThrow(/commit all work before submitting/);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});
