import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";

import { matchesModelLiteral, modelMatchSpecificity } from "@/lib/agent-rules";
import { DEFAULT_POLL_GUARDRAIL_SETTINGS } from "@/lib/guardrails";
import { pollGuardrailEpisodes } from "@/server/db/schema";
import { rulesRouter } from "@/server/trpc/routers/rules";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask } from "../helpers/fixtures";

type Scaffold = Awaited<ReturnType<typeof scaffoldTask>>;

function callerFor(db: TestDb, scaffold: Scaffold) {
  return rulesRouter.createCaller({
    db,
    session: {
      session: {
        id: "rules-session",
        userId: scaffold.userId,
        expiresAt: new Date(Date.now() + 86_400_000),
        token: "test",
        createdAt: new Date(),
        updatedAt: new Date(),
        activeOrganizationId: scaffold.accountId,
      },
      user: {
        id: scaffold.userId,
        name: "rules-test",
        email: `${scaffold.userId}@test.local`,
        emailVerified: true,
        image: null,
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    },
  });
}

describe("rules router", () => {
  let db: TestDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  let owner: Scaffold;
  let other: Scaffold;

  beforeAll(async () => {
    ({ db, pglite } = await createTestDatabase());
    owner = await scaffoldTask(db, { taskNumber: 1, taskSlug: "rules-owner" });
    other = await scaffoldTask(db, { taskNumber: 2, taskSlug: "rules-other" });
  });

  afterAll(async () => {
    await destroyTestDatabase(pglite);
  });

  it("manages literal model matchers and rejects duplicate matchers", async () => {
    const caller = callerFor(db, owner);
    const outsider = callerFor(db, other);
    const created = await caller.createProjectModel({
      projectId: owner.projectId,
      modelMatch: "  anthropic/claude-opus-4-6  ",
      autoCompactTokens: 300_000,
      maxCompactions: 3,
    });
    expect(created).toMatchObject({
      modelMatch: "anthropic/claude-opus-4-6",
      autoCompactTokens: 300_000,
      maxCompactions: 3,
      enabled: true,
    });
    await expect(
      caller.createProjectModel({
        projectId: owner.projectId,
        modelMatch: "anthropic/claude-opus-4-6",
        autoCompactTokens: 400_000,
        maxCompactions: 4,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const updated = await caller.updateProjectModel({
      projectId: owner.projectId,
      id: created.id,
      autoCompactTokens: 450_000,
      maxCompactions: 5,
    });
    expect(updated).toMatchObject({ autoCompactTokens: 450_000, maxCompactions: 5 });
    expect(
      (
        await caller.toggleProjectModel({
          projectId: owner.projectId,
          id: created.id,
          enabled: false,
        })
      ).enabled,
    ).toBe(false);
    expect(await caller.listProjectModels({ projectId: owner.projectId })).toHaveLength(1);
    await expect(outsider.listProjectModels({ projectId: owner.projectId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      caller.updateProjectModel({
        projectId: owner.projectId,
        id: created.id,
        autoCompactTokens: 99_000,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await caller.deleteProjectModel({ projectId: owner.projectId, id: created.id });
    expect(await caller.listProjectModels({ projectId: owner.projectId })).toEqual([]);
  });

  it("persists a CSV model policy without a runtime catalog", async () => {
    const caller = callerFor(db, owner);
    const created = await caller.createProjectModel({
      projectId: owner.projectId,
      modelMatch: "  sol, astra  ",
      autoCompactTokens: 300_000,
      maxCompactions: 3,
    });
    expect(created.modelMatch).toBe("sol, astra");
    expect(await caller.listProjectModels({ projectId: owner.projectId })).toContainEqual(created);
    await caller.deleteProjectModel({ projectId: owner.projectId, id: created.id });
  });

  it("allows an empty matcher without any runtime model record", async () => {
    const caller = callerFor(db, owner);
    const created = await caller.createProjectModel({
      projectId: owner.projectId,
      modelMatch: "  ",
      autoCompactTokens: 300_000,
      maxCompactions: 3,
    });
    expect(created.modelMatch).toBe("");
    await caller.deleteProjectModel({ projectId: owner.projectId, id: created.id });
  });

  it("supports isolated prompt-rule CRUD, toggle, exact reorder, six audiences, and free-text model substrings", async () => {
    const caller = callerFor(db, owner);
    const outsider = callerFor(db, other);
    const first = await caller.createPromptRule({
      projectId: owner.projectId,
      name: "  General safety  ",
      content: "  Keep changes focused.  ",
      modelMatch: "  OPU, sol  ",
      audienceMask: 63,
    });
    const second = await caller.createPromptRule({
      projectId: owner.projectId,
      name: "Review changes",
      content: "Review before committing.",
      modelMatch: "",
      audienceMask: 1,
    });
    expect(first).toMatchObject({
      name: "General safety",
      content: "Keep changes focused.",
      modelMatch: "OPU, sol",
      audienceMask: 63,
      enabled: true,
      position: 0,
    });
    expect(second.position).toBe(1);

    await caller.reorderPromptRules({
      projectId: owner.projectId,
      orderedIds: [second.id, first.id],
    });
    expect(
      (await caller.listPromptRules({ projectId: owner.projectId })).map((rule) => rule.id),
    ).toEqual([second.id, first.id]);
    expect(
      (await caller.togglePromptRule({ projectId: owner.projectId, id: first.id, enabled: false }))
        .enabled,
    ).toBe(false);
    expect(
      (
        await caller.updatePromptRule({
          projectId: owner.projectId,
          id: first.id,
          modelMatch: "  sonnet-4.5, astra  ",
        })
      ).modelMatch,
    ).toBe("sonnet-4.5, astra");

    await expect(
      caller.reorderPromptRules({ projectId: owner.projectId, orderedIds: [first.id] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.createPromptRule({
        projectId: owner.projectId,
        name: "x".repeat(201),
        content: "x",
        modelMatch: "",
        audienceMask: 1,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.createPromptRule({
        projectId: owner.projectId,
        name: "empty audience",
        content: "x",
        modelMatch: "",
        audienceMask: 0,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(outsider.listPromptRules({ projectId: owner.projectId })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    await expect(
      caller.updatePromptRule({ projectId: other.projectId, id: first.id, name: "cross-project" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await caller.deletePromptRule({ projectId: owner.projectId, id: first.id });
    expect(
      (await caller.listPromptRules({ projectId: owner.projectId })).map((rule) => rule.id),
    ).toEqual([second.id]);
  });

  it("supports command-denial CRUD, portable-prefix validation, toggle, and stable reorder", async () => {
    const caller = callerFor(db, owner);
    const first = await caller.createCommandDenial({
      projectId: owner.projectId,
      name: "Force push",
      reason: "Do not rewrite shared history.",
      commandPrefix: ["git", "push", "--force"],
      modelMatch: "sol, astra",
      audienceMask: 63,
    });
    const second = await caller.createCommandDenial({
      projectId: owner.projectId,
      name: "Delete root",
      reason: "Destructive.",
      commandPrefix: ["rm", "-rf", "/"],
      modelMatch: "",
      audienceMask: 4,
    });
    if (!first || !second) throw new Error("Command denial insert did not return a row");
    expect(first.modelMatch).toBe("sol, astra");
    expect(
      (await caller.listCommandDenials({ projectId: owner.projectId })).find(
        (row) => row.id === first.id,
      )?.modelMatch,
    ).toBe("sol, astra");
    expect(first.position).toBe(0);
    expect(second.position).toBe(1);
    await caller.reorderCommandDenials({
      projectId: owner.projectId,
      orderedIds: [second.id, first.id],
    });
    expect(
      (await caller.listCommandDenials({ projectId: owner.projectId })).map((row) => row.id),
    ).toEqual([second.id, first.id]);
    expect(
      (
        await caller.toggleCommandDenial({
          projectId: owner.projectId,
          id: second.id,
          enabled: false,
        })
      )?.enabled,
    ).toBe(false);
    expect(
      (
        await caller.updateCommandDenial({
          projectId: owner.projectId,
          id: first.id,
          commandPrefix: ["git", "push", "--force-with-lease"],
          reason: "Use a reviewed merge instead.",
        })
      )?.commandPrefix,
    ).toEqual(["git", "push", "--force-with-lease"]);
    await expect(
      caller.createCommandDenial({
        projectId: owner.projectId,
        name: "Shell syntax",
        reason: "invalid portable token",
        commandPrefix: ["rm", "$(pwd)"],
        modelMatch: "",
        audienceMask: 1,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await caller.deleteCommandDenial({ projectId: owner.projectId, id: second.id });
    expect(await caller.listCommandDenials({ projectId: owner.projectId })).toHaveLength(1);
  });

  it("increments poll revisions only for changes and resolves only the project's active episodes", async () => {
    const caller = callerFor(db, owner);
    expect(await caller.getPollSettings({ projectId: owner.projectId })).toEqual(
      DEFAULT_POLL_GUARDRAIL_SETTINGS,
    );

    const now = new Date();
    await db.insert(pollGuardrailEpisodes).values([
      {
        id: "rules-owner-episode",
        taskId: owner.taskId,
        agentId: owner.coordinator.id,
        audience: "coordinator",
        turnIncarnationId: "owner-turn",
        turnEpoch: 0,
        settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
        firstPollAt: now,
        lastPollAt: now,
        consecutivePolls: 3,
        interruptDueAt: new Date(now.getTime() + 500),
        actions: {
          interrupt: {
            version: 1,
            status: "pending",
            requestedAt: now.toISOString(),
            triggerEventId: null,
            runLength: 3,
            runtimeId: null,
            pid: null,
            claimAttempts: 0,
          },
        },
      },
      {
        id: "rules-other-episode",
        taskId: other.taskId,
        agentId: other.coordinator.id,
        audience: "coordinator",
        turnIncarnationId: "other-turn",
        turnEpoch: 0,
        settingsSnapshot: DEFAULT_POLL_GUARDRAIL_SETTINGS,
        firstPollAt: now,
        lastPollAt: now,
        consecutivePolls: 3,
      },
    ]);

    const changed = await caller.updatePollSettings({
      projectId: owner.projectId,
      expectedRevision: 0,
      mode: "nudge",
      audienceMask: 63,
      windowMs: 60_000,
      nudgeThreshold: 6,
      interruptThreshold: 8,
      interruptDelayMs: 500,
    });
    expect(changed.revision).toBe(1);
    const episodes = await db.select().from(pollGuardrailEpisodes);
    expect(episodes.find((episode) => episode.id === "rules-owner-episode")).toMatchObject({
      endReason: "settings_changed",
      actions: { interrupt: { status: "skipped", outcome: "settings_changed" } },
    });
    expect(episodes.find((episode) => episode.id === "rules-other-episode")?.endedAt).toBeNull();

    await db.insert(pollGuardrailEpisodes).values({
      id: "rules-owner-noop-episode",
      taskId: owner.taskId,
      agentId: owner.coordinator.id,
      audience: "coordinator",
      turnIncarnationId: "owner-turn-2",
      turnEpoch: 1,
      settingsSnapshot: changed,
      firstPollAt: now,
      lastPollAt: now,
      consecutivePolls: 3,
    });
    const noOp = await caller.updatePollSettings({
      projectId: owner.projectId,
      expectedRevision: 0,
      mode: "nudge",
      audienceMask: 63,
      windowMs: 60_000,
      nudgeThreshold: 6,
      interruptThreshold: 8,
      interruptDelayMs: 500,
    });
    expect(noOp.revision).toBe(1);
    expect(
      (
        await db
          .select()
          .from(pollGuardrailEpisodes)
          .where(eq(pollGuardrailEpisodes.id, "rules-owner-noop-episode"))
      )[0]?.endedAt,
    ).toBeNull();

    await expect(
      caller.updatePollSettings({
        projectId: owner.projectId,
        expectedRevision: 0,
        mode: "off",
        audienceMask: 0,
        windowMs: 60_000,
        nudgeThreshold: 6,
        interruptThreshold: 8,
        interruptDelayMs: 500,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      caller.updatePollSettings({
        projectId: owner.projectId,
        expectedRevision: 1,
        mode: "nudge",
        audienceMask: 0,
        windowMs: 60_000,
        nudgeThreshold: 6,
        interruptThreshold: 8,
        interruptDelayMs: 500,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("CSV model matching", () => {
  it.each([
    ["gpt-6-sol", "sol, astra", true, 3],
    ["gpt-6-astra", "sol, astra", true, 5],
    ["gpt-6-luna", "sol, astra", false, -1],
    ["GPT-6-SOL", " , sol , SOL, , astra, ", true, 3],
    ["gpt-6-sol", "gpt, sol, gpt-6-sol, much-longer-unrelated", true, 9],
    ["anything", "  , ,  ", true, 0],
    ["anything", "", true, 0],
    ["anything", null, true, 0],
    ["anything", undefined, true, 0],
    ["gpt-6-sol", "sol*, astra?", false, -1],
    ["literal*model", "literal*, astra", true, 8],
  ])("matches %s against %s", (model, filter, matches, specificity) => {
    expect(matchesModelLiteral(model, filter)).toBe(matches);
    expect(modelMatchSpecificity(model, filter)).toBe(specificity);
  });

  it("keeps the total filter length limit", () => {
    expect(() => matchesModelLiteral("sol", "x".repeat(256))).toThrow("255");
  });
});
