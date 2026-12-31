import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import { isJsonObject } from "@/lib/json-value";
import { parseForgeRemoteConnectionKey } from "@/server/integrations/forge/contracts";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { connectForge, FORGE_SHA } from "./helpers/behavioral-forge";
import { behavioralScenario } from "./helpers/behavioral-runtime";
import { seedScenario } from "./helpers/scenario";
import { loginViaApi } from "./helpers/login";

import { openProjectSettings } from "./helpers/sidebar";
import { gotoResolved } from "./helpers/nav";

// Running CP + signed real ingress + real routing/Result/outbox, with the existing
// checked fake-runtime transport forwarding provider operations to loopback REST.
// Rust HTTP behavior has its own provider corpus; this suite never claims that tier.
test.describe("Forge signed running-app journeys", () => {
  test.describe.configure({ timeout: 120_000 });

  let lastForge: Awaited<ReturnType<typeof connectForge>> | null = null;
  test.afterEach(async ({}, info) => {
    if (lastForge)
      await writeFile(
        info.outputPath("forge-evidence.json"),
        JSON.stringify(
          {
            state: await lastForge
              .inspect(AbortSignal.timeout(10_000))
              .catch((error) => ({ diagnostic: String(error) })),
            operations: lastForge.rest.boundOperations,
            requests: lastForge.rest.requests,
            comments: lastForge.rest.comments,
          },
          null,
          2,
        ),
      );
    lastForge = null;
  });

  async function setup(
    origin: string,
    provider: "github" | "gitlab",
    auth: "app" | "pat" = "app",
    activateAutomation = true,
  ) {
    const unique = randomUUID().replaceAll("-", "").slice(0, 12);
    const scenario = behavioralScenario(unique);
    scenario.tasks = [];
    scenario.roles = [
      {
        name: "Coordinator",
        description: "Forge fixture",
        systemPrompt: "Receive forge input",
        adapter: "claude",
        model: "claude",
      },
    ];
    scenario.workflow = { name: "Forge", coordinatorRole: "Coordinator", roleNames: [] };
    const seeded = await seedScenario(origin, scenario);
    const forge = await connectForge(seeded.client, origin, {
      projectId: seeded.projectId,
      workflowId: seeded.workflowId,
      provider,
      auth,
      unique,
      // PR ownership is scoped by provider repository and branch, not by the test account.
      repositoryId: Number.parseInt(unique, 16) + 10,
      activateAutomation,
    });
    lastForge = forge;
    return { ...seeded, forge, unique };
  }

  for (const provider of ["github", "gitlab"] as const) {
    test(`${provider} signed events stay silent until explicit activation`, async ({
      page,
    }, info) => {
      const origin = info.project.use.baseURL ?? "";
      const f = await setup(origin, provider, "pat", false);
      const { forge, client, projectId } = f;
      try {
        expect(await client.loop.list.query({ projectId })).toHaveLength(0);
        expect((await forge.readAutomation()).status.state).toBe("unconfigured");
        for (const sender of [forge.writerId, forge.writerId + 1]) {
          const result = await forge.deliver(
            provider === "github" ? "issues" : "Issue Hook",
            forge.issue("@unc implement this", sender),
          );
          expect(result.status).toBe(200);
        }
        await expect
          .poll(async () => {
            await forge.route();
            return (await client.loop.listProjectForgeEvents.query({ projectId })).events.filter(
              (event) =>
                event.decision === "ignored" && event.reason === "forge_automation_not_configured",
            ).length;
          })
          .toBe(2);
        const state = await forge.inspect();
        expect(state.tasks).toHaveLength(0);
        expect(state.outbox).toHaveLength(0);
        expect(
          (await client.loop.listProjectForgeEvents.query({ projectId })).events.every(
            (event) => !event.identityHoldActive,
          ),
        ).toBe(true);
        expect(forge.rest.comments).toHaveLength(0);
        expect(forge.rest.requests.filter((request) => request.method !== "GET")).toHaveLength(0);
        await loginViaApi(page, { email: f.user.email, password: f.user.password });
        await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
        await openProjectSettings(page, projectId, "loops");
        await expect(page.getByTestId("forge-automation-notice")).toContainText(
          "Forge automation not configured",
        );
        await page.getByRole("button", { name: "Forge events", exact: true }).click();
        await expect(page.getByTestId("loop-events-view")).toContainText(
          "Forge automation isn't connected for this project.",
        );
        await expect(page.getByTestId("loop-events-view")).toContainText("Ignored");
        await forge.connectAutomation();
        // Event sets mirror the authored catalog in forge/seed-definitions.ts.
        const commandEvents = [
          "comment.created",
          "issue.updated",
          "pr.updated",
          "review.submitted",
        ];
        const discussionFollowups = ["comment.created", "review.submitted"];
        const catalogNames = [
          ...commandEvents.flatMap(() => ["@unc implement", "@unc collab"]),
          "Issue labeled unc",
          ...discussionFollowups.map(() =>
            provider === "github" ? "PR follow-up" : "MR follow-up",
          ),
          "CI failure follow-up",
          "Deployment follow-up",
          "Release follow-up",
          "Tag follow-up",
        ].sort();
        expect((await client.loop.list.query({ projectId })).map((row) => row.name).sort()).toEqual(
          catalogNames,
        );
        expect(
          (await client.loop.list.query({ projectId }))
            .filter((row) => row.action === "follow_up")
            .flatMap((row) => row.subscription?.eventTypes ?? [])
            .sort(),
        ).toEqual(
          [...discussionFollowups, "ci", "deployment", "release", "tag"]
            .map((event) => `${provider}.${event}`)
            .sort(),
        );
        await expect(forge.connectAutomation("0".repeat(64))).rejects.toThrow(
          "Repository or automation changed",
        );
        await forge.connectAutomation();
        expect((await client.loop.list.query({ projectId })).map((row) => row.name).sort()).toEqual(
          catalogNames,
        );
      } finally {
        await forge.close();
      }
    });
  }

  test("shared App: unconfigured destination cannot become the default and Events link to the configured owner", async ({
    page,
  }, info) => {
    const origin = info.project.use.baseURL ?? "";
    const f = await setup(origin, "github");
    const { forge, client, projectId } = f;
    try {
      const other = await client.projectRemotes.createForAccount.mutate({
        accountId: f.user.accountId,
        slug: `other-${f.unique}`,
      });
      if (!forge.seed.integrationId) throw new Error("Missing shared App project");
      await client.directory.setIntegrationAccess.mutate({
        accountIntegrationId: forge.seed.integrationId,
        mode: "all_projects",
        projects: [],
        accessRevision: 0,
      });
      const otherRemote = await client.e2e.attachProjectRemote.mutate({
        projectId: other.id,
        name: "origin",
        repoUrl: forge.rest.repoUrl,
        defaultBranch: "main",
        forgeRepoId: forge.automationInput.repositoryId,
      });
      const { status } = await forge.readAutomation();
      if (!status.authorityVersion) throw new Error("Missing routing default authority");
      await client.projectRemotes.setForgeRoutingDefault.mutate({
        accountId: f.user.accountId,
        projectId,
        remoteId: forge.seed.remoteId,
        expectedEpoch: status.epoch,
        expectedAuthorityVersion: status.authorityVersion,
      });
      await forge.deliver("issue_comment", forge.comment("@unc implement the original request"));
      await expect
        .poll(async () => {
          await forge.route();
          return (await forge.inspect()).tasks.length;
        })
        .toBe(1);
      const owner = (await forge.inspect()).tasks[0];
      if (!owner) throw new Error("Missing configured owner");
      await expect
        .poll(
          async () =>
            (await client.task.snapshot.query({ projectId, taskId: owner.id }))?.taskState.phase,
        )
        .not.toBe("setup");
      expect(await client.task.get.query({ projectId, id: owner.id })).toMatchObject({
        runtimeId: forge.runtime.runtimeId,
      });
      const coordinator = (
        await client.e2e.agentRows.query({ projectId, taskId: owner.id })
      ).agents.find((agent) => agent.wireName === "coordinator");
      expect(coordinator).toMatchObject({ runtimeId: forge.runtime.runtimeId });
      await expect
        .poll(() =>
          forge.runtime
            .commands()
            .some(
              ({ command }) =>
                command.type === "SpawnAgent" && Number(command.agentId) === coordinator?.id,
            ),
        )
        .toBe(true);
      const reply = forge.comment(`@unc ${other.slug} implement continuation-marker`);
      const comment = reply.comment ?? null;
      if (!isJsonObject(comment)) throw new Error("Missing comment fixture");
      reply.comment = { ...comment, id: 201 + forge.writerId };
      await forge.deliver("issue_comment", reply);
      await expect
        .poll(async () => {
          await forge.route();
          return messages(await forge.inspect()).some(
            (message) =>
              message.taskId === owner.id && message.message.includes("continuation-marker"),
          );
        })
        .toBe(true);
      const { status: otherStatus } = await client.projectRemotes.forgeAutomation.query({
        accountId: f.user.accountId,
        projectId: other.id,
        remoteId: otherRemote.id,
      });
      expect(otherStatus.state).toBe("unconfigured");
      if (!otherStatus.authorityVersion) throw new Error("Missing shared repository authority");
      await expect(
        client.projectRemotes.setForgeRoutingDefault.mutate({
          accountId: f.user.accountId,
          projectId: other.id,
          remoteId: otherRemote.id,
          expectedEpoch: otherStatus.epoch,
          expectedAuthorityVersion: otherStatus.authorityVersion,
        }),
      ).rejects.toThrow(/changed/i);
      expect((await forge.readAutomation()).status.routingDefault).toEqual({
        savedProjectId: projectId,
        eligible: true,
      });
      const edited = {
        ...reply,
        action: "edited",
        comment: {
          ...comment,
          id: 201 + forge.writerId,
          body: `@unc ${other.slug} implement corrected-continuation-marker`,
          updated_at: new Date(Date.now() + 1000).toISOString(),
        },
      };
      await forge.deliver("issue_comment", edited);
      await expect
        .poll(async () => {
          await forge.route();
          const state = await forge.inspect();
          return (
            state.deliveries.some(
              (delivery) =>
                delivery.taskId === owner.id &&
                delivery.decision === "followup" &&
                delivery.reason === "edited",
            ) &&
            messages(state).some(
              (message) =>
                message.taskId === owner.id &&
                message.message.includes("corrected-continuation-marker"),
            )
          );
        })
        .toBe(true);
      await forge.deliver("issue_comment", {
        ...edited,
        action: "deleted",
        comment: { ...edited.comment, updated_at: new Date(Date.now() + 2000).toISOString() },
      });
      await expect
        .poll(async () => {
          await forge.route();
          return (await forge.inspect()).deliveries.some(
            (delivery) =>
              delivery.taskId === owner.id &&
              delivery.decision === "followup" &&
              delivery.reason === "deleted",
          );
        })
        .toBe(true);
      expect((await forge.inspect()).tasks).toHaveLength(1);
      expect(
        (
          await client.projectRemotes.forgeAutomation.query({
            accountId: f.user.accountId,
            projectId: other.id,
            remoteId: otherRemote.id,
          })
        ).status.state,
      ).toBe("unconfigured");
      expect(await client.loop.list.query({ projectId: other.id })).toHaveLength(0);
      const otherFeed = await client.loop.listProjectForgeEvents.query({ projectId: other.id });
      expect(
        otherFeed.events.filter(
          (event) => event.taskId === owner.id && event.decision === "created",
        ),
      ).toHaveLength(0);
      const feed = await client.loop.listProjectForgeEvents.query({ projectId });
      const created = feed.events.find(
        (event) => event.taskId === owner.id && event.decision === "created",
      );
      if (!created) throw new Error("Missing routed event");
      expect(created.destinationProjectId).toBe(projectId);
      const task = await client.task.entity.query({ projectId, id: owner.id });
      const project = await client.project.get.query({ id: projectId });
      if (!task) throw new Error("Missing owner task");
      await loginViaApi(page, { email: f.user.email, password: f.user.password });
      await gotoResolved(page, `${origin}/api/go/project/${projectId}`);
      await openProjectSettings(page, projectId, "loops");
      await page.getByRole("button", { name: "Forge events", exact: true }).click();
      const row = page.getByTestId(`loop-event-${created.id}`);
      const target = new RegExp(`/${project.slug}/${String(task.number)}$`);
      await expect(row.getByRole("link")).toHaveAttribute("href", target);
      await page.screenshot({ path: info.outputPath("shared-app-events.png"), fullPage: true });
      await row.click();
      const details = page.getByTestId("loop-delivery-drawer");
      await expect(
        details.getByRole("link", { name: `#${String(task.number)}`, exact: true }),
      ).toHaveAttribute("href", target);
      await page.screenshot({
        path: info.outputPath("shared-app-event-detail.png"),
        fullPage: true,
      });
      // The details sheet nests in Settings: an outside press closes only it.
      await page.mouse.click(5, 300);
      await expect(details).toBeHidden();
      await expect(row).toBeVisible();
      await row.click();
      await expect(details).toBeVisible();
      await details.getByRole("link", { name: `#${String(task.number)}`, exact: true }).click();
      await expect(page).toHaveURL(target);
      forge.runtime.assertNoErrors();
    } finally {
      await forge.close();
    }
  });

  async function acceptResult(
    fixture: Awaited<ReturnType<typeof setup>>,
    page: Page,
    taskId: string,
    origin: string,
    summary: string,
  ) {
    const { client, projectId, forge } = fixture;
    const readCoordinator = async () =>
      (await client.e2e.agentRows.query({ projectId, taskId })).agents.find(
        (agent) => agent.wireName === "coordinator",
      );
    await expect
      .poll(async () => (await readCoordinator())?.runtimeId)
      .toBe(forge.runtime.runtimeId);
    const coordinator = await readCoordinator();
    if (!coordinator) throw new Error("Routed coordinator missing");
    const agentId = coordinator.id;
    const spawn = await forge.runtime.waitForCommand(
      (command): command is Extract<RuntimeCommandBody, { type: "SpawnAgent" }> =>
        command.type === "SpawnAgent" && Number(command.agentId) === agentId,
    );
    await forge.runtime.emitAgentSpawned(spawn, { pid: 4242 });
    await forge.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "idle" },
    });
    const assignment = await forge.runtime.waitForCommand(
      (command): command is Extract<RuntimeCommandBody, { type: "SendInput" }> =>
        command.type === "SendInput" && Number(command.agentId) === agentId,
    );
    await forge.runtime.emitInputSentFor(assignment);
    await forge.runtime.sendSignal({
      type: "AgentStateChanged",
      agentId: String(agentId),
      state: { newState: "working" },
      ...(assignment.deliveryAttemptId ? { startedDeliveryId: assignment.deliveryAttemptId } : {}),
    });
    await client.e2e.injectPendingPlan.mutate({
      projectId,
      taskId,
      content: "# Plan\n\nImplement the requested Forge work and publish its Result.",
    });
    const actions = await client.task.actions.query({ projectId, taskId });
    const approve = actions?.availableActions.find((action) => action.kind === "approve_plan");
    if (!approve) throw new Error("Routed task plan approval action missing");
    await client.task.approvePlan.mutate({
      projectId,
      taskId,
      action: approve,
      commandId: randomUUID(),
    });
    await expect
      .poll(async () => (await client.task.snapshot.query({ projectId, taskId }))?.taskState.phase)
      .toBe("execute");
    const { attemptId } = await client.e2e.submitItemlessResult.mutate({
      projectId,
      taskId,
      coordinatorAgentId: agentId,
      commandId: randomUUID(),
      summary,
    });
    await loginViaApi(page, { email: fixture.user.email, password: fixture.user.password });
    await gotoResolved(page, `${origin}/api/go/task/${taskId}`);
    await page.getByTestId("result-accept-primary").first().click();
    return attemptId;
  }

  async function prStateFactApplied(
    fixture: Awaited<ReturnType<typeof setup>>,
    provider: "github" | "gitlab",
  ): Promise<boolean> {
    return (await fixture.forge.inspect()).inbox.some(
      (row) => row.eventType === `${provider}.pr.state` && row.completion === "handed_off",
    );
  }

  async function publicationCoordinator(
    fixture: Awaited<ReturnType<typeof setup>>,
    taskId: string,
    roleId: string,
  ) {
    const { client, projectId, forge } = fixture;
    const incarnationId = randomUUID();
    const { agentId } = await client.e2e.injectAgent.mutate({
      projectId,
      taskId,
      roleId,
      wireName: "coordinator",
      state: "idle",
      runtimeId: forge.runtime.runtimeId,
      pid: 4242,
      turnIncarnationId: incarnationId,
      seedLifecycle: true,
    });
    forge.runtime.rememberAgentIdentity(String(agentId), {
      executionGeneration: 0,
      spawnIncarnationId: incarnationId,
      turnEpoch: 0,
    });
    return agentId;
  }

  async function publicationTask(fixture: Awaited<ReturnType<typeof setup>>) {
    const { client, projectId, forge } = fixture;
    const task = await client.task.create.mutate({
      projectId,
      workflowId: fixture.workflowId,
      slug: `publication-${randomUUID().slice(0, 8)}`,
      title: "Publish repository work",
      content: "Implement repository work",
      deliverable: "code",
      requirePlanApproval: false,
    });
    await client.e2e.setTaskStatePreset.mutate({ projectId, taskId: task.id, preset: "executing" });
    const roleId = fixture.roleIds.Coordinator;
    if (!roleId) throw new Error("Coordinator role missing");
    const agentId = await publicationCoordinator(fixture, task.id, roleId);
    return {
      task,
      agentId,
      publish: async (
        mode: "push" | "result",
        summary = "Repository Result summary",
        awaitPushSettlement = true,
      ) => {
        const driven = await client.e2e.driveForgePublication.mutate({
          projectId,
          taskId: task.id,
          coordinatorAgentId: agentId,
          mode,
          awaitPushSettlement,
          branch: "feature/test",
          sha: FORGE_SHA,
          summary,
        });
        if (mode === "push") return driven;
        if (!("expected" in driven) || !driven.expected)
          throw new Error("Publication snapshot missing");
        const expected = driven.expected;
        const witness = await settledPublicationProbe(forge, expected);
        expect(witness?.outcome, "exact publication owner completion").toBe("succeeded");
        expect(witness?.publication).toMatchObject({
          projectId,
          taskId: task.id,
          attemptId: expected.attemptId,
          resultId: expected.resultId,
          primaryItemId: expected.primaryItemId,
          provider: expected.provider,
          headBranch: expected.headBranch,
          submittedHeadSha: expected.submittedHeadSha,
          baseBranch: expected.baseBranch,
          publicationCommandId: expected.publicationCommandId,
          providerPullRequestId: expect.any(String),
          providerPullRequestNumber: expect.any(Number),
        });
        return { ...driven, outcome: "succeeded" as const, publication: witness?.publication };
      },
    };
  }

  type ForgeState = Awaited<ReturnType<Awaited<ReturnType<typeof setup>>["forge"]["inspect"]>>;
  type PublicationProbe = ForgeState["publicationProbes"][number];

  /**
   * The exact owner's probe once it leaves `pending`. One driven sweep can
   * meet lock contention and rearm the owner; the scheduler's runtime pass
   * retries it, so its outcome is only final once the probe settles.
   */
  async function settledPublicationProbe(
    forge: Awaited<ReturnType<typeof setup>>["forge"],
    expected: NonNullable<PublicationProbe["expected"]>,
  ): Promise<PublicationProbe | undefined> {
    let witness: PublicationProbe | undefined;
    await expect
      .poll(async () => {
        const probes = (await forge.inspect()).publicationProbes;
        witness = probes.find((probe) => probe.ownerEffectId === expected.ownerEffectId);
        if (!witness) return "pending";
        return JSON.stringify(witness.expected) === JSON.stringify(expected)
          ? witness.outcome
          : "invalid";
      })
      .not.toBe("pending");
    // Completion counts only against the frozen snapshot the caller published.
    expect(witness?.expected).toEqual(expected);
    return witness;
  }

  async function waitForPublishedMergeability(
    forge: Awaited<ReturnType<typeof setup>>["forge"],
    taskId: string,
    state: "false" | "true",
  ) {
    await expect
      .poll(async () => {
        await forge.route();
        return (await forge.inspect()).artifacts.find(
          (row) => row.taskId === taskId && row.type === "pr",
        )?.refData.merge_conflict;
      })
      .toBe(state);
  }

  function messages(state: ForgeState) {
    return [
      ...state.inputs,
      ...state.pendingInputs.map((row) => ({ taskId: row.taskId, message: row.payload })),
    ];
  }

  async function finishFakeInput(
    forge: Awaited<ReturnType<typeof setup>>["forge"],
    command: Extract<RuntimeCommandBody, { type: "SendInput" }>,
  ) {
    if (!command.deliveryAttemptId) throw new Error("Input delivery identity missing");
    const identity = {
      agentId: command.agentId,
      executionGeneration: command.expectedExecutionGeneration,
      spawnIncarnationId: command.expectedSpawnIncarnationId,
    };
    await forge.runtime.emitInputSentFor(command);
    await forge.runtime.sendSignal({
      type: "AgentStateChanged",
      ...identity,
      state: { newState: "working" },
      startedDeliveryId: command.deliveryAttemptId,
    });
    await forge.runtime.sendSignal({
      type: "AgentStateChanged",
      ...identity,
      state: { newState: "idle" },
    });
  }

  const finishedInputs = new Set<string>();
  async function deliveredCi(forge: Awaited<ReturnType<typeof setup>>["forge"], taskId: string) {
    const state = await forge.inspect();
    const agentIds = new Set(
      state.agents.filter((agent) => agent.taskId === taskId).map((agent) => String(agent.id)),
    );
    const sent = forge.runtime
      .commands()
      .flatMap((message) =>
        message.command.type === "SendInput" && agentIds.has(message.command.agentId)
          ? [message.command]
          : [],
      );
    for (const command of sent) {
      const key = JSON.stringify([command.agentId, command.deliveryAttemptId]);
      if (!finishedInputs.has(key)) {
        await finishFakeInput(forge, command);
        finishedInputs.add(key);
      }
    }
    return sent.filter((command) => command.text.includes(`CI failed on ${FORGE_SHA}`));
  }

  type Provider = "github" | "gitlab";

  /** A settled commit waits for its next hook. GitHub can list a run late, so its
   * reads go on for up to ten minutes. */
  function awaitsHook(provider: Provider, dueAt: Date | null) {
    if (!dueAt) return true;
    return provider === "github" && dueAt.getTime() - Date.now() <= 10 * 60_000;
  }

  /** The inventory of the run, or the GitLab pipeline and its job, that the hook `id` names. */
  function checks(
    provider: Provider,
    forge: Awaited<ReturnType<typeof setup>>["forge"],
    outcome: "failure" | "success",
    revision: number,
    ...listed: { id: string; attempt: number }[]
  ) {
    const gitlab = provider === "gitlab";
    const settled = { name: "tests", status: "completed", conclusion: outcome } as const;
    const runs = listed.length ? listed : [{ id: String(200 + revision), attempt: revision }];
    forge.rest.setChecks({
      status: "ok",
      ...(gitlab && { commonPipelineIds: runs.map(({ id }) => id), excludedTagPipelineIds: [] }),
      items: gitlab
        ? runs.flatMap(({ id }) =>
            (["pipeline", "job"] as const).map((kind) => ({
              ...settled,
              kind,
              id,
              pipelineId: id,
              attempt: null,
            })),
          )
        : runs.map(({ id, attempt }) => ({ ...settled, kind: "run", id, attempt })),
      settlements: runs.map(({ id }) => ({
        kind: "completed",
        failed: outcome === "failure" ? ["tests"] : [],
        succeeded: outcome === "success" ? ["tests"] : [],
        failedJobs: outcome === "failure" ? [{ name: "tests", id }] : [],
        cleared: [],
        statusRevision: revision,
        ...(gitlab && {
          progress: {
            pipelineId: Number(id),
            jobs: [{ key: "tests", id: Number(id), name: "tests", status: outcome, final: true }],
          },
        }),
      })),
      failedJobs:
        outcome === "failure"
          ? runs.map(({ id }) => ({ checkName: "tests", jobId: id, name: "unit tests" }))
          : [],
    });
    for (const { id } of runs)
      forge.rest.setJobLog(id, "FAIL expected green\nAssertionError: fixture failure excerpt\n");
  }

  for (const provider of ["github", "gitlab"] as const) {
    test(`${provider}: push publication stays unattached until an addressed writer continuation`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        const { task, publish } = await publicationTask(fixture);
        expect((await publish("push")).outcome).toBe("succeeded");
        const beforeHook = await forge.inspect();
        expect(
          beforeHook.channels.filter((row) => row.taskId === task.id && row.kind === "pr_comment"),
        ).toHaveLength(0);
        expect(
          beforeHook.claims.filter(
            (row) => row.taskId === task.id && row.purpose === "continuation",
          ),
        ).toHaveLength(0);
        expect(
          beforeHook.inbox.filter((row) => row.eventClass !== "provider_state_fact"),
        ).toHaveLength(0);
        expect(forge.rest.comments).toHaveLength(0);
        const creates = forge.rest.requests.filter(
          (row) => row.method === "POST" && /\/(pulls|merge_requests)$/.test(row.path),
        ).length;
        expect((await publish("push")).outcome).toBe("succeeded");
        expect(
          forge.rest.requests.filter(
            (row) => row.method === "POST" && /\/(pulls|merge_requests)$/.test(row.path),
          ),
        ).toHaveLength(creates);
        await forge.deliver(
          provider === "github" ? "pull_request" : "Merge Request Hook",
          forge.pr(),
        );
        await forge.deliver(provider === "github" ? "push" : "Push Hook", forge.push());
        await forge.route();
        const unattached = await forge.inspect();
        expect(unattached.channels.filter((row) => row.taskId === task.id)).toHaveLength(0);
        expect(messages(unattached).filter((row) => row.taskId === task.id)).toHaveLength(0);
        expect(forge.rest.comments).toHaveLength(0);
        const loops = await fixture.client.loop.list.query({
          projectId: fixture.projectId,
        });
        await fixture.client.loop.reorder.mutate({
          projectId: fixture.projectId,
          orderedLoopIds: [
            ...loops.filter((row) => row.action === "follow_up").map((row) => row.id),
            ...loops.filter((row) => row.action !== "follow_up").map((row) => row.id),
          ],
        });
        const marker = `writer-continuation-${fixture.unique}`;
        await forge.deliver(
          provider === "github" ? "issue_comment" : "Note Hook",
          forge.prComment(`@unc ${marker}`),
        );
        await expect
          .poll(async () => {
            await forge.route();
            return messages(await forge.inspect()).some(
              (row) => row.taskId === task.id && row.message.includes(marker),
            );
          })
          .toBe(true);
        const afterHook = await forge.inspect();
        expect(afterHook.tasks).toHaveLength(1);
        expect(afterHook.channels.filter((row) => row.taskId === task.id)).toHaveLength(1);
        expect(
          afterHook.claims.filter(
            (row) => row.taskId === task.id && row.purpose === "continuation",
          ),
        ).toHaveLength(1);
        expect(forge.rest.comments).toHaveLength(0);
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    for (const mode of ["create", "adopt"] as const) {
      test(`${provider}: Result publication ${mode} designates the exact head without attaching or posting`, async ({}, info) => {
        const origin = info.project.use.baseURL;
        if (!origin) throw new Error("Missing baseURL");
        const fixture = await setup(origin, provider);
        const { forge } = fixture;
        try {
          const { task, publish } = await publicationTask(fixture);
          if (mode === "adopt") {
            expect(await publish("push")).toMatchObject({ outcome: "succeeded" });
          }
          const createdBefore = forge.rest.boundOperations.filter(
            (op) => op.type === "createPullRequest",
          ).length;
          const summary = `Repository summary ${fixture.unique}`;
          expect((await publish("result", summary)).outcome).toBe("succeeded");
          const state = await forge.inspect();
          expect(state.publications).toEqual([
            expect.objectContaining({ taskId: task.id, submittedHeadSha: FORGE_SHA }),
          ]);
          expect(
            state.channels.filter((row) => row.taskId === task.id && row.kind === "pr_comment"),
          ).toHaveLength(0);
          expect(
            state.claims.filter((row) => row.taskId === task.id && row.purpose === "continuation"),
          ).toHaveLength(0);
          expect(
            state.inbox.filter((row) => row.eventClass !== "provider_state_fact"),
          ).toHaveLength(0);
          expect(forge.rest.comments).toHaveLength(0);
          expect(
            forge.rest.requests.filter(
              (row) => row.method === "POST" && /\/(pulls|merge_requests)$/.test(row.path),
            ),
          ).toHaveLength(createdBefore + (mode === "create" ? 1 : 0));
          forge.runtime.assertNoErrors();
        } finally {
          await forge.close();
        }
      });
    }

    for (const terminal of ["merged", "closed"] as const) {
      test(`${provider}: provider ${terminal} fact reconciles the published Result once`, async ({}, info) => {
        const origin = info.project.use.baseURL;
        if (!origin) throw new Error("Missing baseURL");
        const fixture = await setup(origin, provider);
        const { forge } = fixture;
        try {
          const { task, publish } = await publicationTask(fixture);
          await publish("result");
          // Settle the initial open-request poll before sending the signed terminal fact.
          await waitForPublishedMergeability(forge, task.id, "false");
          forge.rest.setPullRequestState({ state: terminal, mergeCommitSha: "d".repeat(40) });
          const payload = forge.pr();
          const deliveryId = randomUUID();
          expect(
            (
              await forge.deliver(
                provider === "github" ? "pull_request" : "Merge Request Hook",
                payload,
                deliveryId,
              )
            ).status,
          ).toBe(200);
          // Task closure precedes receipt-backed Result review settlement.
          // This isolated task has one terminal receipt and reconciliation effect;
          // inspection exposes their task ownership, not the effect's target field.
          const terminalEvidence = (state: Awaited<ReturnType<typeof forge.inspect>>) => ({
            outcome: state.tasks.find((row) => row.id === task.id)?.outcome,
            attempts: state.attempts.filter((row) => row.taskId === task.id),
            reviews: state.reviews.filter((row) => row.taskId === task.id),
            receipts: state.receipts.filter((row) => row.taskId === task.id),
            effects: state.effects.filter(
              (row) => row.taskId === task.id && row.kind === "provider_merge_reconcile",
            ),
            events: state.events.filter(
              (row) =>
                row.taskId === task.id &&
                row.eventType === (terminal === "merged" ? "TaskCompleted" : "TaskCancelled"),
            ),
          });
          const expectedTerminal = {
            outcome: terminal === "merged" ? "success" : "abandoned",
            attempts: [
              expect.objectContaining({ state: terminal === "merged" ? "accepted" : "cancelled" }),
            ],
            // A polling close can abandon the task, but cannot supply a Result review.
            reviews:
              terminal === "merged"
                ? [expect.objectContaining({ id: expect.any(String), decision: "provider_merge" })]
                : [],
            receipts: [
              expect.objectContaining({
                id: expect.any(String),
                eventKind: terminal === "merged" ? "pull_request_merged" : "pull_request_closed",
                resolution: terminal === "merged" ? "matched" : "unmatched",
                ...(terminal === "closed" && {
                  deliveryId: expect.stringMatching(/^provider-status:poll:/),
                }),
              }),
            ],
            effects: [expect.objectContaining({ id: expect.any(String), state: "succeeded" })],
            events: [expect.objectContaining({ taskId: task.id })],
          };
          await expect
            .poll(
              async () => {
                await forge.route();
                return terminalEvidence(await forge.inspect());
              },
              // Reconciliation can defer while a claimed SendInput settles.
              { timeout: 60_000 },
            )
            .toEqual(expectedTerminal);
          const state = await forge.inspect();
          const settledTerminal = terminalEvidence(state);
          expect(settledTerminal).toEqual(expectedTerminal);
          expect(state.channels.filter((row) => row.taskId === task.id)).toHaveLength(0);
          expect(forge.rest.comments).toHaveLength(0);
          expect(await prStateFactApplied(fixture, provider)).toBe(true);
          expect(
            state.events.filter(
              (row) =>
                row.taskId === task.id &&
                row.eventType === (terminal === "merged" ? "TaskCompleted" : "TaskCancelled"),
            ),
          ).toHaveLength(1);
          expect(
            (
              await forge.deliver(
                provider === "github" ? "pull_request" : "Merge Request Hook",
                payload,
                deliveryId,
              )
            ).status,
          ).toBe(200);
          await forge.route();
          // Replay retains the settled singleton review, receipt, effect and lifecycle event IDs.
          expect(terminalEvidence(await forge.inspect())).toEqual(settledTerminal);
          forge.runtime.assertNoErrors();
        } finally {
          await forge.close();
        }
      });
    }

    test(`${provider}: delayed merge on a displaced head cannot accept a later Result publication`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        const { task, publish, agentId } = await publicationTask(fixture);
        const completedInputs = new Set<string>();
        await publish("result");
        forge.rest.setHead({ sha: "b".repeat(40) });
        forge.rest.setPullRequestState({
          state: "merged",
          mergeCommitSha: "d".repeat(40),
          occurredAt: new Date(Date.now() - 60_000).toISOString(),
        });
        await forge.deliver(
          provider === "github" ? "pull_request" : "Merge Request Hook",
          forge.pr(),
        );
        await expect
          .poll(async () => {
            // The PR follow-up can claim an input before terminal reconciliation.
            for (const { command } of forge.runtime.commands()) {
              if (command.type !== "SendInput" || command.agentId !== String(agentId)) continue;
              if (!command.deliveryAttemptId) throw new Error("Input delivery identity missing");
              if (completedInputs.has(command.deliveryAttemptId)) continue;
              await finishFakeInput(forge, command);
              completedInputs.add(command.deliveryAttemptId);
            }
            await forge.route();
            return (await forge.inspect()).artifacts.find(
              (row) => row.taskId === task.id && row.type === "pr",
            )?.refData.headSha;
          })
          .toBe("b".repeat(40));
        await expect
          .poll(
            async () => {
              await forge.route();
              return (await forge.inspect()).receipts.find((row) => row.taskId === task.id)
                ?.resolution;
            },
            { timeout: 60_000 },
          )
          .toBe("unmatched");
        const state = await forge.inspect();
        expect(state.tasks.find((row) => row.id === task.id)).toMatchObject({
          outcome: "success",
          closureCause: "pr_merged",
        });
        expect(
          state.attempts.filter((row) => row.taskId === task.id && row.state === "accepted"),
        ).toHaveLength(0);
        expect(
          state.reviews.filter(
            (row) => row.taskId === task.id && row.decision === "provider_merge",
          ),
        ).toHaveLength(0);
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    for (const scenario of [
      "unfiltered",
      "main",
      "conflict",
      "job-only",
      "job-companion",
      "job-late-branch",
    ]) {
      const conflict = scenario === "conflict";
      test(`${provider}: ownerless failed CI (${scenario})`, async ({}, info) => {
        const origin = info.project.use.baseURL;
        if (!origin) throw new Error("Missing baseURL");
        const fixture = await setup(origin, provider, "pat");
        const { client, projectId, forge } = fixture;
        try {
          const self = await client.user.getSelf.query();
          if (!self) throw new Error("Missing user");
          const loop = await client.loop.create.mutate({
            projectId,
            name: "Unowned failed CI",
            action: "create",
            runAsUserId: self.id,
            workflowId: fixture.workflowId,
            runtimeId: forge.runtime.runtimeId,
            trigger: {
              provider,
              eventTypes: [`${provider}.ci`],
              authorityConfig: {
                ...parseForgeRemoteConnectionKey(provider, forge.automationInput.connectionKey),
                repository: {
                  host: forge.automationInput.host,
                  id: forge.automationInput.repositoryId,
                },
              },
              filter: {
                subject: {
                  outcome: "failed",
                  ...(scenario === "unfiltered" ? {} : { branch: "main" }),
                },
              },
            },
            config: {
              title: "Investigate failed CI",
              content: "{payload.failureSummary}",
              product: "other",
            },
          });
          const job = scenario.startsWith("job-");
          const lateBranch = scenario === "job-late-branch";
          const retryJobId = 202;
          // The provider lists the newest run of each branch.
          checks(
            provider,
            forge,
            "failure",
            1,
            { id: "201", attempt: 1 },
            ...(conflict ? [{ id: "202", attempt: 1 }] : []),
          );
          const event = job
            ? provider === "github"
              ? "workflow_job"
              : "Job Hook"
            : provider === "github"
              ? "workflow_run"
              : "Pipeline Hook";
          const payload = forge.pipeline({
            kind: job ? "workflow_job" : "workflow_run",
            conclusion: "failure",
            branch: "main",
          });
          if (lateBranch) {
            if (provider === "github") {
              const execution = payload.workflow_job;
              if (!execution || typeof execution !== "object" || Array.isArray(execution))
                throw new Error("Missing job");
              delete execution.head_branch;
            } else delete payload.ref;
          }
          const deliveryId = randomUUID();
          expect((await forge.deliver(event, payload, deliveryId)).status).toBe(200);
          if (scenario === "job-companion" || lateBranch) {
            await expect
              .poll(async () => {
                await forge.route();
                const head = (await forge.inspect()).ci[0];
                return head && { ...head, awaitsHook: awaitsHook(provider, head.dueAt) };
              })
              .toMatchObject({ generation: 1, inventoryStatus: "failed", awaitsHook: true });
            if (!lateBranch)
              await expect
                .poll(async () => {
                  await forge.route();
                  return (await forge.inspect()).tasks;
                })
                .toHaveLength(1);

            const initial = await forge.inspect();
            const head = initial.ci[0];
            if (!head) throw new Error("Missing settled CI head");
            const notices = (state: typeof initial) =>
              state.inbox.filter((row) => row.eventType === `${provider}.ci`);
            if (lateBranch) {
              expect(head.observedBranches).toEqual([]);
              expect(head.coveredDemandRevision).toBe(head.demandRevision);
              expect(initial.tasks).toHaveLength(0);
              expect(notices(initial)).toMatchObject([
                { payload: { branch: null, outcome: "failed" } },
              ]);
            }
            const companion = forge.pipeline({
              kind: "workflow_run",
              conclusion: "failure",
              branch: "main",
            });
            const companionEvent = provider === "github" ? "workflow_run" : "Pipeline Hook";
            expect((await forge.deliver(companionEvent, companion)).status).toBe(200);
            await forge.route();
            expect((await forge.deliver(companionEvent, companion)).status).toBe(200);
            await forge.route();
            if (lateBranch) {
              await expect
                .poll(async () => {
                  await forge.route();
                  const current = (await forge.inspect()).ci.find((row) => row.id === head.id);
                  return (
                    current && {
                      observedBranches: current.observedBranches,
                      advanced: current.demandRevision > head.demandRevision,
                      covered: current.coveredDemandRevision === current.demandRevision,
                      inventoryStatus: current.inventoryStatus,
                      awaitsHook: awaitsHook(provider, current.dueAt),
                      retryLastError: current.retryLastError,
                    }
                  );
                })
                .toEqual({
                  observedBranches: ["main"],
                  advanced: true,
                  covered: true,
                  inventoryStatus: "failed",
                  awaitsHook: true,
                  retryLastError: null,
                });
              const unchanged = await forge.inspect();
              expect(unchanged.ci).toMatchObject([{ id: head.id, generation: 1 }]);
              expect(notices(unchanged).map(({ id }) => id)).toEqual(
                notices(initial).map(({ id }) => id),
              );
              expect(unchanged.tasks).toHaveLength(0);

              checks(provider, forge, "failure", 2, { id: String(retryJobId), attempt: 1 });
              const retry = forge.pipeline({
                kind: "workflow_run",
                id: retryJobId,
                conclusion: "failure",
                branch: "main",
              });
              expect((await forge.deliver(companionEvent, retry)).status).toBe(200);
            }
          }
          if (conflict) {
            const other = forge.pipeline({
              kind: "workflow_run",
              conclusion: "failure",
              branch: "feature/other",
              id: 202,
            });
            expect((await forge.deliver(event, other)).status).toBe(200);
            await expect
              .poll(async () => {
                await forge.route();
                return (await forge.inspect()).ci[0]?.generation;
              })
              .toBe(1);
            const state = await forge.inspect();
            expect(state.tasks).toHaveLength(0);
            expect(state.inbox.filter((row) => row.eventType === `${provider}.ci`)).toMatchObject([
              { payload: { branch: null, outcome: "failed" } },
            ]);
            forge.runtime.assertNoErrors();
            return;
          }
          await expect
            .poll(async () => {
              await forge.route();
              return (await forge.inspect()).tasks;
            })
            .toHaveLength(1);
          const state = await forge.inspect();
          expect(state.deliveries).toContainEqual(
            expect.objectContaining({
              loopId: loop.id,
              decision: "created",
              status: "settled",
            }),
          );
          expect(
            state.ci.map((head) => ({ ...head, awaitsHook: awaitsHook(provider, head.dueAt) })),
          ).toContainEqual(
            expect.objectContaining({
              generation: lateBranch ? 2 : 1,
              retryLastError: null,
              awaitsHook: true,
            }),
          );
          expect(state.inbox.filter((row) => row.eventType === `${provider}.ci`)).toMatchObject([
            ...(lateBranch ? [{ payload: { branch: null, outcome: "failed" } }] : []),
            { payload: { branch: "main", outcome: "failed" } },
          ]);
          const created = state.tasks[0];
          if (!created) throw new Error("Missing CI task");
          const task = await client.task.get.query({ projectId, id: created.id });
          if (!task) throw new Error("Created CI task missing");
          // The notice carries provider data only; the failed job's log is a staged
          // delivery upload linked to the task the route created.
          expect(task.content).toContain(`CI failed on ${FORGE_SHA}`);
          expect(task.content).not.toContain("fixture failure excerpt");
          expect(state.uploads.length).toBeGreaterThan(0);
          expect(state.uploads.every((upload) => upload.taskId === created.id)).toBe(true);
          expect(state.uploads.map((upload) => upload.filename)).toContain(
            `ci-tests-${lateBranch ? retryJobId : 201}.log`,
          );
          await forge.deliver(event, payload, deliveryId);
          await forge.route();
          expect((await forge.inspect()).tasks).toHaveLength(1);
          expect(
            (await forge.inspect()).inbox.filter((row) => row.eventType === `${provider}.ci`),
          ).toHaveLength(lateBranch ? 2 : 1);
          forge.runtime.assertNoErrors();
        } finally {
          await forge.close();
        }
      });
    }

    test(`${provider}: shared CI head notifies both owners without choosing a branch; deployment refuses ambiguity`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge, client, projectId } = fixture;
      try {
        const workflow = await client.e2e.injectGoalWorkflow.mutate({ projectId });
        const owners = [];
        for (const branch of ["first-owner", "second-owner"]) {
          const task = await client.task.createQuick.mutate({
            projectId,
            workflowId: workflow.workflowId,
            kind: "goal",
            deliverable: "code",
            brief: `Work on ${branch}`,
            requirePlanApproval: false,
          });
          // A goal in execution lands its push without publishing a pull request.
          await client.e2e.setTaskStatePreset.mutate({
            projectId,
            taskId: task.id,
            preset: "executing",
          });
          const coordinatorAgentId = await publicationCoordinator(
            fixture,
            task.id,
            workflow.coordinatorRoleId,
          );
          expect(
            await client.e2e.driveForgePublication.mutate({
              projectId,
              taskId: task.id,
              coordinatorAgentId,
              mode: "push",
              branch,
              sha: FORGE_SHA,
            }),
          ).toMatchObject({ outcome: "succeeded" });
          owners.push(task.id);
        }
        checks(provider, forge, "failure", 1);
        const event = provider === "github" ? "workflow_run" : "Pipeline Hook";
        const payload = forge.pipeline({ kind: "workflow_run", conclusion: "failure" });
        const deliveryId = randomUUID();
        await forge.deliver(event, payload, deliveryId);
        await forge.deliver(event, payload, deliveryId);
        await expect
          .poll(async () => {
            await forge.route();
            const state = await forge.inspect();
            return state.inbox
              .filter((row) => row.eventType === `${provider}.ci.state`)
              .map((row) => row.completion);
          })
          .toEqual(["handed_off"]);
        await expect
          .poll(async () => {
            await forge.route();
            const state = await forge.inspect();
            const settled = state.inbox.find((row) => row.eventType === "forge_machine:ci:v1");
            const notified = [
              ...new Set(
                messages(state)
                  .filter((row) => row.message.includes(`CI failed on ${FORGE_SHA}`))
                  .map((row) => row.taskId),
              ),
            ].sort();
            return { verdict: settled?.payload, notified };
          })
          .toEqual({
            verdict: expect.objectContaining({
              branch: null,
              headSha: FORGE_SHA,
              outcome: "failed",
            }),
            notified: owners.sort(),
          });
        expect((await forge.inspect()).uploads).toHaveLength(0);
        await forge.deliver(
          provider === "github" ? "deployment_status" : "Deployment Hook",
          forge.deployment(),
        );
        await expect
          .poll(async () => {
            await forge.route();
            const state = await forge.inspect();
            const ids = new Set(
              state.inbox
                .filter((row) => row.eventType === `${provider}.deployment`)
                .map((row) => row.id),
            );
            return state.deliveries.filter((row) => ids.has(row.inboxId));
          })
          .toEqual([
            expect.objectContaining({
              decision: "refused",
              reason: "ambiguous_owner",
              status: "settled",
            }),
          ]);
        const state = await forge.inspect();
        expect(state.tasks).toHaveLength(2);
        expect(state.uploads).toHaveLength(0);
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    test(`${provider}: failed CI generations route one notice/upload wake and state-only changes request`, async ({
      page,
    }, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        const { task, publish } = await publicationTask(fixture);
        await publish("result");
        checks(provider, forge, "failure", 1);
        const event = provider === "github" ? "check_run" : "Pipeline Hook";
        const payload = forge.pipeline({ conclusion: "failure" });
        const deliveryId = randomUUID();
        await forge.deliver(event, payload, deliveryId);
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).inbox
              .filter((row) => row.eventType === `${provider}.ci.state`)
              .map((row) => row.completion);
          })
          .toEqual(["handed_off"]);
        await expect
          .poll(async () => {
            await forge.route();
            return (await deliveredCi(forge, task.id)).length;
          })
          .toBe(1);
        const failed = await forge.inspect();
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).reviews.filter(
              (row) => row.taskId === task.id && row.decision === "changes_requested",
            );
          })
          .toHaveLength(1);
        expect(failed.uploads).toEqual([
          expect.objectContaining({ taskId: task.id, sizeBytes: expect.any(Number) }),
        ]);
        const upload = failed.uploads[0];
        if (!upload) throw new Error("Failure log upload missing");
        await loginViaApi(page, { email: fixture.user.email, password: fixture.user.password });
        const download = await page.request.get(`${origin}/api/uploads/${upload.id}`);
        expect(download.ok()).toBe(true);
        expect(await download.text()).toContain("fixture failure excerpt");
        const [send] = await deliveredCi(forge, task.id);
        expect(send?.text).toContain("file:///repos/agents/");
        expect(send?.text).toContain(upload.id);
        expect(send?.text).not.toContain("upload://");
        await expect
          .poll(async () => {
            const state = await forge.inspect();
            return state.events.filter(
              (row) =>
                row.taskId === task.id &&
                row.eventType === "InputSent" &&
                JSON.stringify(row.payload).includes(`CI failed on ${FORGE_SHA}`),
            ).length;
          })
          .toBe(1);
        expect(
          (await forge.inspect()).events.some(
            (row) => row.taskId === task.id && row.eventType === "InputSent",
          ),
        ).toBe(true);
        await forge.deliver(event, payload, deliveryId);
        await forge.route();
        expect(
          (await forge.inspect()).inbox.filter((row) => row.eventType === `${provider}.ci.state`),
        ).toHaveLength(1);
        expect(await deliveredCi(forge, task.id)).toHaveLength(1);
        checks(provider, forge, "failure", 2);
        await forge.deliver(event, forge.pipeline({ conclusion: "failure", id: 202 }));
        await expect
          .poll(async () => {
            await forge.route();
            return (await deliveredCi(forge, task.id)).length;
          })
          .toBe(2);
        expect(
          (await forge.inspect()).reviews.filter((row) => row.taskId === task.id),
        ).toHaveLength(1);
        checks(provider, forge, "success", 3);
        await forge.deliver(event, forge.pipeline({ conclusion: "success", id: 203 }));
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).ci.find((row) => row.headSha === FORGE_SHA)
              ?.inventoryStatus;
          })
          .toBe("passed");
        expect(
          (await forge.inspect()).reviews.filter((row) => row.taskId === task.id),
        ).toHaveLength(1);
        expect((await forge.inspect()).tasks.find((row) => row.id === task.id)?.phase).toBe(
          "execute",
        );
        checks(provider, forge, "failure", 4);
        await forge.deliver(event, forge.pipeline({ conclusion: "failure", id: 204 }));
        await expect
          .poll(async () => {
            await forge.route();
            return (await deliveredCi(forge, task.id)).length;
          })
          .toBe(3);
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    test(`${provider}: renamed repository replacement refuses publication before PR lookup/adoption`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        const { publish } = await publicationTask(fixture);
        forge.rest.setPullRequests([1]);
        forge.rest.setRepositoryId(forge.rest.repositoryId + 1);
        const operationsBefore = forge.rest.boundOperations.length;
        await publish("push", undefined, false);
        await expect
          .poll(() => forge.rest.boundOperations.slice(operationsBefore))
          .toContainEqual(
            expect.objectContaining({
              type: "findPullRequests",
              expectedRepositoryId: forge.automationInput.repositoryId,
              refused: true,
            }),
          );
        expect(
          await fixture.client.e2e.probeForgeRepositoryReads.mutate({
            projectId: fixture.projectId,
          }),
        ).toEqual([
          { operation: "getPullRequest", reason: "repository_identity_mismatch" },
          { operation: "getPullRequestTarget", reason: "repository_identity_mismatch" },
        ]);
        const state = await forge.inspect();
        expect(state.channels).toHaveLength(0);
        expect(state.artifacts.filter((row) => row.type === "pr")).toHaveLength(0);
        expect(
          forge.rest.requests.filter((row) => /\/(pulls|merge_requests)(?:[/?]|$)/.test(row.path)),
        ).toHaveLength(0);
        expect(forge.rest.comments).toHaveLength(0);
        expect(forge.rest.boundOperations).toContainEqual(
          expect.objectContaining({
            expectedRepositoryId: forge.automationInput.repositoryId,
            refused: true,
          }),
        );
        for (const type of ["getPullRequest", "getPullRequestTarget"])
          expect(forge.rest.boundOperations).toContainEqual(
            expect.objectContaining({
              type,
              expectedRepositoryId: forge.automationInput.repositoryId,
              refused: true,
            }),
          );
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    test(`${provider}: disabled PR follow-up refuses attachment but keeps provider state application`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge, client, projectId } = fixture;
      try {
        const loops = await client.loop.list.query({ projectId });
        for (const loop of loops.filter((row) => row.action === "follow_up"))
          await client.loop.setEnabled.mutate({ loopId: loop.id, enabled: false });
        const { publish } = await publicationTask(fixture);
        expect(await publish("push")).toMatchObject({ outcome: "succeeded" });
        const state = await forge.inspect();
        expect(state.channels).toHaveLength(0);
        expect(
          state.events.filter((row) => row.eventType === "TaskPullRequestNotAttached"),
        ).toHaveLength(0);
        expect(forge.rest.comments).toHaveLength(0);
        await forge.deliver(
          provider === "github" ? "pull_request" : "Merge Request Hook",
          forge.pr(),
        );
        await expect
          .poll(async () => {
            await forge.route();
            return prStateFactApplied(fixture, provider);
          })
          .toBe(true);
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    test(`${provider}: reviewed-head conflict gates once and resolution clears`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        const { task, publish } = await publicationTask(fixture);
        await publish("result");
        await waitForPublishedMergeability(forge, task.id, "false");
        forge.rest.setPullRequestState({ mergeable: null });
        await forge.deliver(
          provider === "github" ? "pull_request" : "Merge Request Hook",
          forge.pr(),
        );
        await expect
          .poll(async () => {
            await forge.route();
            const episode = (await forge.inspect()).artifacts.find(
              (row) => row.taskId === task.id && row.type === "pr",
            )?.refData.mergeabilityEpisode;
            return episode && typeof episode === "object" && !Array.isArray(episode)
              ? episode.checkingObserved
              : false;
          })
          .toBe(true);
        forge.rest.setPullRequestState({ mergeable: false });
        await forge.deliver(
          provider === "github" ? "pull_request" : "Merge Request Hook",
          forge.pr(),
        );
        await waitForPublishedMergeability(forge, task.id, "true");
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).reviews.filter(
              (row) => row.taskId === task.id && row.decision === "changes_requested",
            );
          })
          .toHaveLength(1);
        forge.rest.setPullRequestState({ mergeable: true });
        await forge.deliver(
          provider === "github" ? "pull_request" : "Merge Request Hook",
          forge.pr(),
        );
        await waitForPublishedMergeability(forge, task.id, "false");
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    test(`${provider}: confirmed owned tag and deployment reach the commit owner, while CI leaves a closed task alone`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        const { task, publish, agentId } = await publicationTask(fixture);
        expect(await publish("push")).toMatchObject({ outcome: "succeeded" });
        forge.rest.setTag("fixture", FORGE_SHA);
        await forge.deliver(provider === "github" ? "push" : "Tag Push Hook", forge.tag());
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).tags;
          })
          .toContainEqual({ taskId: task.id, tag: "fixture", head: FORGE_SHA });
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).deliveries.some(
              (row) => row.taskId === task.id && row.decision === "followup",
            );
          })
          .toBe(true);
        const tagInput = await forge.runtime.waitForCommand(
          (command): command is Extract<RuntimeCommandBody, { type: "SendInput" }> =>
            command.type === "SendInput" &&
            command.agentId === String(agentId) &&
            command.text.includes("fixture"),
        );
        await finishFakeInput(forge, tagInput);
        forge.rest.setPullRequestState({ state: "merged", mergeCommitSha: "d".repeat(40) });
        await forge.deliver(
          provider === "github" ? "pull_request" : "Merge Request Hook",
          forge.pr(),
        );
        await expect
          .poll(
            async () => {
              await forge.route();
              return (await forge.inspect()).ownership;
            },
            { timeout: 60_000 },
          )
          .toContainEqual({ taskId: task.id, commitSha: "d".repeat(40), kind: "merge" });
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).tasks.find((row) => row.id === task.id)?.phase;
          })
          .toBe("closed");
        const beforeCi = await forge.inspect();
        const knownFacts = new Set(beforeCi.inbox.map((row) => row.id));
        checks(provider, forge, "failure", 1);
        await forge.deliver(
          provider === "github" ? "check_run" : "Pipeline Hook",
          forge.pipeline({ conclusion: "failure", sha: "d".repeat(40) }),
        );
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).inbox
              .filter((row) => !knownFacts.has(row.id) && row.eventType === `${provider}.ci.state`)
              .map((row) => row.completion);
          })
          .toEqual(["handed_off"]);
        const afterCi = await forge.inspect();
        expect(afterCi.ci.filter((row) => row.headSha === "d".repeat(40))).toHaveLength(0);
        expect(afterCi.uploads).toEqual(beforeCi.uploads);
        expect(messages(afterCi).filter((row) => row.taskId === task.id)).toEqual(
          messages(beforeCi).filter((row) => row.taskId === task.id),
        );
        await forge.deliver(
          provider === "github" ? "deployment_status" : "Deployment Hook",
          forge.deployment("d".repeat(40)),
        );
        await expect
          .poll(async () => {
            await forge.route();
            return messages(await forge.inspect()).some(
              (row) => row.taskId === task.id && row.message.includes(`commit ${"d".repeat(40)}`),
            );
          })
          .toBe(true);
        expect((await forge.inspect()).tasks).toHaveLength(1);
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });

    test(`${provider}: signed issue → task → accepted Result comment on issue`, async ({
      page,
    }, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        expect(
          (await forge.deliver(provider === "github" ? "issues" : "Issue Hook", forge.issue()))
            .status,
        ).toBe(200);
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).tasks.length;
          })
          .toBe(1);
        const state = await forge.inspect();
        const task = state.tasks[0];
        if (!task) throw new Error("Task missing");
        expect(state.channels).toEqual([
          expect.objectContaining({
            taskId: task.id,
            kind: "issue_comment",
            result: true,
            privacy: "public",
          }),
        ]);
        const summary = `Forge Result ${fixture.unique}`;
        await acceptResult(fixture, page, task.id, origin, summary);
        await expect
          .poll(() => forge.rest.comments.some((comment) => comment.body.includes(summary)), {
            timeout: 30_000,
          })
          .toBe(true);
        await expect
          .poll(async () => (await forge.inspect()).outbox)
          .toContainEqual(
            expect.objectContaining({ taskId: task.id, op: "result_card", status: "sent" }),
          );
        expect(forge.rest.requests).toContainEqual(
          expect.objectContaining({
            method: "POST",
            path: expect.stringMatching(
              provider === "github" ? /\/issues\/1\/comments$/ : /\/issues\/1\/notes$/,
            ),
          }),
        );
        forge.runtime.assertNoErrors();
      } finally {
        await writeFile(
          info.outputPath("forge-state.json"),
          JSON.stringify(
            {
              state: await forge.inspect(),
              requests: forge.rest.requests,
              comments: forge.rest.comments,
            },
            null,
            2,
          ),
        );
        await forge.close();
      }
    });

    test(`${provider}: unaddressed push follow-up reaches the branch owner without attaching its PR`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider, "pat");
      const { client, projectId, forge } = fixture;
      try {
        const self = await client.user.getSelf.query();
        if (!self) throw new Error("Missing user");
        await client.loop.create.mutate({
          projectId,
          name: "Owner-authored push follow-up",
          action: "follow_up",
          runAsUserId: self.id,
          trigger: {
            provider,
            eventTypes: [`${provider}.push`],
            authorityConfig: {
              ...parseForgeRemoteConnectionKey(provider, forge.automationInput.connectionKey),
              repository: {
                host: forge.automationInput.host,
                id: forge.automationInput.repositoryId,
              },
            },
          },
          config: {
            ownerResolver: "task_code",
            messages: { [`${provider}.push`]: "{event.text}" },
            channelReplies: "{event.text}",
            attachAsChannel: true,
            afterClose: { mode: "reopen", ttlDays: 7 },
          },
        });
        const task = await client.task.create.mutate({
          projectId,
          workflowId: fixture.workflowId,
          slug: "branch-owner",
          title: "Branch owner",
          content: "Own pushed branch",
          deliverable: "answer",
          requirePlanApproval: false,
        });
        await client.e2e.setTaskStatePreset.mutate({
          projectId,
          taskId: task.id,
          preset: "executing",
        });
        await client.e2e.seedForgeBranch.mutate({
          projectId,
          taskId: task.id,
          branch: "feature/test",
          sha: FORGE_SHA,
          runtimeId: forge.runtime.runtimeId,
        });
        forge.rest.setPullRequests([1]);
        expect(
          (await forge.deliver(provider === "github" ? "push" : "Push Hook", forge.push())).status,
        ).toBe(200);
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).deliveries.some(
              (row) => row.taskId === task.id && row.decision === "followup",
            );
          })
          .toBe(true);
        const state = await forge.inspect();
        expect(state.tasks).toHaveLength(1);
        expect(state.channels.filter((row) => row.taskId === task.id)).toHaveLength(0);
        expect(messages(state).filter((row) => row.taskId === task.id)).toHaveLength(1);
        expect(forge.rest.comments).toHaveLength(0);
        forge.runtime.assertNoErrors();
      } finally {
        await writeFile(
          info.outputPath("forge-state.json"),
          JSON.stringify(
            {
              state: await forge.inspect(),
              requests: forge.rest.requests,
              comments: forge.rest.comments,
            },
            null,
            2,
          ),
        );
        await forge.close();
      }
    });

    test(`${provider}: repository identity mismatch refuses input before comment mutation`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        forge.rest.setRepositoryId(forge.rest.repositoryId + 1);
        expect(
          (await forge.deliver(provider === "github" ? "issues" : "Issue Hook", forge.issue()))
            .status,
        ).toBe(200);
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).deliveries.some(
              (row) => row.reason === "repository_identity_mismatch",
            );
          })
          .toBe(true);
        expect((await forge.inspect()).tasks).toHaveLength(0);
        expect(
          forge.rest.requests.filter(
            (row) => row.method === "POST" && !row.path.startsWith("/app/"),
          ),
        ).toHaveLength(0);
        expect(forge.rest.comments).toHaveLength(0);
        forge.runtime.assertNoErrors();
      } finally {
        await writeFile(
          info.outputPath("forge-state.json"),
          JSON.stringify(
            {
              state: await forge.inspect(),
              requests: forge.rest.requests,
              comments: forge.rest.comments,
            },
            null,
            2,
          ),
        );
        await forge.close();
      }
    });

    test(`${provider}: unmapped writer receives exactly one sign-in reply on replay`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { forge } = fixture;
      try {
        forge.rest.setPermission(String(forge.writerId + 1), 40);
        const event = provider === "github" ? "issue_comment" : "Note Hook";
        const body = forge.comment("@unc implement this unmapped request", forge.writerId + 1);
        const id = randomUUID();
        expect((await forge.deliver(event, body, id)).status).toBe(200);
        await forge.route();
        await expect
          .poll(
            () => forge.rest.comments.filter((comment) => /sign.in/i.test(comment.body)).length,
            { timeout: 30_000 },
          )
          .toBe(1);
        expect((await forge.deliver(event, body, id)).status).toBe(200);
        await forge.route();
        expect(forge.rest.comments.filter((comment) => /sign.in/i.test(comment.body))).toHaveLength(
          1,
        );
        expect((await forge.inspect()).tasks).toHaveLength(0);
        forge.runtime.assertNoErrors();
      } finally {
        await writeFile(
          info.outputPath("forge-state.json"),
          JSON.stringify(
            {
              state: await forge.inspect(),
              requests: forge.rest.requests,
              comments: forge.rest.comments,
            },
            null,
            2,
          ),
        );
        await forge.close();
      }
    });
  }

  for (const kind of ["check_suite", "workflow_run"] as const) {
    test(`GitHub PAT ${kind}-only ingress reaches the per-SHA job`, async ({}, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, "github", "pat");
      const { forge } = fixture;
      try {
        const { publish } = await publicationTask(fixture);
        expect(await publish("push")).toMatchObject({ outcome: "succeeded" });
        checks("github", forge, "success", 1);
        expect((await forge.deliver(kind, forge.pipeline({ kind }))).status).toBe(200);
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).ci.find((row) => row.headSha === FORGE_SHA)?.lastOutcome;
          })
          .toBe("passed");
        expect(forge.rest.boundOperations).toContainEqual(
          expect.objectContaining({
            type: "readCommitChecks",
            expectedRepositoryId: forge.automationInput.repositoryId,
            refused: false,
          }),
        );
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    });
  }

  test("GitLab goal create and adoption publish metadata without attaching or posting to the PR", async ({}, info) => {
    const origin = info.project.use.baseURL;
    if (!origin) throw new Error("Missing baseURL");
    for (const mode of ["create", "adopt"] as const) {
      const fixture = await setup(origin, "gitlab");
      const { forge, client, projectId } = fixture;
      try {
        forge.rest.setConfidential(true);
        await forge.deliver(
          "Issue Hook",
          forge.issue("@unc implement PRIVATE GOAL", forge.writerId, true),
        );
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).tasks.length;
          })
          .toBe(1);
        const source = (await forge.inspect()).tasks[0];
        if (!source) throw new Error("Private source missing");
        const goalWorkflow = await client.e2e.injectGoalWorkflow.mutate({ projectId });
        const goal = await client.task.createQuick.mutate({
          projectId,
          workflowId: goalWorkflow.workflowId,
          kind: "goal",
          deliverable: "code",
          brief: "PRIVATE GOAL SECRET",
          requirePlanApproval: false,
        });
        const goalTitle = "Publish the private goal";
        await client.task.update.mutate({ projectId, taskId: goal.id, title: goalTitle });
        await client.e2e.setTaskStatePreset.mutate({
          projectId,
          taskId: goal.id,
          preset: "assessing",
        });
        const incarnationId = randomUUID();
        const { agentId } = await client.e2e.injectAgent.mutate({
          projectId,
          taskId: goal.id,
          roleId: goalWorkflow.coordinatorRoleId,
          wireName: "coordinator",
          state: "idle",
          runtimeId: forge.runtime.runtimeId,
          pid: 4242,
          turnIncarnationId: incarnationId,
          seedLifecycle: true,
        });
        forge.runtime.rememberAgentIdentity(String(agentId), {
          executionGeneration: 0,
          spawnIncarnationId: incarnationId,
          turnEpoch: 0,
        });
        const publish = (mode: "push" | "result") =>
          client.e2e.driveForgePublication.mutate({
            projectId,
            taskId: goal.id,
            coordinatorAgentId: agentId,
            mode,
            summary: "PRIVATE GOAL RESULT",
            branch: "feature/test",
            sha: FORGE_SHA,
          });
        if (mode === "adopt") {
          expect(await publish("push")).toMatchObject({ outcome: "succeeded" });
        }
        const createdBefore = forge.rest.boundOperations.filter(
          (op) => op.type === "createPullRequest",
        ).length;
        const driven = await publish("result");
        if (!("expected" in driven) || !driven.expected)
          throw new Error("Publication snapshot missing");
        expect((await settledPublicationProbe(forge, driven.expected))?.outcome).toBe("succeeded");
        expect(forge.rest.getPullRequestText().title).toBe(
          `unc #${String(goal.number)}: ${goalTitle}`,
        );
        expect(
          forge.rest.boundOperations.filter((operation) => operation.type === "createPullRequest"),
        ).toHaveLength(createdBefore + (mode === "create" ? 1 : 0));
        expect(forge.rest.getPullRequestText().body).not.toContain("PRIVATE GOAL SECRET");
        expect(forge.rest.getPullRequestText().body).not.toContain("PRIVATE GOAL RESULT");
        const published = await forge.inspect();
        expect(published.channels.filter((row) => row.taskId === goal.id)).toHaveLength(0);
        expect(published.outbox.filter((row) => row.taskId === goal.id)).toHaveLength(0);
        expect(forge.rest.comments).toHaveLength(0);
        forge.runtime.assertNoErrors();
      } finally {
        await forge.close();
      }
    }
  });

  for (const provider of ["github", "gitlab"] as const) {
    test(`${provider}: Share result grants post a Result to a public forge channel once`, async ({
      page,
    }, info) => {
      const origin = info.project.use.baseURL;
      if (!origin) throw new Error("Missing baseURL");
      const fixture = await setup(origin, provider);
      const { client, projectId, forge } = fixture;
      try {
        expect(
          (
            await forge.deliver(
              provider === "github" ? "issues" : "Issue Hook",
              forge.issue("@unc implement shareable result"),
            )
          ).status,
        ).toBe(200);
        await expect
          .poll(async () => {
            await forge.route();
            return (await forge.inspect()).tasks.length;
          })
          .toBe(1);
        const task = (await forge.inspect()).tasks[0];
        if (!task) throw new Error("Task missing");
        // Routed Start revalidates the original channel before the private sharing setup.
        await expect
          .poll(
            async () =>
              (await forge.inspect()).agents.some(
                (row) => row.taskId === task.id && row.wireName === "coordinator",
              ),
            { timeout: 40000 },
          )
          .toBe(true);
        const channels = await client.e2e.prepareForgeResultDisclosure.mutate({
          projectId,
          taskId: task.id,
        });
        const summary = `OWNER-SHARED-${fixture.unique}`;
        const attemptId = await acceptResult(fixture, page, task.id, origin, summary);
        expect(
          forge.rest.comments.filter(
            (comment) => comment.targetNumber === 99 && comment.body.includes(summary),
          ),
        ).toHaveLength(0);
        const shared = await client.e2e.shareForgeResult.mutate({
          attemptId,
          projectId,
          taskId: task.id,
          ...channels,
        });
        await expect
          .poll(
            async () => {
              await forge.route();
              return (await forge.inspect()).outbox.find((row) => row.id === shared.opId)?.status;
            },
            { timeout: 30_000 },
          )
          .toBe("sent");
        expect(
          forge.rest.comments.filter(
            (comment) => comment.targetNumber === 99 && comment.body.includes(summary),
          ),
        ).toHaveLength(1);
        await client.e2e.shareForgeResult.mutate({
          attemptId,
          projectId,
          taskId: task.id,
          ...channels,
        });
        await forge.route();
        expect(
          forge.rest.comments.filter(
            (comment) => comment.targetNumber === 99 && comment.body.includes(summary),
          ),
        ).toHaveLength(1);
      } finally {
        await forge.close();
      }
    });
  }
});
