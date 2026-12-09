import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { runtimes, workflows, members } from "@/server/db/schema";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";
import { createTestRuntime } from "../helpers/runtime-fixtures";
import {
  assessRuntimeDispatchability,
  assessRuntimeDispatchabilityFor,
  resolveWorkflowRoleConfigs,
  lockRuntimeForRouting,
} from "@/server/engine/runtime-dispatchability";
import {
  storedForgeAutomationChoicesSchema,
  forgeAutomationChoicesSchema,
  sameForgeAutomationChoices,
} from "@/lib/forge-automation";

const CONNECTED_RUNTIME = {
  status: "connected" as const,
  availableAdapters: [
    { id: "claude" as const, name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
  ],
};
const roleConfigs = [{ name: "Coordinator", config: { type: "claude" as const, model: "sonnet" } }];

describe("runtime dispatchability", () => {
  it("requires a runtime", () => {
    expect(assessRuntimeDispatchability({ runtime: null, roleConfigs })).toEqual({
      kind: "blocked",
      reason: "no_runtime_bound",
    });
  });
  it.each(["connected", "idle", "queued"] as const)("accepts compatible %s runtimes", (status) => {
    expect(
      assessRuntimeDispatchability({ runtime: { ...CONNECTED_RUNTIME, status }, roleConfigs }),
    ).toEqual({ kind: "ready" });
  });
  it("disconnection is degraded, not blocked", () => {
    expect(
      assessRuntimeDispatchability({
        runtime: { ...CONNECTED_RUNTIME, status: "disconnected" },
        roleConfigs,
      }),
    ).toEqual({ kind: "degraded", reason: "runtime_disconnected" });
  });
  it("names incompatible roles before reporting disconnection", () => {
    expect(
      assessRuntimeDispatchability({
        runtime: { status: "disconnected", availableAdapters: [] },
        roleConfigs,
      }),
    ).toEqual({
      kind: "blocked",
      reason: "models_unavailable",
      detail: "Coordinator (claude/sonnet)",
    });
  });
});

describe("task coordinator override resolution", () => {
  it.each([
    { defaultModel: "missing", overrideModel: "sonnet", expected: "ready" },
    { defaultModel: "sonnet", overrideModel: "missing", expected: "blocked" },
  ])(
    "resolves $overrideModel instead of $defaultModel for dispatchability",
    async ({ defaultModel, overrideModel, expected }) => {
      const { db, pglite } = await createTestDatabase();
      try {
        const s = await scaffoldTask(db);
        const [workflow] = await db.select().from(workflows).where(eq(workflows.id, s.workflowId));
        if (!workflow) throw new Error("Missing workflow");
        workflow.agentOverrides = {
          [s.coordinatorRoleId]: { type: "claude", model: defaultModel },
        };
        await db
          .update(workflows)
          .set({ agentOverrides: workflow.agentOverrides })
          .where(eq(workflows.id, workflow.id));
        const override = { type: "claude" as const, model: overrideModel };
        const { runtimeId } = await createTestRuntime(db, {
          accountId: s.accountId,
          availableAdapters: [
            { id: "claude", name: "Claude", models: [{ efforts: [], id: "sonnet" }] },
          ],
        });
        const roleConfigs = await resolveWorkflowRoleConfigs(
          db,
          workflow,
          { [s.workerRoleId]: { type: "claude", model: "sonnet" } },
          override,
        );
        expect(roleConfigs.map((role) => role.config)).toContainEqual(override);
        await db.update(runtimes).set({ status: "connected" }).where(eq(runtimes.id, runtimeId));
        const assessment = await assessRuntimeDispatchabilityFor(db, {
          projectId: s.projectId,
          runtimeId,
          workflowId: workflow.id,
          coordinatorAgentOverride: override,
          workerAgentOverrides: { [s.workerRoleId]: { type: "claude", model: "sonnet" } },
        });
        expect(assessment.kind).toBe(expected);
        if (assessment.kind === "blocked") expect(assessment.reason).toBe("models_unavailable");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("locked routing runtime eligibility", () => {
  it("checks picker eligibility, creator ownership, scope, and membership on locked facts", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db);
      const other = await scaffoldTask(db);
      const { runtimeId } = await createTestRuntime(db, {
        accountId: s.accountId,
        assigneeUserId: s.userId,
      });
      const input: Parameters<typeof lockRuntimeForRouting>[1] = {
        runtimeId,
        projectId: s.projectId,
        accountId: s.accountId,
        actorUserId: s.userId,
        creatorUserId: s.userId,
      };
      const check = (overrides: Partial<typeof input> = {}) =>
        db.transaction((tx) => lockRuntimeForRouting(tx, { ...input, ...overrides }));
      expect((await check()).kind).toBe("ready");
      expect(await check({ actorUserId: other.userId })).toEqual({
        kind: "blocked",
        reason: "runtime_ineligible",
      });
      expect(await check({ creatorUserId: other.userId })).toEqual({
        kind: "blocked",
        reason: "runtime_ineligible",
      });
      expect((await check({ actorUserId: null })).kind).toBe("ready");
      const foreign = await scaffoldTask(db);
      await db
        .update(runtimes)
        .set({ accountId: foreign.accountId })
        .where(eq(runtimes.id, runtimeId));
      expect(await check()).toEqual({ kind: "blocked", reason: "runtime_ineligible" });
      await db.update(runtimes).set({ accountId: s.accountId }).where(eq(runtimes.id, runtimeId));
      await db.delete(members).where(eq(members.userId, s.userId));
      expect(await check()).toEqual({ kind: "blocked", reason: "runtime_ineligible" });
      expect(await check({ runtimeId: "missing" })).toEqual({
        kind: "blocked",
        reason: "no_runtime_bound",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Forge saved runtime repair contract", () => {
  it("accepts null saved choices, rejects null input and compares saved null choices", () => {
    const saved = {
      runtimeId: null,
      implementWorkflowId: "code",
      converseWorkflowId: "chat",
      runAsUserId: "user",
    };
    expect(storedForgeAutomationChoicesSchema.parse(saved)).toEqual(saved);
    expect(forgeAutomationChoicesSchema.safeParse(saved).success).toBe(false);
    expect(sameForgeAutomationChoices(saved, { ...saved })).toBe(true);
    expect(sameForgeAutomationChoices(saved, { ...saved, runtimeId: "runtime" })).toBe(false);
  });
});
