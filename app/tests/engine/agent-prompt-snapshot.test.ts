import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { defaultProjectRemote, retireProjectRemote } from "@/server/git/project-remotes";
import { attachFixtureRepository } from "../helpers/fixtures";
import { loadAgentManagerAuthority } from "@/server/engine/manager-authority";
import { seedProjectGitToken } from "../helpers/secrets";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { audienceMaskFromNames } from "@/lib/guardrails";
import {
  agents,
  tasks,
  taskChannels,
  agentRules,
  memories,
  memoryKinds,
  projectCommandGuardrails,
  projectLinks,
  projects,
  roles,
  MEMORY_VISIBILITY_ALL,
} from "@/server/db/schema";
import {
  isCompatibleAgentLaunchSessionAdvance,
  prepareAgentLaunch,
} from "@/server/engine/agent-launch";
import { classifyAgentAudience, loadAgentRuleContext } from "@/server/engine/agent-rule-prompts";
import { buildCoordinatorInitialPrompt } from "@/server/engine/lifecycle";
import { removalPending, requestAgentDataRemoval } from "@/server/engine/agent-data-removal";
import { settleAgentDataRemoval } from "@/server/engine/agent-data-removal-settlement";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { hostExecutionTarget, scaffoldTask, scopedExecutionTarget } from "../helpers/fixtures";
import type { TestDb } from "../helpers/db";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];

beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
});

afterAll(async () => {
  await destroyTestDatabase(pglite);
});

