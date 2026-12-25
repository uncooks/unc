import superjson from "superjson";
import { isDeepStrictEqual } from "node:util";
import {
  taskEntityChangeFrameSchema,
  taskEntityLazySliceEnum,
  type TaskEntityChangeFrame,
} from "@/lib/task-entity-frame";
import { TaskEntityCache } from "@/lib/task-entity-cache";
import { taskEntitySchema } from "@/lib/task-state/entity";
import { clientCheckpointSchema } from "@/lib/client-cache/schema";
import { readCheckpointRows } from "./helpers/client-db";
import { captureTrpcProcedureCalls } from "./helpers/trpc-request-capture";
import { createGitLabWebhooks, gitLabWebhookRegistrationRequests } from "./helpers/gitlab-webhooks";
import {
  PINNED_START_BRANCH_CHECK_CAPABILITY,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
} from "@/server/runtime/protocol";
import { fakeGitLabRuntimeResults } from "./helpers/fake-gitlab-runtime";
import { test, expect, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { loginViaApi } from "./helpers/login";
import { gotoResolved } from "./helpers/nav";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { startFakeGitLabProvider, type FakeGitLabProvider } from "./helpers/fake-gitlab";
import { createE2eMcpClient } from "./helpers/mcp";
import { fillMilkdown } from "./helpers/editor";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";

type SpawnAgentCommand = Extract<RuntimeCommandBody, { type: "SpawnAgent" }>;
type SendInputCommand = Extract<RuntimeCommandBody, { type: "SendInput" }>;
type StopAgentCommand = Extract<RuntimeCommandBody, { type: "StopAgent" }>;

function observeTaskEntityVersions(
  page: Page,
  taskId: string,
): { connected: boolean; frames: TaskEntityChangeFrame[] } {
  const observed = {
    connected: false,
    frames: [] as TaskEntityChangeFrame[],
  };
  page.on("websocket", (socket) => {
    if (new URL(socket.url()).pathname !== "/ws/user") return;
    observed.connected = true;
    socket.on("framereceived", ({ payload }) => {
      try {
        const decoded = taskEntityChangeFrameSchema.safeParse(JSON.parse(String(payload)));
        if (decoded.success && decoded.data.taskId === taskId) observed.frames.push(decoded.data);
      } catch {
        // Transcript frames use the same socket and need no inspection here.
      }
    });
  });
  return observed;
}

/**
 * W4b — the dormancy park, driven end to end from Playwright.
 *
 * This spec exists because the sweep is otherwise **undrivable outside vitest**,
 * and wave 15's capstone would quietly lose its park/wake stage — the single most
 * important thing that test demonstrates. Three things make it drivable, and all
 * three are load-bearing:
 *
 *  - `e2e.runDormancySweep` runs ONE pass with an INJECTED clock, so a ~10-minute
 *    TTL is a parameter rather than a wait, and returns the phase the state
 *    machine reached rather than making the spec infer it from row state;
 *  - the periodic sweep in `scheduler/runtime-pass.ts` stands down under
 *    `E2E_DB`, so the scheduler's runtime pass cannot race this one;
 *  - the fake runtime acks commands (`sendRuntimeCommand` awaits an ack with a
 *    30s timeout, so an inert socket would stall every `SendInput`/`StopAgent`
 *    past any Playwright budget) and can push signals back, which is how the
 *    dream is completed here — by the real `runtime/signals.ts` handler, not a
 *    DB poke.
 *
 * The ORDERING assertion is the point. A one-pass implementation that dreams and
 * parks together would stop the agent mid-memory-review and still end up with the
 * task in `review` — so a test that only checked the end state would pass it. Here
 * the first pass must report `dreamed` with the task still `running` and the agent
 * still live, and only a LATER pass may park.
 */
test.describe("Dormancy park", () => {
  test.describe.configure({ mode: "serial", timeout: 90_000 });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let client: ReturnType<typeof createTrpcClient>;
  let projectId = "";
  let remoteId = "";
  let workflowId = "";
  let conversationWorkflowId = "";
  let coordinatorRoleId = "";
  let fakeRuntime: FakeRuntime | undefined;
  let fakeGitLab: FakeGitLabProvider | undefined;
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  function projectBaseURL(): string {
    const base = test.info().project.use.baseURL;
    if (!base) throw new Error("Playwright baseURL is not set");
    return base;
  }

  function uniqueSuffix(): string {
    return `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
  }

  /** A conversational task, `running`, with one coordinator agent on the runtime. */
  async function seedConversation(opts: { title: string; agentState: "idle" | "errored" }) {
    const task = await client.task.create.mutate({
      projectId,
      workflowId: conversationWorkflowId,
      slug: `chat-${uniqueSuffix()}`,
      title: opts.title,
      content: opts.title,
      deliverable: "answer",
    });
    if (opts.agentState === "errored") {
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: task.id,
        preset: "executing",
      });
      const { agentId } = await client.e2e.injectAgent.mutate({
        projectId,
        taskId: task.id,
        roleId: coordinatorRoleId,
        wireName: "coordinator",
        state: "errored",
        ...(fakeRuntime ? { runtimeId: fakeRuntime.runtimeId } : {}),
      });
      return { taskId: task.id, agentId };
    }

    if (!fakeRuntime) throw new Error("Fake runtime is not connected");
    const commandBaseline = fakeRuntime.commands().length;
    const { cardChangeSeq } = await client.task.repositorySetup.query({
      projectId,
      taskId: task.id,
    });
    const started = await client.task.startTask.mutate({
      projectId,
      taskId: task.id,
      expectedCardChangeSeq: cardChangeSeq,
      adapterType: "claude",
      model: "claude",
      runtimeId: fakeRuntime.runtimeId,
      commandId: `dormancy-first-start-${uniqueSuffix()}`,
      action: {
        kind: "start_task",
        ownerKind: "task",
        ownerId: null,
      },
    });
    const agentId = started.agentId;
    const spawn = await fakeRuntime.waitForCommand(
      (command): command is SpawnAgentCommand =>
        command.type === "SpawnAgent" && command.agentId === String(agentId),
      { after: commandBaseline },
    );
    expect(spawn.executionGeneration).toBeGreaterThanOrEqual(0);
    expect(spawn.spawnIncarnationId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    );

    await fakeRuntime.emitAgentSpawned(spawn, { pid: 4242 });
    await fakeRuntime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "idle" },
    });
    const assignment = await fakeRuntime.waitForCommand(
      (command): command is SendInputCommand =>
        command.type === "SendInput" &&
        command.agentId === spawn.agentId &&
        command.expectedExecutionGeneration === spawn.executionGeneration &&
        command.expectedSpawnIncarnationId === spawn.spawnIncarnationId,
      { after: commandBaseline },
    );
    expect(assignment.expectedExecutionGeneration).toBe(spawn.executionGeneration);

    // The claimed row remains until Working names the delivery it started.
    const deliveryAttemptId = assignment.deliveryAttemptId;
    if (deliveryAttemptId === undefined) {
      throw new Error("Task assignment carried no deliveryAttemptId");
    }
    await fakeRuntime.emitInputSentFor(assignment);
    await fakeRuntime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "working" },
      startedDeliveryId: deliveryAttemptId,
    });
    await fakeRuntime.sendSignal({
      type: "AgentStateChanged",
      agentId: spawn.agentId,
      state: { newState: "idle" },
    });
    await expect.poll(() => agentState(task.id, agentId)).toBe("idle");

    return { taskId: task.id, agentId };
  }

  /**
   * One sweep pass. `ttlMs: 1` is how the quiet period is skipped rather than a
   * future `now`: the dream-completed marker is stamped by `runtime/signals.ts`
   * off the REAL clock, so a clock pushed ten minutes ahead would make the cycle
   * anchor newer than the completion it is compared against and the sweep would
   * dream forever. Shrinking the TTL keeps both clocks in the same frame.
   * `now` is still passed explicitly, so the injection seam itself is exercised.
   */
  function sweep(taskId: string, opts?: { ttlMs?: number }) {
    return client.e2e.runDormancySweep.mutate({
      projectId,
      taskId,
      now: new Date().toISOString(),
      ...(opts?.ttlMs != null ? { ttlMs: opts.ttlMs } : {}),
    });
  }

  async function taskPhase(taskId: string) {
    const snapshot = await client.task.snapshot.query({ projectId, taskId });
    if (!snapshot) throw new Error(`Task ${taskId} snapshot not found`);
    return snapshot.taskState.phase;
  }

  async function agentState(taskId: string, agentId: number) {
    const snapshot = await client.task.snapshot.query({ projectId, taskId });
    const agentSlice = snapshot
      ? await client.e2e.agentRows.query({
          projectId,
          taskId,
        })
      : null;
    const agent = agentSlice?.agents.find((candidate) => candidate.id === agentId);
    if (!agent) throw new Error(`Agent ${String(agentId)} not found on task ${taskId}`);
    return agent.state;
  }

  function expectProviderTraffic(): void {
    if (!fakeGitLab) throw new Error("Fake GitLab is not running");
    expect(fakeGitLab.requests).toEqual(
      gitLabWebhookRegistrationRequests(
        `${new URL(projectBaseURL()).origin}/api/webhooks/${projectId}/${remoteId}`,
      ),
    );
    fakeGitLab.assertNoErrors();
  }

  test.beforeAll(async ({ request }, testInfo) => {
    // Hooks run on the project timeout; describe.configure's timeout covers tests only.
    test.setTimeout(90_000);
    const unique = `${String(testInfo.workerIndex)}${uniqueSuffix()}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-dormancy-${unique}@example.com`,
      password: "password12345",
      handle: `pwdormancy-${unique}`,
      organizationHandle: `dormancy-e2e-org-${unique}`,
    });
    fakeGitLab = await startFakeGitLabProvider();
  });

  test.afterAll(async () => {
    await fakeRuntime?.close();
    try {
      expectProviderTraffic();
    } finally {
      await fakeGitLab?.close();
    }
  });

  test("setup: project, workflow, and a command-acking runtime", async ({ page }) => {
    const origin = projectBaseURL();

    await page.goto("/login");
    await page.getByTestId("login-email").fill(seed.email);
    await page.getByTestId("login-password").fill(seed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("/home");
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });

    const cookies = await page.context().cookies();
    client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const unique = uniqueSuffix();
    if (!fakeGitLab) throw new Error("Fake GitLab is not running");
    fakeRuntime = await connectFakeRuntime(client, origin, {
      ackCommands: true,
      capabilities: [PINNED_START_BRANCH_CHECK_CAPABILITY, REPOSITORY_BOUND_HOOKS_CAPABILITY],
      results: { ProviderOp: fakeGitLabRuntimeResults(fakeGitLab) },
    });
    const project = await client.e2e.seedRepositoryProject.mutate({
      accountId: seed.organizationId,
      slug: `dormancy-test-${unique}`,
      repo: {
        repoUrl: fakeGitLab.repoUrl,
        defaultBranch: "master",
        gitProvider: "gitlab",
        forgeRepoId: "1",
        gitToken: "loopback-fixture-token",
      },
    });
    projectId = project.id;
    ({ remoteId } = await createGitLabWebhooks({
      provider: fakeGitLab,
      baseURL: origin,
    }).ensureRegistered(client, projectId));
    expect(fakeGitLab.requests).toEqual(
      gitLabWebhookRegistrationRequests(
        `${new URL(projectBaseURL()).origin}/api/webhooks/${projectId}/${remoteId}`,
      ),
    );
    fakeGitLab.assertNoErrors();

    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create coordinator role");
    coordinatorRoleId = role.id;

    const validatorRole = await client.role.create.mutate({
      projectId,
      name: "Validator",
      description: "Reviews finite code tasks",
      systemPrompt: "Validate the task's code changes and report structured findings.",
      agent: { type: "claude", model: "claude" },
      isValidator: true,
    });
    if (!validatorRole) throw new Error("Failed to create validator role");

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [validatorRole.id],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    workflowId = workflow.id;
    const conversationWorkflow = await client.workflow.create.mutate({
      projectId,
      name: "Conversation",
      coordinatorRoleId: role.id,
      roleIds: [],
      isCollabWorkflow: true,
    });
    if (!conversationWorkflow) throw new Error("Failed to create conversation workflow");
    conversationWorkflowId = conversationWorkflow.id;

    expect(fakeRuntime.runtimeId).toBeTruthy();
  });

  test("a quiet conversation dreams on one pass and parks on a LATER one", async ({
    page,
    browser,
  }) => {
    const { taskId, agentId } = await seedConversation({
      title: "Dormancy chat",
      agentState: "idle",
    });

    // Inside the real 10-minute TTL: not even a candidate.
    expect((await sweep(taskId)).reason).toBe("ttl_not_elapsed");
    expect(await taskPhase(taskId)).toBe("execute");

    // Past the TTL — pass 1 dreams. The agent must still be LIVE here: parking
    // now would stop it mid-memory-review and lose the cycle's memories.
    const dreamBaseline = fakeRuntime?.commands().length ?? 0;
    const dreamPass = await sweep(taskId, { ttlMs: 1 });
    expect(dreamPass.phase).toBe("dreamed");
    expect(dreamPass.agentIds).toEqual([agentId]);
    expect(await taskPhase(taskId)).toBe("execute");
    expect(await agentState(taskId, agentId)).not.toBe("unknown");

    // Pass 2, still mid-dream — still no park.
    expect((await sweep(taskId, { ttlMs: 1 })).phase).toBe("waiting");
    expect(await taskPhase(taskId)).toBe("execute");

    // The runtime starts the memory review. The dream prompt is a pending input,
    // and only a `working` signal naming its delivery consumes it. Left
    // unconsumed, every later pass stops at `pending_input`.
    const dream = await fakeRuntime?.waitForCommand(
      (command): command is SendInputCommand =>
        command.type === "SendInput" && command.agentId === String(agentId),
      { after: dreamBaseline },
    );
    if (dream?.deliveryAttemptId === undefined) {
      throw new Error("Dream prompt carried no deliveryAttemptId");
    }
    await fakeRuntime?.emitInputSentFor(dream);
    await fakeRuntime?.sendSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "working" },
      startedDeliveryId: dream.deliveryAttemptId,
    });

    // The runtime reports the memory review finished. This goes through the real
    // `AgentStateChanged → idle` handler, which is what stamps the
    // dream-COMPLETED marker the sweep keys on.
    await fakeRuntime?.sendSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "idle" },
    });

    // Pass 3 parks. Polled on the SWEEP's own phase, not on the agent row: the
    // dream leaves `agents.state` at `idle` throughout (it only writes
    // `dreamingRequestedAt`), so polling the state would be satisfied instantly
    // and the next pass would race the websocket handler's write. A `waiting`
    // pass has no side effects, so retrying until `parked` is both safe and the
    // only thing that actually synchronises with the signal.
    const stopBaseline = fakeRuntime?.commands().length ?? 0;
    await expect
      .poll(async () => (await sweep(taskId, { ttlMs: 1 })).phase, { timeout: 15_000 })
      .toBe("parked");
    expect(await taskPhase(taskId)).toBe("assess");
    await client.e2e.dispatchTaskRuntimeLifecycleEffects.mutate({ projectId, taskId });
    const stop = await fakeRuntime?.waitForCommand(
      (command): command is StopAgentCommand =>
        command.type === "StopAgent" && command.agentId === String(agentId),
      { after: stopBaseline },
    );
    if (!stop) throw new Error("Dormancy park did not request the coordinator stop");
    const firstClient = observeTaskEntityVersions(page, taskId);
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    const secondPage = await browser.newPage();
    await loginViaApi(secondPage, { email: seed.email, password: seed.password });
    const secondClient = observeTaskEntityVersions(secondPage, taskId);
    await gotoResolved(secondPage, `${projectBaseURL()}/api/go/task/${taskId}`);
    await expect(page.getByLabel("Task title")).toHaveValue("Dormancy chat");
    await expect(secondPage.getByLabel("Task title")).toHaveValue("Dormancy chat");
    for (const viewer of [firstClient, secondClient]) {
      await expect.poll(() => viewer.connected).toBe(true);
    }
    // Playwright observes creation before the server has admitted the socket.
    // Let both handshakes reach the task/user hubs before publishing the owner.
    await page.waitForTimeout(500);
    await Promise.all([
      page.waitForLoadState("networkidle"),
      secondPage.waitForLoadState("networkidle"),
    ]);
    await expect(page.getByRole("button", { name: "Validate code" })).toHaveCount(0);
    await page.screenshot({ path: "test-results/checkpoint-d-dormancy-parked.png" });
    const resident = await client.task.entity.query({ projectId, id: taskId });
    const residentVersion = resident?.version;
    expect(residentVersion).toBeGreaterThan(0);
    for (const viewer of [firstClient, secondClient]) viewer.frames.splice(0);
    const stoppedProcessBaseline = fakeRuntime?.commands().length ?? 0;
    const fetches = [page, secondPage].map((viewer) =>
      captureTrpcProcedureCalls(viewer, "task.entity", "id"),
    );
    await expect(
      client.task.sendCoordinatorInput.mutate({
        projectId,
        taskId,
        text: "Wake this conversation",
        commandId: `dormancy-wake-${uniqueSuffix()}`,
      }),
    ).resolves.toMatchObject({ ok: true, delivered: false });
    if (residentVersion == null) throw new Error("Resident task entity has no version");
    // Coalesced publications must carry every latest field value across their
    // explicit version range; neither browser may silently miss a delta.
    const baseline = taskEntitySchema.parse(resident);
    const deferred = taskEntitySchema.parse(
      await client.task.entity.query({ projectId, id: taskId }),
    );
    if (deferred.version === null) throw new Error("Missing deferred version");
    // A viewer that received an unproven interval heals it over HTTP.
    const sawGap = [false, false];
    for (const [index, viewer] of [firstClient, secondClient].entries()) {
      await expect
        .poll(() => viewer.frames.at(-1)?.toVersion ?? 0)
        .toBeGreaterThanOrEqual(deferred.version);
      const frames = viewer.frames.filter((frame) => frame.toVersion <= (deferred.version ?? 0));
      const cache = new TaskEntityCache();
      cache.hydrate("list", "list", { projectId }, [baseline]);
      const merged: TaskEntityChangeFrame["entity"] = {};
      let version = residentVersion;
      for (const frame of frames) {
        expect(frame.toVersion).toBeGreaterThan(version);
        expect(frame.entity).not.toBeNull();
        Object.assign(merged, frame.entity);
        if (frame.fromVersion === null) {
          // A gap carries the full post-image and every lazy slice; the client
          // cannot apply it to its baseline and heals to its version instead.
          sawGap[index] = true;
          const image = taskEntitySchema.parse({ ...frame.entity, version: frame.toVersion });
          expect(frame.lazySlices).toEqual(taskEntityLazySliceEnum);
          expect(cache.applyFrame(frame)).toBe("mismatch");
          cache.hydrateEntity(taskId, image, frame.toVersion);
        } else {
          expect(frame.fromVersion).toBe(version);
          expect(cache.applyFrame(frame)).toBe("applied");
        }
        version = frame.toVersion;
      }
      expect(version).toBe(deferred.version);
      for (const key of taskEntitySchema.keyof().options) {
        if (key !== "version" && !isDeepStrictEqual(baseline[key], deferred[key])) {
          expect(merged).toHaveProperty(key, deferred[key]);
        }
      }
      expect(cache.get(taskId)).toEqual(deferred);
    }
    const assertClientsConverged = async () => {
      for (const viewer of [page, secondPage]) {
        await expect
          .poll(async () => {
            const fresh = await client.task.entity.query({ projectId, id: taskId });
            const row = (await readCheckpointRows(viewer)).find(
              (entry) => entry.key === "entity-store",
            );
            const cached = row
              ? clientCheckpointSchema
                  .parse(superjson.parse(row.value))
                  .entities.find((entity) => entity.id === taskId)
              : undefined;
            return isDeepStrictEqual(cached, fresh);
          })
          .toBe(true);
        const row = (await readCheckpointRows(viewer)).find(
          (entry) => entry.key === "entity-store",
        );
        if (!row) throw new Error("Missing browser entity checkpoint");
        expect(
          clientCheckpointSchema
            .parse(superjson.parse(row.value))
            .entities.find((entity) => entity.id === taskId),
        ).toEqual(await client.task.entity.query({ projectId, id: taskId }));
      }
    };
    await assertClientsConverged();
    for (const [index, capture] of fetches.entries()) {
      if (sawGap[index]) {
        for (const call of capture.calls) expect(call.value).toBe(taskId);
      } else {
        expect(capture.calls).toEqual([]);
      }
      capture.dispose();
    }
    // The input starts the parked coordinator while its stop is still in
    // flight: no exit evidence gates the wake. E2E runs the runtime-owned
    // effect passes, so the repair and the wake may run on their own; the
    // exact-task dispatch nudges each one that is due.
    await expect
      .poll(
        async () => {
          await client.e2e.dispatchTaskRuntimeLifecycleEffects.mutate({
            projectId,
            taskId,
            kinds: ["db_repair"],
          });
          return taskPhase(taskId);
        },
        { timeout: 30_000 },
      )
      .toBe("execute");
    const isReplacement = (command: RuntimeCommandBody): command is SpawnAgentCommand =>
      command.type === "SpawnAgent" && command.agentId === String(agentId);
    await expect
      .poll(
        async () => {
          await client.e2e.dispatchTaskRuntimeLifecycleEffects.mutate({
            projectId,
            taskId,
            kinds: ["runtime_wake"],
          });
          return (fakeRuntime?.commands() ?? [])
            .slice(stoppedProcessBaseline)
            .some((message) => isReplacement(message.command));
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    // Nothing is delivered to the stopping process.
    expect(
      (fakeRuntime?.commands() ?? [])
        .slice(stoppedProcessBaseline)
        .some(
          (message) =>
            message.command.type === "SendInput" &&
            message.command.expectedSpawnIncarnationId === stop.expectedSpawnIncarnationId,
        ),
    ).toBe(false);
    // The runtime defers the start until the stopped process exits, then
    // spawns. The old incarnation's exit must not undo the wake.
    const wakeBaseline = stoppedProcessBaseline;
    await fakeRuntime?.sendSignal({
      type: "AgentExited",
      agentId: stop.agentId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });
    expect(await taskPhase(taskId)).toBe("execute");
    const replacement = await fakeRuntime?.waitForCommand(isReplacement, { after: wakeBaseline });
    if (!replacement) throw new Error("Dormancy repair did not spawn the replacement coordinator");
    const inputBaseline = fakeRuntime?.commands().length ?? 0;
    await fakeRuntime?.emitAgentSpawned(replacement, { pid: 4343 });
    await fakeRuntime?.sendSignal({
      type: "AgentStateChanged",
      agentId: replacement.agentId,
      state: { newState: "idle" },
    });
    const delivered = await fakeRuntime
      ?.waitForCommand(
        (command): command is SendInputCommand =>
          command.type === "SendInput" &&
          command.agentId === replacement.agentId &&
          command.expectedExecutionGeneration === replacement.executionGeneration &&
          command.expectedSpawnIncarnationId === replacement.spawnIncarnationId &&
          command.text.includes("Wake this conversation"),
        { after: wakeBaseline },
      )
      .catch(async (error: Error) => {
        await test.info().attach("wake-command-evidence", {
          body: JSON.stringify(
            {
              commands: fakeRuntime?.commands().slice(inputBaseline),
              agents: await client.e2e.agentRows.query({ projectId, taskId }),
              snapshot: await client.task.snapshot.query({ projectId, taskId }),
            },
            null,
            2,
          ),
          contentType: "application/json",
        });
        throw error;
      });
    if (!delivered) throw new Error("Replacement coordinator did not receive dormant input");
    await fakeRuntime?.emitInputSentFor(delivered);
    if (!delivered.deliveryAttemptId) throw new Error("Dormant input delivery had no attempt id");
    await fakeRuntime?.sendSignal({
      type: "AgentStateChanged",
      agentId: replacement.agentId,
      state: { newState: "working" },
      startedDeliveryId: delivered.deliveryAttemptId,
    });
    await fakeRuntime?.sendSignal({
      type: "AgentStateChanged",
      agentId: replacement.agentId,
      state: { newState: "idle" },
    });
    await expect.poll(() => agentState(taskId, agentId)).toBe("idle");
    await page.reload();
    await expect(page.getByLabel("Task title")).toHaveValue("Dormancy chat");
    await expect(page.getByText("Wake this conversation")).toBeVisible();
    await page.screenshot({ path: "test-results/checkpoint-d-dormancy-wake.png" });
    await assertClientsConverged();
    await secondPage.close();
  });

  test("question answer and dismiss commit their exact visible state", async ({ page }) => {
    const createQuestion = async (title: string, question: string) => {
      const task = await client.task.create.mutate({
        projectId,
        workflowId,
        slug: `question-${uniqueSuffix()}`,
        title,
        content: "Commit the exact browser question action",
        deliverable: "answer",
      });
      await client.e2e.setTaskStatePreset.mutate({
        projectId,
        taskId: task.id,
        preset: "executing",
      });
      const coordinatorWire = `questioner_${uniqueSuffix()}`;
      await client.e2e.injectAgent.mutate({
        projectId,
        taskId: task.id,
        roleId: coordinatorRoleId,
        wireName: coordinatorWire,
      });
      const mcp = await createE2eMcpClient(projectBaseURL(), {
        projectId,
        task: `task_${String(task.number)}`,
        sub: coordinatorWire,
        role: "coordinator",
        executionGeneration: 0,
      });
      await mcp.callToolText("ask_user", {
        user: seed.handle,
        questions: [{ content: question }],
      });
      return task;
    };

    const answerTask = await createQuestion(
      "Committed question answer",
      "Should this dormant conversation continue?",
    );
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${answerTask.id}`);
    await expect(page.getByText("Should this dormant conversation continue?")).toBeVisible();
    await fillMilkdown(page.locator("main"), "Continue with the exact owner");
    await page.getByRole("button", { name: "Answer" }).click();
    await expect(page.getByRole("button", { name: "Answer" })).toHaveCount(0);
    // The command outbox hides the control as soon as it queues the command,
    // before the server commits it.
    await expect
      .poll(async () => {
        const answered = await client.task.actions.query({ projectId, taskId: answerTask.id });
        return answered?.availableActions.some((action) => action.kind === "answer_question");
      })
      .toBe(false);
    await page.screenshot({ path: "test-results/checkpoint-d-question-answer.png" });

    const dismissTask = await createQuestion(
      "Committed question dismissal",
      "Should this question be dismissed?",
    );
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${dismissTask.id}`);
    await expect(page.getByText("Should this question be dismissed?")).toBeVisible();
    await page.getByRole("button", { name: "Dismiss" }).click();
    await fillMilkdown(
      page.getByRole("alertdialog", { name: "Dismiss question" }),
      "No longer needed",
    );
    await page.getByRole("button", { name: "Dismiss", exact: true }).last().click();
    await expect(page.getByRole("heading", { name: "Dismiss question" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Answer" })).toHaveCount(0);
    // The command outbox hides the control as soon as it queues the command,
    // before the server commits it.
    await expect
      .poll(async () => {
        const dismissed = await client.task.actions.query({ projectId, taskId: dismissTask.id });
        return dismissed?.availableActions.some((action) => action.kind === "dismiss_question");
      })
      .toBe(false);
    await page.screenshot({ path: "test-results/checkpoint-d-question-dismiss.png" });
  });

  test("a deliverable review parks with its Result owner intact", async ({ page }) => {
    const task = await client.task.create.mutate({
      projectId,
      workflowId,
      slug: `review-${uniqueSuffix()}`,
      title: "Dormant deliverable review",
      content: "Park an exact submitted Result review",
      deliverable: "answer",
    });
    const taskId = task.id;
    await client.e2e.setTaskStatePreset.mutate({ projectId, taskId, preset: "executing" });
    const { agentId } = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId: coordinatorRoleId,
      wireName: "coordinator",
      state: "errored",
    });
    await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId,
      coordinatorAgentId: agentId,
      commandId: `dormant-review-result-${uniqueSuffix()}`,
      summary: "The implementation is ready for review.",
    });
    expect(await taskPhase(taskId)).toBe("assess");

    expect((await sweep(taskId, { ttlMs: 1 })).phase).toBe("parked");
    expect(await agentState(taskId, agentId)).toBe("errored");

    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${taskId}`);
    await expect(page.getByLabel("Task title")).toHaveValue("Dormant deliverable review");
    expect((await client.task.snapshot.query({ projectId, taskId }))?.taskState.phase).toBe(
      "assess",
    );
    await page.screenshot({ path: "test-results/checkpoint-d-deliverable-review.png" });
  });

  test("an errored agent parks without dreaming at all", async () => {
    const { taskId, agentId } = await seedConversation({
      title: "Crashed chat",
      agentState: "errored",
    });
    const commandBaseline = fakeRuntime?.commands().length ?? 0;

    // No live PTY to dream with, so the state machine goes straight to the park —
    // one pass, not three. Without this the crashed agent's runtime slot would leak
    // for the lifetime of the task.
    const pass = await sweep(taskId, { ttlMs: 1 });
    expect(pass.phase).toBe("parked");
    await expect.poll(async () => taskPhase(taskId), { timeout: 10_000 }).toBe("assess");
    // A pid-less errored row is stopped history, not a live owner. Parking the
    // task must neither rewrite that diagnostic state nor invent a StopAgent
    // command for a process that does not exist.
    expect(await agentState(taskId, agentId)).toBe("errored");
    expect(
      (fakeRuntime?.commands() ?? [])
        .slice(commandBaseline)
        .some(
          (message) =>
            message.command.type === "StopAgent" && message.command.agentId === String(agentId),
        ),
    ).toBe(false);
  });

  // Webhook registration is the whole of it: nothing here opens an @-mention,
  // and the repository tree loads only when one does.
  test("provider traffic is the webhook registration alone", () => {
    expectProviderTraffic();
  });
});
