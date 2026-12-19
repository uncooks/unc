import { projectRepoSelection } from "@/server/engine/repo";
import { updateTaskPolicy } from "../helpers/fixtures";
import { eq, sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import {
  agents,
  projects,
  taskStates,
  roles,
  tasks,
  artifacts,
  events,
  memoryChangelog,
  resultAttempts,
  resultItems,
} from "@/server/db/schema";
import {
  withTaskExecutionPolicy,
  taskCreationPolicy,
  taskPolicyForIdentity,
} from "@/lib/task-policy";
import { resolveResultPolicy } from "@/server/engine/results/policy";
import { taskPhaseAcceptsResultSubmission } from "@/server/engine/results/submission";
import {
  createTestDatabase,
  destroyTestDatabase,
  observeTestDatabase,
  type TestDb,
} from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { ulid } from "ulid";
import { seedSubmittedResult } from "../helpers/result-fixtures";
import {
  hasCommitAfterResultSnapshot,
  loadResultAssessmentSafetyFacts,
  loadWorkerIntegrationGap,
  resultAssessmentSafetyBlocker,
} from "@/server/engine/results/assessment-safety";

describe("result-policy-admission", () => {
  describe("Result policy admission", () => {
    it("shares advisory preparation without caching mutation-time policy reads", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, { withWorker: false });
        const [row] = await db
          .select({ task: tasks, project: projectRepoSelection(), state: taskStates })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
          .where(eq(tasks.id, seeded.taskId));
        if (!row) throw new Error("policy fixture missing");
        const preparation = {
          task: row.task,
          project: row.project,
          memoryWriteTask: { ...row.task, ...row.state, id: row.task.id },
          memoryRepairOnly: false,
        };
        const observed = observeTestDatabase(pglite);
        expect(await resolveResultPolicy(observed.db, seeded.taskId, preparation)).toMatchObject({
          stagesMemory: true,
          validationRequired: false,
        });
        expect(observed.queries).toHaveLength(0);
        expect(await resolveResultPolicy(db, seeded.taskId, preparation)).toEqual(
          await resolveResultPolicy(db, seeded.taskId),
        );
        await expect(
          resolveResultPolicy(db, `${seeded.taskId}-foreign`, preparation),
        ).rejects.toThrow("another task");
        await updateTaskPolicy(db, seeded.taskId, { resultRequirement: "optional" });
        expect((await resolveResultPolicy(db, seeded.taskId)).requirement).toBe("optional");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("forbids new Results in planning for regular tasks and goals", () => {
      expect(taskPhaseAcceptsResultSubmission({ kind: "regular" }, "plan")).toBe(false);
      expect(taskPhaseAcceptsResultSubmission({ kind: "goal" }, "plan")).toBe(false);
    });

    it("maps every creator policy class through one constructor", () => {
      expect(taskCreationPolicy({ product: "code", directGoalChild: true })).toEqual({
        deliveryCode: "required",
        resultRequirement: "required",
      });
      expect(taskCreationPolicy({ product: "code", autonomous: true })).toEqual({
        deliveryCode: "required",
        resultRequirement: "optional",
      });
      expect(taskCreationPolicy({ product: "code" })).toEqual({
        deliveryCode: "required",
        resultRequirement: "required",
      });
      expect(taskCreationPolicy({ product: "other" })).toEqual({
        deliveryCode: "not_required",
        resultRequirement: "optional",
      });
    });

    it("recomputes policy from the final direct-child identity", () => {
      const ordinary = withTaskExecutionPolicy({
        kind: "regular" as const,
        origin: "ui" as const,
        integrationId: null,
        goalTaskId: null,
        parentTaskId: null,
        deliveryCode: "required" as const,
      });
      expect(
        taskPolicyForIdentity({ ...ordinary, goalTaskId: "goal" }, { product: "other" }),
      ).toMatchObject({ deliveryCode: "required", resultRequirement: "required" });
    });

    it("preserves configured validation while reporting whether it can dispatch", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const seeded = await scaffoldTask(db, {
          taskNumber: 2121,
          coordinatorState: "working",
          workerState: "working",
        });
        if (!seeded.worker) throw new Error("worker fixture not found");
        await updateTaskPolicy(db, seeded.taskId, {
          deliveryCode: "required",
          resultRequirement: "required",
          validationEffort: "light",
        });
        expect(await resolveResultPolicy(db, seeded.taskId)).toMatchObject({
          validationRequired: true,
          validationDispatchable: false,
        });

        await db.update(roles).set({ isValidator: true }).where(eq(roles.id, seeded.workerRoleId));
        await db.update(agents).set({ state: "errored" }).where(eq(agents.id, seeded.worker.id));
        expect(await resolveResultPolicy(db, seeded.taskId)).toMatchObject({
          validationRequired: true,
          validationDispatchable: false,
        });

        await db
          .update(agents)
          .set({
            state: "working",
            executionRepo: {
              kind: "git",
              projectId: seeded.projectId,
              repoUrl: "https://github.com/o/r",
              defaultBranch: "main",
              gitProvider: "github",
              readOnly: true,
            },
          })
          .where(eq(agents.id, seeded.worker.id));
        expect(await resolveResultPolicy(db, seeded.taskId)).toMatchObject({
          validationRequired: true,
          validationDispatchable: false,
        });

        await db
          .update(agents)
          .set({
            executionRepo: {
              kind: "git",
              projectId: seeded.projectId,
              repoUrl: "https://github.com/o/r",
              defaultBranch: "main",
              gitProvider: "github",
              readOnly: false,
            },
          })
          .where(eq(agents.id, seeded.worker.id));
        expect(await resolveResultPolicy(db, seeded.taskId)).toMatchObject({
          validationRequired: true,
          validationDispatchable: true,
        });
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("admits ordinary tasks in execute and goal parents in assess", () => {
      expect(taskPhaseAcceptsResultSubmission({ kind: "regular" }, "execute")).toBe(true);
      expect(taskPhaseAcceptsResultSubmission({ kind: "regular" }, "assess")).toBe(false);
      expect(taskPhaseAcceptsResultSubmission({ kind: "goal" }, "execute")).toBe(false);
      expect(taskPhaseAcceptsResultSubmission({ kind: "goal" }, "assess")).toBe(true);
    });
  });
});

describe("result-assessment-safety", () => {
  /**
   * `resultAssessmentSafetyBlocker` — the gate that keeps a Result from being
   * accepted while work is still in flight.
   *
   * The worker-stop REMINDER now counts only idle workers, but the gate must keep
   * counting every live one: a busy worker still has to be stopped (and dream)
   * before the coordinator's own memory review runs.
   */

  describe("resultAssessmentSafetyBlocker", () => {
    it("still blocks on a worker that is working, not only on an idle one", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "working" });
        if (!s.worker) throw new Error("expected worker");

        const facts = await loadResultAssessmentSafetyFacts(db, s.taskId, s.coordinator.id);
        expect(facts.liveUnstoppedWorkerCount).toBe(1);
        expect(facts.idleUnstoppedWorkerCount).toBe(0);
        expect(
          await resultAssessmentSafetyBlocker(db, {
            taskId: s.taskId,
            coordinatorAgentId: s.coordinator.id,
          }),
        ).toBe("worker_not_stopped");

        // Idle changes the reminder's eligibility, never the gate's verdict.
        await db.update(agents).set({ state: "idle" }).where(eq(agents.id, s.worker.id));
        const idleFacts = await loadResultAssessmentSafetyFacts(db, s.taskId, s.coordinator.id);
        expect(idleFacts.liveUnstoppedWorkerCount).toBe(1);
        expect(idleFacts.idleUnstoppedWorkerCount).toBe(1);
        expect(
          await resultAssessmentSafetyBlocker(db, {
            taskId: s.taskId,
            coordinatorAgentId: s.coordinator.id,
          }),
        ).toBe("worker_not_stopped");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("keeps a stopped or dreaming worker in the gate but out of the idle reminder count", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const markers = [
          { shutdownRequestedAt: new Date() },
          { dreamingQueuedAt: new Date() },
          { dreamingRequestedAt: new Date() },
        ];
        for (const marker of markers) {
          const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
          if (!s.worker) throw new Error("expected worker");
          await db.update(agents).set(marker).where(eq(agents.id, s.worker.id));

          const facts = await loadResultAssessmentSafetyFacts(db, s.taskId, s.coordinator.id);
          expect(facts.liveUnstoppedWorkerCount).toBe(1);
          expect(facts.idleUnstoppedWorkerCount).toBe(0);
        }

        // A stopped worker whose dream is over still holds the gate until it exits.
        const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
        if (!s.worker) throw new Error("expected worker");
        await db
          .update(agents)
          .set({ shutdownRequestedAt: new Date() })
          .where(eq(agents.id, s.worker.id));
        expect(
          await resultAssessmentSafetyBlocker(db, {
            taskId: s.taskId,
            coordinatorAgentId: s.coordinator.id,
          }),
        ).toBe("worker_not_stopped");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    it("names the authors of the unintegrated commits in the gap", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
        if (!s.worker) throw new Error("expected worker");
        await db.insert(artifacts).values({
          seq: 1,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.worker.id,
          type: "commit",
          title: "feat: bits",
          refData: { sha: "a".repeat(40), branch: "feat", message: "feat: bits" },
        });

        const gap = await loadWorkerIntegrationGap(db, s.taskId, s.coordinator.id);
        expect(gap?.count).toBe(1);
        expect(gap?.workerAgentIds).toEqual([s.worker.id]);
        expect(
          await resultAssessmentSafetyBlocker(db, {
            taskId: s.taskId,
            coordinatorAgentId: s.coordinator.id,
          }),
        ).toBe("worker_work_unintegrated");
      } finally {
        await destroyTestDatabase(pglite);
      }
    });

    describe("a coordinator fast-forwarded onto a worker head", () => {
      // The fast-forward's `CommitDetected(W)` finds W's artifact already owned
      // by the worker, so the coordinator gets a journaled fact and no artifact.
      async function fastForwarded(branch: string) {
        const database = await createTestDatabase();
        const s = await scaffoldTask(database.db, {
          coordinatorState: "idle",
          workerState: "idle",
        });
        if (!s.worker) throw new Error("expected worker");
        const workerHead = "a".repeat(40);
        await database.db.insert(artifacts).values({
          seq: 2,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.worker.id,
          type: "commit",
          title: "feat: bits",
          refData: { sha: workerHead, branch: "b2", message: "feat: bits" },
          createdAt: new Date(Date.now() - 60_000),
        });
        await database.db.insert(events).values({
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          eventType: "CommitDetected",
          source: "runtime",
          payload: {
            type: "CommitDetected",
            agentId: s.coordinator.id,
            executionGeneration: 0,
            runtimeId: "runtime-ff",
            spawnIncarnationId: null,
            sha: workerHead,
            branch,
            message: "feat: bits",
            changedFileCount: 1,
          },
        });
        return { ...database, s };
      }

      it("counts the coordinator's commit fact on its assigned branch as integration", async () => {
        const { db, pglite, s } = await fastForwarded("b1");
        try {
          expect(await loadWorkerIntegrationGap(db, s.taskId, s.coordinator.id)).toBeNull();
        } finally {
          await destroyTestDatabase(pglite);
        }
      });

      it("ignores a commit fact on a detour branch", async () => {
        const { db, pglite, s } = await fastForwarded("detour");
        try {
          expect(await loadWorkerIntegrationGap(db, s.taskId, s.coordinator.id)).toMatchObject({
            count: 1,
            oldestSha: "a".repeat(40),
          });
        } finally {
          await destroyTestDatabase(pglite);
        }
      });
    });

    describe("work after a submitted Result", () => {
      const frozenHead = "f".repeat(40);
      let minutes = 0;
      /** Each commit lands a minute after the previous one, all after submission. */
      function later(): Date {
        minutes += 1;
        return new Date(Date.now() + minutes * 60_000);
      }

      async function submitted(primary: "repository" | "none") {
        const database = await createTestDatabase();
        const s = await scaffoldTask(database.db, {
          coordinatorState: "idle",
          workerState: "idle",
        });
        if (!s.worker) throw new Error("expected worker");
        // Workers stopped, so only the commit gates below can block.
        await database.db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, s.worker.id));
        const { attemptId } = await seedSubmittedResult(database.db, s.taskId, "frozen");
        if (primary === "repository") {
          await database.db.insert(resultItems).values({
            id: ulid(),
            projectId: s.projectId,
            attemptId,
            position: 0,
            registeredType: "repository_snapshot",
            role: "primary",
            title: "Repository snapshot",
            displayMetadata: { branch: "b1", headSha: frozenHead },
            snapshotSourceTaskId: s.taskId,
            snapshotBranch: "b1",
            snapshotHeadSha: frozenHead,
          });
        }
        return { ...database, s, attemptId, worker: s.worker };
      }

      async function commit(
        db: TestDb,
        taskId: string,
        agentId: number,
        branch: string,
        sha: string,
      ): Promise<void> {
        await db.insert(artifacts).values({
          seq: 3,
          id: ulid(),
          taskId,
          agentId,
          type: "commit",
          title: `commit ${sha.slice(0, 7)}`,
          refData: { sha, branch, message: "work" },
          createdAt: later(),
        });
      }

      function blocker(db: TestDb, taskId: string, coordinatorAgentId: number, attemptId: string) {
        return resultAssessmentSafetyBlocker(db, { taskId, coordinatorAgentId, attemptId });
      }

      it("reports a worker commit on a repository Result as unintegrated work", async () => {
        const { db, pglite, s, attemptId, worker } = await submitted("repository");
        try {
          await commit(db, s.taskId, worker.id, "b2", "a".repeat(40));

          expect(await hasCommitAfterResultSnapshot(db, { taskId: s.taskId, attemptId })).toBe(
            false,
          );
          expect(await blocker(db, s.taskId, s.coordinator.id, attemptId)).toBe(
            "worker_work_unintegrated",
          );
        } finally {
          await destroyTestDatabase(pglite);
        }
      });

      it("keeps the worker gap open when the coordinator then commits on a detour branch", async () => {
        const { db, pglite, s, attemptId, worker } = await submitted("repository");
        try {
          await commit(db, s.taskId, worker.id, "b2", "a".repeat(40));
          await commit(db, s.taskId, s.coordinator.id, "detour", "d".repeat(40));

          expect(await loadWorkerIntegrationGap(db, s.taskId, s.coordinator.id)).toMatchObject({
            count: 1,
            oldestSha: "a".repeat(40),
          });
          expect(await blocker(db, s.taskId, s.coordinator.id, attemptId)).toBe(
            "worker_work_unintegrated",
          );
        } finally {
          await destroyTestDatabase(pglite);
        }
      });

      it("closes the worker gap with a coordinator commit on its assigned branch", async () => {
        const { db, pglite, s, worker } = await submitted("repository");
        try {
          await commit(db, s.taskId, worker.id, "b2", "a".repeat(40));
          await commit(db, s.taskId, s.coordinator.id, "b1", "c".repeat(40));

          expect(await loadWorkerIntegrationGap(db, s.taskId, s.coordinator.id)).toBeNull();
        } finally {
          await destroyTestDatabase(pglite);
        }
      });

      it("does not call a repository Result stale over delayed evidence for its frozen head", async () => {
        const { db, pglite, s, attemptId } = await submitted("repository");
        try {
          await commit(db, s.taskId, s.coordinator.id, "b1", frozenHead);

          expect(await blocker(db, s.taskId, s.coordinator.id, attemptId)).not.toBe(
            "result_snapshot_stale",
          );
        } finally {
          await destroyTestDatabase(pglite);
        }
      });

      it("compares a commit to the submission at microsecond precision", async () => {
        const { db, pglite, s, attemptId, worker } = await submitted("none");
        try {
          // Both instants share one millisecond; the commit lands 1µs before the submission.
          await db
            .update(resultAttempts)
            .set({ submittedAt: sql`'2026-10-31 12:00:00.123457+00'::timestamptz` })
            .where(eq(resultAttempts.id, attemptId));
          await db.insert(artifacts).values({
            seq: 4,
            id: ulid(),
            taskId: s.taskId,
            agentId: worker.id,
            type: "commit",
            title: "commit aaaaaaa",
            refData: { sha: "a".repeat(40), branch: "b2", message: "work" },
            createdAt: sql`'2026-10-31 12:00:00.123456+00'::timestamptz`,
          });
          expect(await hasCommitAfterResultSnapshot(db, { taskId: s.taskId, attemptId })).toBe(
            false,
          );
        } finally {
          await destroyTestDatabase(pglite);
        }
      });

      it("still calls a Result without a repository primary stale after a worker commit", async () => {
        const { db, pglite, s, attemptId, worker } = await submitted("none");
        try {
          await commit(db, s.taskId, worker.id, "b2", "a".repeat(40));

          expect(await blocker(db, s.taskId, s.coordinator.id, attemptId)).toBe(
            "result_snapshot_stale",
          );
        } finally {
          await destroyTestDatabase(pglite);
        }
      });
    });

    // After its first review, the coordinator owes another one only for memory
    // changes by other agents that postdate the last completed review.
    it("owes another coordinator review for worker memory changes after the last one", async () => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db, { coordinatorState: "idle", workerState: "idle" });
        if (!s.worker) throw new Error("expected worker");
        await db
          .update(agents)
          .set({ state: "unknown", pid: null })
          .where(eq(agents.id, s.worker.id));
        await db.insert(artifacts).values({
          seq: 5,
          id: ulid(),
          taskId: s.taskId,
          agentId: s.coordinator.id,
          type: "commit",
          title: "commit c",
          refData: { sha: "c".repeat(40), branch: "b1", message: "work" },
        });
        const gate = () =>
          resultAssessmentSafetyBlocker(db, {
            taskId: s.taskId,
            coordinatorAgentId: s.coordinator.id,
          });
        const completeReview = (at: Date) =>
          db
            .update(agents)
            .set({ lastDreamCompletedAt: at })
            .where(eq(agents.id, s.coordinator.id));
        const logChange = (agentId: number, createdAt: Date) =>
          db.insert(memoryChangelog).values({
            id: ulid(),
            taskId: s.taskId,
            agentId,
            action: "memory-updated",
            diff: null,
            rationale: "test",
            createdAt,
          });

        expect(await gate()).toBe("coordinator_dream_pending");
        const firstReview = new Date(Date.now() - 60_000);
        await logChange(s.worker.id, new Date(firstReview.getTime() - 1_000));
        await completeReview(firstReview);
        expect(await gate()).toBeNull();

        await logChange(s.coordinator.id, new Date(firstReview.getTime() + 1_000));
        expect(await gate()).toBeNull();

        await logChange(s.worker.id, new Date(firstReview.getTime() + 2_000));
        expect(await gate()).toBe("coordinator_dream_pending");

        await completeReview(new Date(firstReview.getTime() + 3_000));
        expect(await gate()).toBeNull();
      } finally {
        await destroyTestDatabase(pglite);
      }
    });
  });
});