describe("agent prompt snapshots", () => {
  it("preserves legacy runtime manager audience, command policy and resumed snapshots without promoting colleagues", async () => {
    const s = await scaffoldTask(db, { withWorker: true });
    await db
      .update(projects)
      .set({ managerRoleId: s.coordinatorRoleId })
      .where(eq(projects.id, s.projectId));
    await db.update(tasks).set({ kind: "manager", workflowId: null }).where(eq(tasks.id, s.taskId));
    await db
      .update(agents)
      .set({ wireName: "manager", source: "runtime" })
      .where(eq(agents.id, s.coordinator.id));
    if (!s.worker) throw new Error("missing worker");
    await db
      .update(agents)
      .set({ roleId: s.coordinatorRoleId, source: "runtime" })
      .where(eq(agents.id, s.worker.id));
    await db.insert(projectCommandGuardrails).values([
      {
        id: ulid(),
        projectId: s.projectId,
        name: "Manager deny",
        reason: "Manager policy",
        commandPrefix: ["git", "push"],
        modelMatch: "",
        audienceMask: audienceMaskFromNames(["manager"]),
        position: 0,
      },
      {
        id: ulid(),
        projectId: s.projectId,
        name: "Worker deny",
        reason: "Worker policy",
        commandPrefix: ["sudo"],
        modelMatch: "",
        audienceMask: audienceMaskFromNames(["worker"]),
        position: 1,
      },
    ]);
    expect(await loadAgentManagerAuthority(db, s.coordinator.id)).toBe(true);
    expect(await loadAgentManagerAuthority(db, s.worker.id)).toBe(false);
    const config = { type: "claude" as const, model: "opus" };
    const first = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt: () => Promise.resolve("Legacy manager prompt"),
    });
    expect(first.fingerprint.audience).toBe("manager");
    expect(first.guardrailPolicy.commandPrefixes).toEqual([["git", "push"]]);
    expect(first.guardrailPolicy.commandLabels).toEqual([
      { name: "Manager deny", reason: "Manager policy" },
    ]);
    await db
      .update(agents)
      .set({ sessionId: "legacy-manager-session" })
      .where(eq(agents.id, s.coordinator.id));
    const renderPrompt = vi.fn(() => Promise.resolve("Do not replace"));
    const resumed = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt,
      preparedPrompt: "Do not replace",
    });
    expect(resumed.initialPrompt).toBe("Legacy manager prompt");
    expect(resumed.fingerprint.audience).toBe("manager");
    expect(resumed.guardrailPolicy).toEqual(first.guardrailPolicy);
    expect(renderPrompt).not.toHaveBeenCalled();
    const worker = await prepareAgentLaunch(db, {
      agentId: s.worker.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt: () => Promise.resolve("Worker prompt"),
    });
    expect(worker.fingerprint.audience).toBe("worker");
    expect(worker.guardrailPolicy.commandPrefixes).toEqual([["sudo"]]);
    // Even an exact manager wire name is not legacy manager identity in an ordinary workflow.
    await db
      .update(tasks)
      .set({ kind: "regular", workflowId: s.workflowId })
      .where(eq(tasks.id, s.taskId));
    await db
      .update(agents)
      .set({ sessionId: null, promptSnapshot: null, promptSnapshotFingerprint: null })
      .where(eq(agents.id, s.coordinator.id));
    const workerLaunch = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt: () => Promise.resolve("Worker prompt"),
    });
    expect(workerLaunch.fingerprint.audience).toBe("worker");
    expect(await loadAgentManagerAuthority(db, s.coordinator.id)).toBe(false);
    await db.update(roles).set({ isValidator: true }).where(eq(roles.id, s.coordinatorRoleId));
    const validatorLaunch = await prepareAgentLaunch(db, {
      agentId: s.worker.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt: () => Promise.resolve("Validator prompt"),
    });
    expect(validatorLaunch.fingerprint.audience).toBe("validator");
    expect(await loadAgentManagerAuthority(db, s.worker.id)).toBe(false);
  });

  it("shares one authorized prompt scope without retaining authority across preparations", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const [project] = await db.select().from(projects).where(eq(projects.id, s.projectId));
    if (!project) throw new Error("missing project fixture");
    const opts = {
      hostProjectId: s.projectId,
      accountId: project.accountId,
      audience: "coordinator" as const,
      model: "opus",
    };
    const observed = observeTestDatabase(pglite);
    const context = await loadAgentRuleContext(observed.db, opts);
    expect(context.readProjects).toEqual([
      { id: s.projectId, slug: project.slug, projected: false },
    ]);
    expect(observed.queries).toHaveLength(1);
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, s.projectId));
    await expect(loadAgentRuleContext(db, opts)).rejects.toThrow("Memory project is unavailable");
  });

  it("requires a directed live same-account grant for the combined prompt scope", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const targetId = ulid();
    await db.insert(projects).values({
      id: targetId,
      accountId: s.accountId,
      slug: "scope-target",
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: targetId },
      { repoUrl: "https://github.com/o/scope-target", defaultBranch: "main", forgeRepoId: "123" },
    );
    const opts = {
      hostProjectId: s.projectId,
      accountId: s.accountId,
      projectedProjectId: targetId,
      audience: "coordinator" as const,
      model: "opus",
    };
    await expect(loadAgentRuleContext(db, opts)).rejects.toThrow("Memory project is unavailable");
    await db.insert(projectLinks).values({
      accountId: s.accountId,
      sourceProjectId: targetId,
      targetProjectId: s.projectId,
      id: ulid(),
    });
    await expect(loadAgentRuleContext(db, opts)).rejects.toThrow("Memory project is unavailable");
    await db.insert(projectLinks).values({
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: targetId,
      id: ulid(),
    });
    expect(
      (await loadAgentRuleContext(db, opts)).readProjects.map((project) => project.id),
    ).toEqual([targetId, s.projectId]);
    await db
      .update(projects)
      .set({ canvasDeletionStartedAt: new Date() })
      .where(eq(projects.id, targetId));
    await expect(loadAgentRuleContext(db, opts)).rejects.toThrow("Memory project is unavailable");
  });

  it("rebuilds channel guidance for a new launch and keeps an established session snapshot", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const config = { type: "claude" as const, model: "opus" };
    const renderPrompt = async () => {
      const { listTaskChannelDescriptions, renderChannelSection } =
        await import("@/server/engine/messages/channels");
      return renderChannelSection(await listTaskChannelDescriptions(db, s.taskId));
    };
    await db.insert(taskChannels).values({
      taskId: s.taskId,
      provider: "fixture",
      kind: "public",
      logicalKey: "web",
      coordinates: {},
      result: false,
    });
    const observed = observeTestDatabase(pglite);
    const launch = await prepareAgentLaunch(observed.db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt,
    });
    const writes = observed.queries.filter((query) => query.sql.startsWith('update "agents"'));
    expect(writes).toHaveLength(1);
    expect(writes[0]?.sql).toContain('"prompt_snapshot"');
    expect(writes[0]?.sql).toContain('"turn_incarnation_id"');
    expect(launch.initialPrompt).toContain("fixture/public");
    await db
      .update(agents)
      .set({ sessionId: "established-session" })
      .where(eq(agents.id, s.coordinator.id));
    await db.insert(taskChannels).values({
      taskId: s.taskId,
      provider: "fixture",
      kind: "new-channel",
      logicalKey: "new",
      coordinates: {},
    });
    const resumed = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt,
    });
    expect(resumed.initialPrompt).toBe(launch.initialPrompt);
    await db.update(agents).set({ sessionId: null }).where(eq(agents.id, s.coordinator.id));
    const rebuilt = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt,
    });
    expect(rebuilt.initialPrompt).toContain("fixture/new-channel");
  });

  it("keeps forge browsing guidance in an established session snapshot, but rechecks the connection for a new launch", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const remote = await defaultProjectRemote(db, s);
    if (!remote) throw new Error("Missing fixture attachment");
    const agentConfig = { type: "claude" as const, model: "opus" };
    const renderPrompt = async () =>
      buildCoordinatorInitialPrompt(db, {
        taskId: s.taskId,
        projectId: s.projectId,
        roleId: s.coordinatorRoleId,
        executionTarget: await hostExecutionTarget(db, s.projectId),
        adapterType: "claude",
      });
    const launch = () =>
      prepareAgentLaunch(db, {
        agentId: s.coordinator.id,
        executionGeneration: 0,
        agentConfig,
        renderPrompt,
      });
    const browse = 'list_channels {source:"forge"}';
    const first = await launch();
    expect(first.initialPrompt).toContain(browse);

    await db
      .update(agents)
      .set({ sessionId: "established-forge-session" })
      .where(eq(agents.id, s.coordinator.id));
    await db.transaction((tx) => retireProjectRemote(tx, remote, "retiring"));
    expect((await launch()).initialPrompt).toBe(first.initialPrompt);
    await db.update(agents).set({ sessionId: null }).where(eq(agents.id, s.coordinator.id));
    expect((await launch()).initialPrompt).not.toContain(browse);
  });

  it("prepares a materialized prompt without invoking a rendering callback", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const renderPrompt = vi.fn(() => Promise.reject(new Error("unexpected rendering I/O")));
    const observed = observeTestDatabase(pglite);
    const launch = await prepareAgentLaunch(observed.db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: { type: "claude", model: "opus" },
      preparedPrompt: "materialized launch",
      renderPrompt,
    });
    expect(launch.initialPrompt).toBe("materialized launch");
    expect(renderPrompt).not.toHaveBeenCalled();
    const families = [
      /select [\s\S]* from "agents" inner join "tasks"/,
      /select [\s\S]* from "tasks" [\s\S]* for no key update/,
      /select [\s\S]* from "task_states" [\s\S]* for update/,
      /select [\s\S]* from "agents" [\s\S]* for update/,
      /SELECT [\s\S]* AS unpaused/,
      /update "agents" set [\s\S]*"prompt_snapshot"[\s\S]*"turn_incarnation_id"/,
    ];
    expect(observed.queries).toHaveLength(families.length);
    for (const [index, family] of families.entries())
      expect(observed.queries[index]?.sql).toMatch(family);
  });

  it("classifies only compatible provisional promotion and replacement snapshots", () => {
    const fingerprint = {
      version: 1 as const,
      audience: "coordinator" as const,
      agentConfig: { type: "claude" as const, model: "opus", effort: null },
    };
    const prepared = {
      initialPrompt: "saved prompt",
      sessionId: "provisional-session",
      sessionProvisional: true,
      fingerprint,
    };
    const current = {
      sessionId: "provisional-session",
      sessionProvisional: false,
      promptSnapshot: "saved prompt",
      promptSnapshotFingerprint: fingerprint,
    };

    expect(isCompatibleAgentLaunchSessionAdvance(prepared, current)).toBe(true);
    expect(
      isCompatibleAgentLaunchSessionAdvance(prepared, {
        ...current,
        sessionId: "replacement-session",
        sessionProvisional: true,
      }),
    ).toBe(true);
    expect(
      isCompatibleAgentLaunchSessionAdvance(prepared, {
        ...current,
        promptSnapshot: "different prompt",
      }),
    ).toBe(false);
    expect(
      isCompatibleAgentLaunchSessionAdvance(
        { ...prepared, sessionProvisional: false },
        { ...current, sessionId: "unexpected-repin" },
      ),
    ).toBe(false);
  });

  /**
   * A stale generation-N preparation must not touch a row that a concurrent
   * fresh execution reset has already advanced to N+1.
   *
   * Session identity alone cannot separate the two: a fresh reset commits N+1
   * with `sessionId = null`, which is exactly the state the stale N caller also
   * matches. Without the generation fence the stale caller overwrites the
   * replacement's prompt snapshot AND its `turnIncarnationId`; the spawn
   * verifier then rejects only the stale caller's own spawn and never restores
   * the replacement's identity, so the live N+1 process has every signal
   * rejected on incarnation mismatch and the agent is stuck.
   */
  it("refuses to prepare a launch whose execution generation has been superseded", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const config = { type: "claude" as const, model: "opus" };

    const first = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: config,
      renderPrompt: () => Promise.resolve("generation-zero"),
    });

    // A fresh execution reset: generation advances and the session is cleared.
    await db
      .update(agents)
      .set({ executionGeneration: 1, sessionId: null })
      .where(eq(agents.id, s.coordinator.id));
    const replacement = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 1,
      agentConfig: config,
      renderPrompt: () => Promise.resolve("generation-one"),
    });
    expect(replacement.spawnIncarnationId).not.toBe(first.spawnIncarnationId);

    const renderer = vi.fn(() => Promise.resolve("stale-overwrite"));
    await expect(
      prepareAgentLaunch(db, {
        agentId: s.coordinator.id,
        executionGeneration: 0,
        agentConfig: config,
        renderPrompt: renderer,
      }),
    ).rejects.toThrow(/execution generation/);
    expect(renderer).not.toHaveBeenCalled();

    // The replacement's prompt AND incarnation are intact.
    const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(row?.promptSnapshot).toBe("generation-one");
    expect(row?.turnIncarnationId).toBe(replacement.spawnIncarnationId);
  });

  it("rematerializes without a session, then reuses the immutable session snapshot", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const config = { type: "claude" as const, model: "opus" };

    await expect(
      prepareAgentLaunch(db, {
        agentId: s.coordinator.id,
        executionGeneration: 0,
        agentConfig: config,
        renderPrompt: () => Promise.resolve("fresh-one"),
      }),
    ).resolves.toMatchObject({
      initialPrompt: "fresh-one",
      sessionId: undefined,
      sessionProvisional: false,
      sessionResumePolicy: "required",
    });

    await expect(
      prepareAgentLaunch(db, {
        agentId: s.coordinator.id,
        executionGeneration: 0,
        agentConfig: config,
        renderPrompt: () => Promise.resolve("fresh-two"),
      }),
    ).resolves.toMatchObject({ initialPrompt: "fresh-two", sessionId: undefined });

    await db
      .update(agents)
      .set({ sessionId: "provider-session", sessionProvisional: true })
      .where(eq(agents.id, s.coordinator.id));
    const renderer = vi.fn(() => Promise.resolve("must-not-render"));
    await expect(
      prepareAgentLaunch(db, {
        agentId: s.coordinator.id,
        executionGeneration: 0,
        agentConfig: config,
        renderPrompt: renderer,
      }),
    ).resolves.toMatchObject({
      initialPrompt: "fresh-two",
      sessionId: "provider-session",
      sessionProvisional: true,
      sessionResumePolicy: "provisional",
    });
    expect(renderer).not.toHaveBeenCalled();

    await expect(
      prepareAgentLaunch(db, {
        agentId: s.coordinator.id,
        executionGeneration: 0,
        agentConfig: { type: "claude", model: "sonnet" },
        renderPrompt: () => Promise.resolve("mismatch"),
      }),
    ).rejects.toThrow("fingerprint does not match");
  });

  it("reuses a persisted declarative spawn incarnation across preparation retries", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const spawnIncarnationId = crypto.randomUUID();
    const input = {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: { type: "claude" as const, model: "opus" },
      renderPrompt: () => Promise.resolve("durable launch"),
      spawnIncarnationId,
    };

    await expect(prepareAgentLaunch(db, input)).resolves.toMatchObject({
      spawnIncarnationId,
    });
    await expect(prepareAgentLaunch(db, input)).resolves.toMatchObject({
      spawnIncarnationId,
    });
    const [row] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id));
    expect(row?.turnIncarnationId).toBe(spawnIncarnationId);
  });

  it("clears the full snapshot triad when provider sessions are purged", async () => {
    const s = await scaffoldTask(db, { freezeGitExecution: true, withWorker: false });
    const { runtimeId } = await createTestRuntime(db, { accountId: s.accountId });
    await connectTestRuntime(db, runtimeId);
    const incarnation = crypto.randomUUID();
    await db
      .update(agents)
      .set({
        runtimeId,
        turnIncarnationId: incarnation,
        sessionId: "purged-session",
        sessionProvisional: true,
        promptSnapshot: "purged-prompt",
        promptSnapshotFingerprint: {
          version: 1,
          audience: "coordinator",
          agentConfig: { type: "claude", model: "opus", effort: null },
        },
      })
      .where(eq(agents.id, s.coordinator.id));

    await db.transaction((tx) =>
      requestAgentDataRemoval(tx, [{ agentId: s.coordinator.id, runtimeId, scope: "agent" }]),
    );
    const removal = await removalPending(db, runtimeId, s.coordinator.id);
    if (!removal) throw new Error("Missing agent data removal");
    await settleAgentDataRemoval(db, removal, { done: true });
    const row = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1))[0];
    expect(row?.sessionId).toBeNull();
    expect(row?.sessionProvisional).toBe(false);
    expect(row?.promptSnapshot).toBeNull();
    expect(row?.promptSnapshotFingerprint).toBeNull();
  });

  it("adopts a legacy null/null session snapshot once", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    await db
      .update(agents)
      .set({ sessionId: "legacy-session" })
      .where(eq(agents.id, s.coordinator.id));
    const renderPrompt = vi.fn(() => Promise.resolve("legacy-materialized"));

    const prepared = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: { type: "claude", model: "opus" },
      renderPrompt,
    });
    expect(prepared.initialPrompt).toBe("legacy-materialized");
    expect(prepared.sessionProvisional).toBe(false);
    expect(prepared.sessionResumePolicy).toBe("required");
    expect(renderPrompt).toHaveBeenCalledOnce();

    const row = (await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1))[0];
    expect(row?.promptSnapshot).toBe("legacy-materialized");
    expect(row?.promptSnapshotFingerprint).toMatchObject({ audience: "coordinator" });
  });

  it("prepares command policy from the host project only against the launch fingerprint", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const projectedId = ulid();
    await db.insert(projects).values({
      id: projectedId,
      accountId: s.accountId,
      slug: "policy-projected",
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: projectedId },
      {
        repoUrl: "https://github.com/o/policy-projected",
        defaultBranch: "main",
        forgeRepoId: "123",
      },
    );
    await seedProjectGitToken(db, {
      accountId: s.accountId,
      projectId: projectedId,
      plaintext: "t",
    });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: projectedId,
    });
    // Role scope BIRTHS the target; the agent then carries it as an immutable
    // read-only snapshot, and that snapshot is what the prompt reads.
    await db
      .update(roles)
      .set({ scopeProjectId: projectedId })
      .where(eq(roles.id, s.coordinatorRoleId));
    const coordinatorMask = audienceMaskFromNames(["coordinator"]);
    await db.insert(projectCommandGuardrails).values([
      {
        id: "projected-git-push",
        projectId: projectedId,
        name: "No push",
        reason: "test",
        commandPrefix: ["git", "push"],
        modelMatch: "sol, OPUS",
        audienceMask: coordinatorMask,
        position: 2,
      },
      {
        id: "projected-rm",
        projectId: projectedId,
        name: "No rm",
        reason: "test",
        commandPrefix: ["rm"],
        modelMatch: "",
        audienceMask: coordinatorMask,
        position: 3,
      },
      {
        id: "host-status",
        projectId: s.projectId,
        name: "No status",
        reason: "test",
        commandPrefix: ["git", "status"],
        modelMatch: "sol, OPUS",
        audienceMask: coordinatorMask,
        position: 2,
      },
      {
        id: "host-duplicate",
        projectId: s.projectId,
        name: "Duplicate",
        reason: "test",
        commandPrefix: ["git", "status"],
        modelMatch: "",
        audienceMask: coordinatorMask,
        position: 0,
      },
      {
        id: "host-blank-label",
        projectId: s.projectId,
        name: " \n\t ",
        reason: "line one\r\n  line two",
        commandPrefix: ["curl"],
        modelMatch: "",
        audienceMask: coordinatorMask,
        position: 5,
      },
      {
        id: "host-wrong-model",
        projectId: s.projectId,
        name: "Wrong model",
        reason: "test",
        commandPrefix: ["npm", "publish"],
        modelMatch: "sonnet, astra",
        audienceMask: coordinatorMask,
        position: 0,
      },
      {
        id: "host-worker",
        projectId: s.projectId,
        name: "Worker",
        reason: "test",
        commandPrefix: ["sudo"],
        modelMatch: "",
        audienceMask: audienceMaskFromNames(["worker"]),
        position: 1,
      },
    ]);

    const prepared = await prepareAgentLaunch(db, {
      agentId: s.coordinator.id,
      executionGeneration: 0,
      agentConfig: { type: "claude", model: "claude-opus-4" },
      renderPrompt: () => Promise.resolve("policy prompt"),
    });
    // The first guardrail in (position, id) order owns a duplicated prefix's
    // label; a blank name falls back and a multiline reason becomes one line.
    expect(prepared.guardrailPolicy).toEqual({
      commandPrefixes: [["git", "status"], ["curl"]],
      commandLabels: [
        { name: "Duplicate", reason: "test" },
        { name: "unnamed", reason: "line one line two" },
      ],
    });
    expect(prepared.fingerprint).toMatchObject({
      audience: "coordinator",
      agentConfig: { model: "claude-opus-4" },
    });
    expect(prepared.spawnIncarnationId).toMatch(/^[0-9a-f-]{36}$/);
    const [agent] = await db.select().from(agents).where(eq(agents.id, s.coordinator.id)).limit(1);
    expect(agent?.turnIncarnationId).toBe(prepared.spawnIncarnationId);
    expect(agent?.turnEpoch).toBe(0);
  });
});

