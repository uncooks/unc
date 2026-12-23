import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect } from "@playwright/test";
import { isTRPCClientError } from "@trpc/client";
import type { BehavioralRuntime } from "./behavioral-runtime";

const exec = promisify(execFile);
export function behavioralState(fixture: Pick<BehavioralRuntime, "seeded" | "task">) {
  const { client, projectId } = fixture.seeded;
  const taskId = fixture.task.id;
  const owner = { projectId, taskId };
  const state = {
    owner,
    task: () => client.task.snapshot.query(owner),
    plans: () => client.task.planSlice.query(owner),
    results: () => client.task.resultSlice.query(owner),
    validations: () => client.task.validationSlice.query(owner),
    agents: () => client.e2e.agentRows.query(owner),
    agentSlice: () => client.task.agentSlice.query(owner),
    artifacts: () => client.task.artifactSlice.query(owner),
    // Let the caller's poll retry when the runtime idle event has not caught up to the row.
    ageAndNudgeLongIdleWorkerWhenRuntimeIdle: async (input: { agentId: number; ms: number }) => {
      try {
        return await client.e2e.ageAndNudgeLongIdleWorker.mutate({ ...owner, ...input });
      } catch (error) {
        if (
          isTRPCClientError(error) &&
          error.data?.code === "PRECONDITION_FAILED" &&
          error.message === "Agent must be a live idle worker with a runtime idle event"
        ) {
          return { fired: false };
        }
        throw error;
      }
    },
    runIdleQuiescence: async () => {
      const run = () => client.e2e.runIdleTaskQuiescence.mutate(owner);
      let pass: Awaited<ReturnType<typeof run>> | undefined;
      await expect
        .poll(
          async () => {
            pass = await run();
            return pass.ran;
          },
          { timeout: 40_000, message: "quiescence pass at coordinator runtime idle" },
        )
        .toBe(true);
      if (!pass?.ran) throw new Error("Quiescence did not run");
      return pass.reminders;
    },
    phase: async () => (await client.task.snapshot.query(owner))?.taskState.phase,
    waitForPhase: async (phase: string, timeout = 40_000) => {
      await expect.poll(state.phase, { timeout }).toBe(phase);
    },
    waitForPlan: async (approvalStatus = "pending", timeout = 40_000) => {
      await expect
        .poll(async () => (await state.plans()).plans[0]?.approvalStatus, { timeout })
        .toBe(approvalStatus);
      const plan = (await state.plans()).plans[0];
      if (!plan) throw new Error("Expected Plan is missing");
      return plan;
    },
    waitForAttempts: async (count: number, timeout = 40_000) => {
      await expect
        .poll(async () => (await state.results()).currentResult?.attempts.length ?? 0, { timeout })
        .toBe(count);
      return (await state.results()).currentResult;
    },
    waitForValidation: async (
      match: {
        kind: "plan" | "result";
        status?: string;
        roundStatus?: string;
        planId?: string;
        attemptId?: string;
        afterId?: string;
      },
      timeout = 40_000,
    ) => {
      const find = async () =>
        (await state.validations()).validations.find(
          (row) =>
            row.kind === match.kind &&
            row.id !== match.afterId &&
            (match.status === undefined || row.status === match.status) &&
            (match.roundStatus === undefined || row.roundStatus === match.roundStatus) &&
            (match.planId === undefined || row.planId === match.planId) &&
            (match.attemptId === undefined || row.attemptId === match.attemptId),
        );
      await expect.poll(async () => Boolean(await find()), { timeout }).toBe(true);
      const validation = await find();
      if (!validation) throw new Error("Expected validation disappeared");
      return validation;
    },
    /** Park the periodic merge request poll so it cannot observe the provider before the case does. */
    holdRequestPoll: async (request: { sha: string; requestId: string }, timeout = 120_000) => {
      const parked: { deliveryId: string | null } = { deliveryId: null };
      await expect
        .poll(
          async () => {
            parked.deliveryId = await client.e2e.gatePinnedRequest.mutate({ ...owner, ...request });
            return parked.deliveryId;
          },
          { timeout, message: "periodic merge request poll is parked" },
        )
        .not.toBeNull();
      if (!parked.deliveryId) throw new Error("Periodic merge request poll is missing");
      return parked.deliveryId;
    },
    /** A commit is observed only for this agent, branch and exact SHA. */
    waitForCommit: async (
      input: { agentId: number; branch: string; sha: string },
      timeout = 40_000,
    ) => {
      const find = async () =>
        (await state.artifacts()).artifacts.find(
          (row) =>
            row.type === "commit" &&
            row.agentId === input.agentId &&
            row.refData.sha === input.sha &&
            row.refData.branch === input.branch,
        );
      await expect.poll(async () => Boolean(await find()), { timeout }).toBe(true);
      return find();
    },
  };
  return state;
}
export async function worktreeHead(worktree: string): Promise<string> {
  return (await exec("git", ["-C", worktree, "rev-parse", "HEAD"])).stdout.trim();
}
