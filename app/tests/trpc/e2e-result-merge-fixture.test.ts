import { and, eq } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  artifacts,
  events,
  resultMemberMergeCommands,
  taskEffects,
  taskResults,
} from "@/server/db/schema";
import {
  acceptAndMergeResult,
  handleResultMemberMergeEffect,
} from "@/server/engine/results/member-merge";
import { setResultMemberMergeHoldForE2e } from "@/server/engine/results/member-merge-e2e-hold";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { registerUiTaskSubscriber } from "@/server/ui/hub";
import { e2eRouter } from "@/server/trpc/routers/e2e";
import { loadResultTaskViewById } from "@/server/engine/results/task-view";
import { parseUiEventWireJson } from "@/lib/ui-event-wire";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { attachFixtureRepository, scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";

vi.mock("@/server/runtime/commands", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/runtime/commands")>()),
  sendRuntimeCommand: vi.fn(() => {
    throw new Error("Result merge fixture must not call the provider");
  }),
}));
const previousE2eDb = process.env.E2E_DB;
afterEach(() => {
  vi.clearAllMocks();
  if (previousE2eDb === undefined) delete process.env.E2E_DB;
  else process.env.E2E_DB = previousE2eDb;
});
function context(db: TestDb, fixture: ScaffoldResult) {
  const now = new Date();
  return {
    db,
    session: {
      session: {
        id: "sess-e2e-result-merge",
        userId: fixture.userId,
        expiresAt: new Date(now.getTime() + 86_400_000),
        token: "test",
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: fixture.accountId,
      },
      user: {
        id: fixture.userId,
        name: "test",
        email: "test@example.com",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  };
}

describe("E2E Result merge settlement", () => {
  it("records the supplied fake provider identity on injected PR artifacts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      process.env.E2E_DB = "pglite";
      const fixture = await scaffoldTask(db, { withWorker: false });
      await attachFixtureRepository(
        db,
        {
          accountId: fixture.accountId,
          projectId: fixture.projectId,
        },
        { repoUrl: "https://github.com/o/r", defaultBranch: "main", forgeRepoId: "7" },
      );
      const caller = e2eRouter.createCaller(context(db, fixture));
      const injected = await caller.injectPrArtifact({
        projectId: fixture.projectId,
        taskId: fixture.taskId,
        agentId: fixture.coordinator.id,
        prNumber: 7,
        prUrl: "https://github.com/o/r/pull/7",
        providerId: "9007",
        forgeRepoId: "7",
        ciState: "passing",
      });
      const [artifact] = await db
        .select()
        .from(artifacts)
        .where(eq(artifacts.id, injected.artifactId));
      expect(artifact?.refData).toMatchObject({ providerId: "9007", ci_test: "success" });
      expect(artifact?.prNumber).toBe(7);
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it.each(["merged", "abandoned"] as const)(
    "holds provider work and publishes the production %s decision exactly once",
    async (outcome) => {
      const { db, pglite } = await createTestDatabase();
      let heldTaskId: string | undefined;
      let unsubscribe: (() => void) | undefined;
      try {
        process.env.E2E_DB = "pglite";
        const fixture = await scaffoldTask(db, { withWorker: false });
        const frames: string[] = [];
        unsubscribe = registerUiTaskSubscriber(
          fixture.taskId,
          {
            readyState: 1,
            send: (frame: string) => frames.push(frame),
          } as never,
          "verbose",
          {
            membershipId: fixture.membershipId,
            accountId: fixture.accountId,
            userId: fixture.userId,
            projectId: fixture.projectId,
          },
        );
        const caller = e2eRouter.createCaller(context(db, fixture));
        const scope = { projectId: fixture.projectId, taskId: fixture.taskId };
        const attempt = await caller.seedSubmittedRepositoryResult({
          ...scope,
          coordinatorAgentId: fixture.coordinator.id,
          summary: "Result merge fixture",
          branch: "task/e2e-result-merge",
          headSha: "a".repeat(40),
          publicationState: "designated",
        });
        await caller.setResultMergeHold({ ...scope, hold: true });
        heldTaskId = fixture.taskId;
        const commandId = `e2e-result-merge-${outcome}`;
        await acceptAndMergeResult(db, {
          ...scope,
          resultId: attempt.resultId,
          attemptId: attempt.attemptId,
          actorUserId: fixture.userId,
          commandId,
        });
        const [command] = await db
          .select()
          .from(resultMemberMergeCommands)
          .where(eq(resultMemberMergeCommands.commandId, commandId));
        expect(command).toMatchObject({ state: "pending", claimToken: null });
        const [effect] = await db
          .select()
          .from(taskEffects)
          .where(eq(taskEffects.target, command?.id ?? "missing"));
        if (!effect) throw new Error("Expected the admitted Result merge effect");
        expect(await handleResultMemberMergeEffect(db, effect)).toMatchObject({
          outcome: "retryable",
        });
        await expect(
          caller.settleResultMergeCommand({ ...scope, commandId: "missing", outcome }),
        ).rejects.toMatchObject({ code: "NOT_FOUND" });
        const settlement = { ...scope, commandId, outcome };
        const expectedState = outcome === "merged" ? "committed" : "abandoned";
        await expect(caller.settleResultMergeCommand(settlement)).resolves.toMatchObject({
          commandId,
          state: expectedState,
          attemptId: attempt.attemptId,
        });
        await expect(caller.settleResultMergeCommand(settlement)).resolves.toMatchObject({
          state: expectedState,
        });
        const decisions = await db
          .select()
          .from(events)
          .where(and(eq(events.taskId, fixture.taskId), eq(events.eventType, "UserResultDecision")))
          .orderBy(events.id);
        expect(decisions.map((event) => event.payload)).toEqual([
          {
            type: "UserResultDecision",
            userId: fixture.userId,
            commandId,
            resultId: attempt.resultId,
            attemptId: attempt.attemptId,
            decision: "merge_requested",
          },
          {
            type: "UserResultDecision",
            userId: fixture.userId,
            commandId,
            resultId: attempt.resultId,
            attemptId: attempt.attemptId,
            ...(outcome === "merged"
              ? { decision: "merged" }
              : { decision: "merge_failed", reason: "Merge could not be sent to GitHub. Retry" }),
          },
        ]);
        const [result] = await db
          .select()
          .from(taskResults)
          .where(eq(taskResults.id, attempt.resultId));
        expect(result?.state).toBe(outcome === "merged" ? "accepted" : "open");
        expect(sendRuntimeCommand).not.toHaveBeenCalled();
        const terminalDecision = outcome === "merged" ? "merged" : "merge_failed";
        expect(
          frames.filter(
            (frame) =>
              frame.includes('"eventType":"UserResultDecision"') &&
              frame.includes(`"decision":"${terminalDecision}"`),
          ),
        ).toHaveLength(1);
        await caller.setResultMergeHold({ ...scope, hold: false });
      } finally {
        unsubscribe?.();
        if (heldTaskId) setResultMemberMergeHoldForE2e(heldTaskId, false);
        await destroyTestDatabase(pglite);
      }
    },
  );
  it("rejects both seams outside the E2E server", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      delete process.env.E2E_DB;
      const fixture = await scaffoldTask(db, { withWorker: false });
      const caller = e2eRouter.createCaller(context(db, fixture));
      const scope = { projectId: fixture.projectId, taskId: fixture.taskId };
      await expect(caller.setResultMergeHold({ ...scope, hold: true })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        caller.settleResultMergeCommand({ ...scope, commandId: "any", outcome: "merged" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

it.each(["rejected", "ambiguous"] as const)(
  "seeds a published command-owned decision alongside the %s merge issue",
  async (outcome) => {
    const { db, pglite } = await createTestDatabase();
    let unsubscribe: (() => void) | undefined;
    try {
      process.env.E2E_DB = "pglite";
      const fixture = await scaffoldTask(db, { withWorker: false });
      const caller = e2eRouter.createCaller(context(db, fixture));
      const scope = { projectId: fixture.projectId, taskId: fixture.taskId };
      const attempt = await caller.seedSubmittedRepositoryResult({
        ...scope,
        coordinatorAgentId: fixture.coordinator.id,
        summary: "Member merge outcome fixture",
        branch: "task/e2e-merge-issue",
        headSha: "a".repeat(40),
        publicationState: "designated",
      });
      const frames: string[] = [];
      unsubscribe = registerUiTaskSubscriber(
        fixture.taskId,
        {
          readyState: 1,
          send: (frame: string) => {
            frames.push(frame);
          },
        } as never,
        "concise",
        {
          membershipId: fixture.membershipId,
          accountId: fixture.accountId,
          userId: fixture.userId,
          projectId: fixture.projectId,
        },
      );
      const { commandId } = await caller.seedMemberMergeOutcome({
        ...scope,
        outcome,
        message: "The protected branch refused the merge",
      });
      const [command] = await db
        .select()
        .from(resultMemberMergeCommands)
        .where(eq(resultMemberMergeCommands.commandId, commandId));
      expect(command).toMatchObject({
        commandId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        actorUserId: fixture.userId,
        state: outcome === "rejected" ? "rejected" : "pending",
      });
      const [decision] = await db
        .select()
        .from(events)
        .where(and(eq(events.taskId, fixture.taskId), eq(events.eventType, "UserResultDecision")));
      const expected = {
        type: "UserResultDecision",
        decision: "merge_requested",
        commandId,
        resultId: attempt.resultId,
        attemptId: attempt.attemptId,
        userId: fixture.userId,
      };
      expect(decision).toMatchObject({
        source: "user",
        agentId: null,
        dedupeKey: `user-result-decision:${commandId}:merge_requested`,
        payload: expected,
      });
      const published = frames.flatMap((frame) => {
        const wire = parseUiEventWireJson(frame);
        return wire?.payload.type === "UserResultDecision" ? [wire] : [];
      });
      expect(published).toHaveLength(1);
      expect(published[0]?.payload).toEqual(expected);
      const view = await loadResultTaskViewById(db, {
        projectId: fixture.projectId,
        resultId: attempt.resultId,
      });
      expect(view?.mergeIssue).toMatchObject({
        commandId,
        kind: outcome === "rejected" ? "rejected" : "unresolved",
      });
      expect(sendRuntimeCommand).not.toHaveBeenCalled();
    } finally {
      unsubscribe?.();
      await destroyTestDatabase(pglite);
    }
  },
);