describe("project rule prompt integration", () => {
  it("classifies all six audiences mutually exclusively", () => {
    expect(
      classifyAgentAudience({
        isManager: true,
        isCoordinator: false,
        isValidator: false,
        taskKind: "manager",
      }),
    ).toBe("manager");
    expect(
      classifyAgentAudience({
        isManager: false,
        isCoordinator: true,
        isValidator: false,
        taskKind: "regular",
      }),
    ).toBe("coordinator");
    expect(
      classifyAgentAudience({
        isManager: false,
        isCoordinator: false,
        isValidator: false,
        taskKind: "regular",
      }),
    ).toBe("worker");
    expect(
      classifyAgentAudience({
        isManager: false,
        isCoordinator: false,
        isValidator: true,
        taskKind: "regular",
      }),
    ).toBe("validator");
    expect(
      classifyAgentAudience({
        isManager: false,
        isCoordinator: true,
        isValidator: false,
        taskKind: "goal",
      }),
    ).toBe("goalie");
    expect(
      classifyAgentAudience({
        isManager: false,
        isCoordinator: true,
        isValidator: false,
        taskKind: "collab",
      }),
    ).toBe("collab");
  });

  it("renders the projected+host rule union once with model filtering and safe fences", async () => {
    const s = await scaffoldTask(db, { withWorker: false });
    const projectedId = ulid();
    await db.insert(projects).values({
      id: projectedId,
      accountId: s.accountId,
      slug: "projected",
    });
    await attachFixtureRepository(
      db,
      { accountId: s.accountId, projectId: projectedId },
      { repoUrl: "https://github.com/o/projected", defaultBranch: "main", forgeRepoId: "123" },
    );
    await seedProjectGitToken(db, {
      accountId: s.accountId,
      projectId: projectedId,
      plaintext: "t",
    });
    await db.insert(projectLinks).values({
      id: ulid(),
      accountId: s.accountId,
      sourceProjectId: s.projectId,
      targetProjectId: projectedId,
    });
    await db
      .update(roles)
      .set({ scopeProjectId: projectedId })
      .where(eq(roles.id, s.coordinatorRoleId));

    const coordinatorMask = audienceMaskFromNames(["coordinator"]);
    await db.insert(agentRules).values([
      {
        id: "projected-first",
        projectId: projectedId,
        name: "Projected\nRule",
        content: "projected body\n```\ninside",
        modelMatch: "sol, OPUS",
        audienceMask: coordinatorMask,
        position: 5,
      },
      {
        id: "host-second",
        projectId: s.projectId,
        name: "Host rule",
        content: "host body",
        modelMatch: "",
        audienceMask: coordinatorMask,
        position: 0,
      },
      {
        id: "wrong-model",
        projectId: projectedId,
        name: "Wrong model",
        content: "must not appear",
        modelMatch: "sonnet, astra",
        audienceMask: coordinatorMask,
        position: 0,
      },
      {
        id: "wrong-audience",
        projectId: projectedId,
        name: "Worker only",
        content: "worker-only body",
        modelMatch: "",
        audienceMask: audienceMaskFromNames(["worker"]),
        position: 0,
      },
    ]);

    const kindId = ulid();
    await db
      .insert(memoryKinds)
      .values({ id: kindId, projectId: s.projectId, name: "legacy", description: "legacy" });
    await db.insert(memories).values([
      {
        id: ulid(),
        projectId: s.projectId,
        seq: 501,
        kindId,
        description: "scoped legacy",
        content: "SCOPED LEGACY BODY",
        readOnly: true,
        visibility: MEMORY_VISIBILITY_ALL,
      },
      {
        id: ulid(),
        projectId: s.projectId,
        seq: 502,
        kindId,
        description: "archived global",
        content: "ARCHIVED MUST NOT APPEAR",
        readOnly: true,
        visibility: MEMORY_VISIBILITY_ALL,
        migratedToRuleAt: new Date(),
      },
    ]);

    const prompt = await buildCoordinatorInitialPrompt(db, {
      taskId: s.taskId,
      projectId: s.projectId,
      executionTarget: await scopedExecutionTarget(db, projectedId),
      roleId: s.coordinatorRoleId,
      adapterType: "claude",
      model: "claude-opus-4",
    });
    expect(prompt.match(/^## Project Rules$/gm)).toHaveLength(1);
    expect(prompt).toContain("### projected/Projected Rule (projected-first)");
    expect(prompt).toContain("````markdown\nprojected body\n```\ninside\n````");
    expect(prompt).toContain("### " + s.projectSlug + "/Host rule (host-second)");
    expect(prompt.indexOf("projected-first")).toBeLessThan(prompt.indexOf("host-second"));
    expect(prompt).not.toContain("must not appear");
    expect(prompt).not.toContain("worker-only body");
    expect(prompt).toContain("SCOPED LEGACY BODY");
    expect(prompt).not.toContain("ARCHIVED MUST NOT APPEAR");
  });
});
