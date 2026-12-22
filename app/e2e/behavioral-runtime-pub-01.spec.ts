// Covers PUB-01.
import { expect, test } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  editsFiles,
  responds,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { waitForMemoryReviewCompletion } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { openResultReview } from "./helpers/behavioral-review";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns, observeAgentCommit } from "./helpers/behavioral-result-evidence";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";
import { loginViaApi, skipEmptyWelcome } from "./helpers/login";
import { E2E_INSTANCE_ADMIN_EMAIL, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { sealForAccount } from "./helpers/sealed-secrets";
import { renderedTaskActionCredentials } from "./helpers/task-action";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { createTrpcClient } from "./helpers/trpc-client";

const PATH = "src/tray/publication-window.ts";
const CHECK = "tray-tests";
const CI_FAILURE = /CI check "[^"]+" failed\./;
const CI_REMINDER = /^CI is still failing/;
const PREVIEW = /^Do `mem search dev server`/;

test("PUB-01 Publication recovers and CI sends the Result back", async ({ page }, info) => {
  test.setTimeout(1_200_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        const task = required(scenario.tasks[0], "Task");
        task.requirePlanApproval = false;
        task.validationEffort = "off";
        return scenario;
      },
    },
    async (fixture) => {
      const provider = required(fixture.provider, "GitLab provider");
      const mrUrl = `${provider.repoUrl}/-/merge_requests/1`;
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const hooks = createGitLabWebhooks({
        provider,
        baseURL: required(info.project.use.baseURL, "baseURL"),
      });
      const initialCommit = fixture.gate("pub-01-initial-commit");
      const manualPreviewTurn = fixture.gate("pub-01-manual-preview-turn");
      const repairReady = fixture.gate("pub-01-repair-ready");
      const repairCommit = fixture.gate("pub-01-repair-commit");
      const repairTurn = fixture.gate("pub-01-repair-turn");
      const { client } = fixture.seeded;
      const setPreview = (runDevServer: boolean) =>
        client.task.setRunDevServer.mutate({ ...state.owner, runDevServer });
      const coordinatorState = async () =>
        (await state.agents()).agents.find((agent) => agent.wireName === "coordinator")?.state;
      const publication = async () =>
        required((await state.results()).currentResult?.attempts.at(-1), "Result attempt")
          .publication;
      const publicationEffects = (observe = false) =>
        fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
          ...state.owner,
          kinds: ["result_publish"],
          observe,
          timeoutMs: 300_000,
        });
      const creates = () =>
        provider.requests.filter(
          (request) => request.method === "POST" && request.path.endsWith("/merge_requests"),
        );
      const pr = async () =>
        required(
          (await state.artifacts()).artifacts.find((artifact) => artifact.type === "pr"),
          "PR artifact",
        );
      const ciSnapshot = async () => {
        const artifact = await pr();
        return {
          headSha: artifact.refData.headSha,
          ci: Object.fromEntries(
            Object.entries(artifact.refData).filter(([key]) => key.startsWith("ci_")),
          ),
        };
      };
      const expectCiStatus = async (label: string) => {
        const row = page.getByTestId("pr-row").filter({ has: page.locator(`a[href="${mrUrl}"]`) });
        await expect(row).toBeVisible({ timeout: 20_000 });
        await expect(
          row.getByTestId("pr-ci-dot").getByRole("img", { name: label, exact: true }),
        ).toBeVisible();
      };
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(submitsPlan("# Plan\n\nPublish the thermostat window and repair any CI failure."))
            .on(
              PLAN_APPROVED,
              editsFiles({ [PATH]: "export const servingWindow = 1;\n" }),
              commits("feat: implement the serving window", [PATH]),
              awaitsRelease(initialCommit, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "pub-01-initial",
                summary: "Serving window ready for review.",
              }),
            )
            .on(
              CI_FAILURE,
              awaitsRelease(repairReady, { timeoutMs: 120_000 }),
              editsFiles({ [PATH]: "export const servingWindow = 3;\n" }),
              commits("fix: repair the serving window CI failure", [PATH]),
              awaitsRelease(repairCommit, { timeoutMs: 120_000 }),
              submitsResult({
                command_id: "pub-01-repaired",
                summary: "Serving window repaired after CI feedback.",
              }),
              awaitsRelease(repairTurn, { busy: true, timeoutMs: 120_000 }),
              responds("The repaired head is ready for review."),
            )
            .on(
              PREVIEW,
              awaitsRelease(manualPreviewTurn, { busy: true, timeoutMs: 120_000 }),
              responds("Preview instruction received."),
            )
            .onEach(PREVIEW, responds("Preview instruction received.")),
        ).build(),
      );
      provider.rejectPushes();
      try {
        await fixture.boot({
          afterConnect: async (runtimeId) => {
            await hooks.ensureRegistered(fixture.seeded.client, fixture.seeded.projectId);
            const { client, projectId } = fixture.seeded;
            const member = required(await client.user.getSelf.query(), "CI follow-up member");
            const [connection] = await client.loop.listConnections.query({
              projectId,
              authorityKind: "gitlab_repository",
            });
            // CI notices are loop-routed; registering the hook only admits observations.
            await client.loop.create.mutate({
              projectId,
              name: "PUB-01 failed CI follow-up",
              action: "follow_up",
              runAsUserId: member.id,
              trigger: {
                provider: "gitlab",
                eventTypes: ["gitlab.ci"],
                authorityConfig: required(connection, "GitLab connection").authorityConfig,
                conditions: [{ path: "payload.outcome", op: "eq", value: "failed" }],
              },
              config: {
                ownerResolver: "task_code",
                messages: {
                  "gitlab.ci": `CI check "${CHECK}" failed.\n\n{payload.failureSummary}\n\n{payload.uploadRefs}`,
                },
                afterClose: { mode: "stop", ttlDays: 0 },
              },
            });
            const workflow = required(
              await client.workflow.get.query({ projectId, id: fixture.seeded.workflowId }),
              "Code workflow",
            );
            const conversation = required(
              await client.workflow.create.mutate({
                projectId,
                name: "PUB-01-conversation",
                coordinatorRoleId: workflow.coordinatorRoleId,
                roleIds: [],
                isCollabWorkflow: true,
              }),
              "Conversation workflow",
            );
            const accountId = fixture.seeded.user.accountId;
            const project = { accountId, projectId };
            const remoteId = required(
              (await client.projectRemotes.get.query(project)).defaultRemoteId,
              "Default attachment",
            );
            const ref = { ...project, remoteId };
            const { status } = await client.projectRemotes.forgeAutomation.query(ref);
            // Machine follow-ups require explicit Connect for this repository destination.
            await client.projectRemotes.connectForgeAutomation.mutate({
              ...ref,
              expectedEpoch: status.epoch,
              expectedAuthorityVersion: required(status.authorityVersion, "Forge authority"),
              runtimeId,
              implementWorkflowId: workflow.id,
              converseWorkflowId: conversation.id,
              runAsUserId: member.id,
            });
          },
        });
        await fixture.go();
        const initial = await releaseObservedCommit(fixture, initialCommit);
        await state.waitForAttempts(1);
        await state.waitForPhase("assess");

        await test.step("PUB-01-Push-Failure", async () => {
          await expect
            .poll(async () => (await publication()).state, { timeout: 120_000 })
            .toBe("failed");
          await expect
            .poll(
              async () => {
                const [effect] = await publicationEffects(true);
                return (
                  effect?.state === "dead" &&
                  Boolean(effect.lastError) &&
                  effect.leaseToken === null &&
                  effect.leaseExpiresAt === null
                );
              },
              { timeout: 300_000 },
            )
            .toBe(true);
          await fixture.seeded.client.e2e.setResultPublishHold.mutate({
            ...state.owner,
            hold: true,
          });
          await openResultReview(page);
          const panel = page.getByTestId("result-panel");
          await expect(panel).toContainText("Pull request failed");
          await expect(
            panel.getByRole("button", { name: "Retry publication", exact: true }),
          ).toBeEnabled();
          const failed = await publication();
          expect(failed.failure).toBeTruthy();
          await expect(panel).toContainText(required(failed.failure, "Publication failure"));
          const effects = await publicationEffects(true);
          expect(effects).toHaveLength(1);
          expect(effects[0]?.lastError).toBeTruthy();
          expect(provider.receivePackAttempts.some((attempt) => attempt.rejected)).toBe(true);
          expect(creates()).toHaveLength(0);
          expect(provider.mergeRequestState(1)).toBeNull();
          await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
            /^Accepted/,
          );
          await expect(page.getByRole("dialog", { name: "Result", exact: true })).not.toContainText(
            "Accepted",
          );
        });

        await test.step("PUB-01-Retry-Publication", async () => {
          const retry = page
            .getByTestId("result-panel")
            .getByRole("button", { name: "Retry publication", exact: true });
          await expect(retry).toBeEnabled();
          provider.allowPushes();
          const responsePromise = page.waitForResponse((response) =>
            response.url().includes("task.retryResultPublication"),
          );
          await retry.click();
          const response = await responsePromise;
          expect(response.ok()).toBe(true);
          expect(await response.json()).toMatchObject([
            { result: { data: { json: { replayed: false } } } },
          ]);
          const [rearmed] = await publicationEffects(true);
          expect(rearmed).toMatchObject({ state: "pending", lastError: null, leaseToken: null });
          await fixture.seeded.client.e2e.setResultPublishHold.mutate({
            ...state.owner,
            hold: false,
          });
          const effects = await publicationEffects();
          expect(effects).toHaveLength(1);
          expect(effects[0]).toMatchObject({ kind: "result_publish", state: "succeeded" });
          expect(await publication()).toMatchObject({
            state: "designated",
            designation: {
              provider: "gitlab",
              headBranch: fixture.branch("coordinator"),
              submittedHeadSha: initial.sha,
              pullRequestNumber: 1,
              pullRequestUrl: mrUrl,
            },
          });
          expect(provider.branchHead(fixture.branch("coordinator"))).toBe(initial.sha);
          const initialLookups = provider.requests.filter(
            (request) => request.method === "GET" && request.path.includes("/merge_requests?"),
          );
          expect(initialLookups).toHaveLength(1);
          expect(creates()).toHaveLength(1);
          await publicationEffects();
          expect(creates()).toHaveLength(1);
        });

        await test.step("PUB-01-Published-Is-Unaccepted", async () => {
          await page.reload();
          await suppressToastPointerEvents(page);
          await openResultReview(page);
          const repository = page
            .getByTestId("result-panel")
            .getByTestId("result-item-repository_snapshot");
          await expect(repository).toContainText("MR #1");
          // The external-link policy gives loopback provider evidence a local task target.
          await expect(repository).toHaveAttribute(
            "href",
            `/api/go/task/${encodeURIComponent(fixture.task.id)}`,
          );
          await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
            /^Accepted/,
          );
          await expect(page.getByRole("dialog", { name: "Result", exact: true })).not.toContainText(
            "Accepted",
          );
          await page.keyboard.press("Escape");
          await expect(page.getByTestId("result-panel")).not.toBeVisible();
          await expect(page.getByTestId("sidebar-result-findings")).toBeVisible();
          await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
            /^Accepted/,
          );
        });

        await test.step("PUB-01-Manual-Preview", async () => {
          provider.setPipeline({
            sha: initial.sha,
            id: 101,
            jobs: [{ id: 1001, name: CHECK, status: "running" }],
          });
          await hooks.deliver(hooks.pipelineHook());
          await expectCiStatus("CI in progress");
          await waitForMemoryReviewCompletion(fixture);
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe("submitted");
          expect(await observer.prompts("coordinator", PREVIEW)).toHaveLength(0);
          await setPreview(true);
          const prompt = await observer.waitForPrompt("coordinator", PREVIEW);
          expect(prompt.promptText).toContain("call `run_dev_server`");
          await expectCiStatus("CI in progress");
          await fixture.waitForGate(manualPreviewTurn);
          await expect.poll(coordinatorState, { timeout: 40_000 }).toBe("working");
          expect(await observer.prompts("coordinator", PREVIEW)).toHaveLength(1);
          await setPreview(false);
        });

        await test.step("PUB-01-CI-Failure", async () => {
          provider.setPipeline({
            sha: initial.sha,
            id: 101,
            jobs: [{ id: 1001, name: CHECK, status: "failed" }],
          });
          const failed = await hooks.deliver(hooks.pipelineHook());
          // While preview holds the coordinator the CI dot shows the handoff.
          await expectCiStatus("Sending CI failure to the coordinator");
          await state.waitForPhase("execute");
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
            "changes_requested",
          );
          await fixture.release(manualPreviewTurn);
          await observer.waitForTurn("coordinator", PREVIEW);
          const notice = await observer.waitForPrompt("coordinator", CI_FAILURE);
          expect(notice.promptText).toContain(`CI check "${CHECK}" failed.`);
          await fixture.waitForGate(repairReady);
          await expectCiStatus("CI / merge issues");
          expect(await observer.prompts("coordinator", CI_FAILURE)).toHaveLength(1);
          await hooks.replay(failed);
          expect(await observer.prompts("coordinator", CI_FAILURE)).toHaveLength(1);
          await state.waitForPhase("execute");
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
            "changes_requested",
          );
        });

        const repairedSha = await test.step("PUB-01-CI-Repaired", async () => {
          await fixture.release(repairReady);
          const repaired = await releaseObservedCommit(fixture, repairCommit);
          expect(repaired.sha).not.toBe(initial.sha);
          await state.waitForAttempts(2);
          expect(await observer.prompts("coordinator", CI_REMINDER)).toHaveLength(0);
          const effects = await publicationEffects();
          expect(effects).toHaveLength(2);
          expect(effects.every((effect) => effect.state === "succeeded")).toBe(true);
          expect(await publication()).toMatchObject({
            state: "designated",
            designation: {
              submittedHeadSha: repaired.sha,
              pullRequestNumber: 1,
              pullRequestUrl: mrUrl,
            },
          });
          expect(provider.branchHead(fixture.branch("coordinator"))).toBe(repaired.sha);
          expect(creates()).toHaveLength(1);
          const beforeLateFailure = await ciSnapshot();
          expect(beforeLateFailure.headSha).toBe(repaired.sha);
          provider.setPipeline({
            sha: initial.sha,
            id: 102,
            jobs: [{ id: 1002, name: CHECK, status: "failed" }],
          });
          await hooks.deliver(hooks.pipelineHook());
          expect(await ciSnapshot()).toEqual(beforeLateFailure);
          expect(await observer.prompts("coordinator", CI_FAILURE)).toHaveLength(1);
          expect(await observer.prompts("coordinator", CI_REMINDER)).toHaveLength(0);
          return repaired.sha;
        });

        await test.step("PUB-01-Preview-While-Working", async () => {
          provider.setPipeline({
            sha: repairedSha,
            id: 103,
            jobs: [{ id: 1003, name: CHECK, status: "running" }],
          });
          await hooks.deliver(hooks.pipelineHook());
          await expectCiStatus("CI in progress");
          await state.waitForPhase("assess");
          await fixture.waitForGate(repairTurn);
          // The coordinator is still working on the repaired Result while CI runs
          // on its head; the toggle's instruction reaches it after this turn.
          await expect.poll(coordinatorState, { timeout: 40_000 }).toBe("working");
          const [manual] = await observer.prompts("coordinator", PREVIEW);
          const manualSequence = required(manual, "Manual preview prompt").sequence;
          await setPreview(true);
          await fixture.release(repairTurn);
          const instruction = await observer.waitForPrompt("coordinator", PREVIEW, manualSequence);
          expect(instruction.promptText).toContain("call `run_dev_server`");
          await expectCiStatus("CI in progress");
          provider.setPipeline({
            sha: repairedSha,
            id: 103,
            jobs: [{ id: 1003, name: CHECK, status: "success" }],
          });
          await hooks.deliver(hooks.pipelineHook());
          await expectCiStatus("All checks passing");
          await expect
            .poll(
              async () =>
                (
                  await client.task.entity.query({
                    projectId: state.owner.projectId,
                    id: fixture.task.id,
                  })
                )?.reviewChecksPending,
              { timeout: 40_000, message: "CI inventory settled for the repaired Result" },
            )
            .toBe(false);
          await state.waitForPhase("assess");
          expect((await state.results()).currentResult?.attempts.at(-1)?.state).toBe("submitted");
          await page.reload();
          await openResultReview(page);
          await expect(page.getByTestId("result-attempt-switcher")).toHaveText(/Attempt 2 of 2/);
          await expect(page.getByRole("dialog", { name: "Result", exact: true })).toContainText(
            "Ready for review",
          );
          await expect(page.getByTestId("sidebar-result-findings")).not.toHaveAccessibleName(
            /^Accepted/,
          );
          expect(await observer.prompts("coordinator", CI_FAILURE)).toHaveLength(1);
          expect(creates()).toHaveLength(1);
        });
        await observer.waitForTurn("coordinator", CI_FAILURE);
        expect(await observer.prompts("coordinator", CI_REMINDER)).toHaveLength(0);
        await assertScriptedTurns(fixture, ["coordinator"]);
      } finally {
        observer.dispose();
        await fixture.seeded.client.e2e.setResultPublishHold.mutate({
          ...state.owner,
          hold: false,
        });
      }
    },
  );
});

test("ordinary Start publishes and settles CI on the saved non-default repository", async ({
  browser,
  page,
  request,
}, info) => {
  test.setTimeout(360_000);
  const baseURL = required(info.project.use.baseURL, "baseURL");
  if ((await createTrpcClient(baseURL, "").bootstrap.status.query()).isFirstRun) {
    // This proof can run against a fresh server without running other browser journeys.
    const admin = await seedAuthUserAndOrg(request, {
      email: E2E_INSTANCE_ADMIN_EMAIL,
      password: "pinned-start-instance-setup",
      handle: "start-instance-admin",
      organizationHandle: "start-instance-org",
    });
    const welcome = await browser.newPage({ baseURL });
    try {
      await loginViaApi(welcome, admin);
      await welcome.goto("/onboarding");
      await skipEmptyWelcome(welcome);
    } finally {
      await welcome.close();
    }
  }
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      extraFakeGitLab: 1,
      runtimeWsProxy: true,
      scenario: (unique, provider) => {
        const scenario = behavioralScenario(unique, provider);
        required(scenario.tasks[0], "Task").requirePlanApproval = false;
        return scenario;
      },
    },
    async (fixture) => {
      const original = required(fixture.provider, "Original GitLab repository");
      const sibling = required(fixture.extraProviders[0], "Sibling GitLab repository");
      const { client, projectId, user } = fixture.seeded;
      const owner = { accountId: user.accountId, projectId };
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const commitGate = fixture.gate("pinned-result-commit");
      const summary = "Publish the serving window change on the original repository.";
      const branch = fixture.branch("coordinator");
      const reviewNotices = async () =>
        (await observer.cards()).filter(
          ({ taskId, category }) => taskId === fixture.task.id && category === "taskReview",
        );
      const creates = (provider: typeof original) =>
        provider.requests.filter(
          ({ method, path }) => method === "POST" && path.endsWith("/merge_requests"),
        );

      // Distinct main heads and live credentials make either attachment usable.
      const originalBase = required(original.branchHead("main"), "Original main");
      const siblingBase = await sibling.advanceMain({
        path: "sibling-only.txt",
        content: "This revision is not the task's base.\n",
        message: "Give the sibling main its own head",
      });
      expect(siblingBase).not.toBe(originalBase);
      const repository = required(
        (await client.projectRemotes.get.query(owner)).remotes.find(
          (row) => row.repoUrl === original.repoUrl,
        ),
        "Original attachment",
      );
      const alternative = await client.e2e.attachProjectRemote.mutate({
        projectId,
        name: "sibling",
        repoUrl: sibling.repoUrl,
        forgeRepoId: "1",
        defaultBranch: "main",
      });
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan("# Serving window\n\nImplement and publish the serving window change."),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ [PATH]: "export const servingWindow = 17;\n" }),
              commits("Set a serving window", [PATH]),
              awaitsRelease(commitGate, { timeoutMs: 120_000 }),
              submitsResult({ command_id: "pinned-result", summary }),
            ),
        ).build(),
      );

      try {
        // Sibling installation advances the project settings version checked
        // on every manual hook dispatch. Finish the original before granting access.
        await fixture.boot({
          deferNavigation: true,
          afterConnect: async () => {
            await createGitLabWebhooks({ provider: original, baseURL }).ensureRegistered(
              client,
              projectId,
            );
          },
        });
        sibling.setMemberAccessLevel("1", 40);
        await client.accountGitPat.create.mutate({
          accountId: owner.accountId,
          gitProvider: "gitlab",
          repoUrls: [sibling.repoUrl],
          access: { mode: "selected_projects", projectIds: [projectId] },
          token: await sealForAccount(
            client,
            owner.accountId,
            "loopback-fixture-token",
            sibling.repoUrl,
          ),
        });
        // The PAT change owns sibling registration. Observe its install commit
        // without taking hookStatus's project locks during provider dispatch.
        await expect
          .poll(
            async () => {
              const { projects } = await client.e2e.inspectAppSecrets.query(owner);
              return projects.some(
                (row) =>
                  row.id === projectId && row.remoteId === alternative.id && !!row.webhookSecret,
              );
            },
            { timeout: 60_000, message: "Sibling hook installation" },
          )
          .toBe(true);
        const status = await client.projectRemotes.hookStatus.query({
          ...owner,
          remoteId: alternative.id,
        });
        expect(status.isSet).toBe(true);
        createGitLabWebhooks({ provider: sibling, baseURL }).captureRegistration(
          projectId,
          alternative.id,
        );
        const checkRegistrations = () => {
          for (const provider of [original, sibling]) {
            const count = provider.requests.filter(
              ({ method, path }) => method === "POST" && path.endsWith("/hooks"),
            ).length;
            expect(count).toBe(1);
          }
        };
        checkRegistrations();
        const setup = () => client.task.repositorySetup.query(state.owner);
        const initial = await setup();
        await client.task.update.mutate({
          ...state.owner,
          remoteId: repository.id,
          baseBranch: "main",
          expectedCardChangeSeq: initial.cardChangeSeq,
        });
        await client.projectRemotes.setDefault.mutate({
          ...owner,
          remoteId: alternative.id,
          version: (await client.projectRemotes.get.query(owner)).version,
        });
        await fixture.restartRuntime();
        expect((await client.projectRemotes.get.query(owner)).defaultRemoteId).toBe(alternative.id);
        expect(await setup()).toMatchObject({ remoteId: repository.id, baseBranch: "main" });

        const wire = required(fixture.runtimeWsProxy, "Runtime wire audit");
        wire.beginAudit();
        const startWithSigning = async (requiredSigning: boolean | null) => {
          original.setRequiredCommitSigning(requiredSigning);
          const before = wire.audit.length;
          const reads = original.requests.length;
          const siblingReads = sibling.requests.length;
          if (requiredSigning !== false) {
            // Exercise the refusal before opening Task Setup, so editor
            // advisory reads cannot mask the exact Start frame count.
            const action = await renderedTaskActionCredentials(
              client,
              projectId,
              fixture.task.id,
              "start_task",
            );
            await expect(
              client.task.startTask.mutate({
                ...state.owner,
                ...action,
                expectedCardChangeSeq: (await setup()).cardChangeSeq,
                runtimeId: fixture.runtimeId,
                adapterType: "opencode",
                model: "fake/scripted",
              }),
            ).rejects.toThrow('Branch "main" requires signed commits');
            expect(await state.phase()).toBe("setup");
          } else {
            await fixture.navigate();
            await fixture.go();
            await expect
              .poll(() =>
                wire.audit
                  .slice(before)
                  .some(
                    ({ direction, message }) =>
                      direction === "command" && message.command?.type === "SpawnAgent",
                  ),
              )
              .toBe(true);
          }
          const commands = wire.audit
            .slice(before)
            .filter(({ direction }) => direction === "command");
          const providerCommands = commands
            .filter(({ message }) => message.command?.type === "ProviderOp")
            .map(({ message }) => {
              const { command } = message;
              if (
                !command ||
                !("op" in command) ||
                !("repoUrl" in command) ||
                !("provider" in command)
              )
                throw new Error("Missing provider command");
              return {
                commandId: message.commandId,
                provider: command.provider,
                repoUrl: command.repoUrl,
                op: command.op,
              };
            });
          // A real Go click opens Task Setup, whose current-pair advisory uses
          // these two legacy operations. Every other provider frame is tested.
          const startCommands = providerCommands.filter(
            ({ repoUrl, op }) =>
              !(
                requiredSigning === false &&
                repoUrl === original.repoUrl &&
                op &&
                typeof op === "object" &&
                "type" in op &&
                "branch" in op &&
                op.branch === "main" &&
                (op.type === "branch_rules" || op.type === "checkBranch")
              ),
          );
          expect(
            startCommands.map(({ provider, repoUrl, op }) => ({ provider, repoUrl, op })),
          ).toEqual([
            {
              provider: "gitlab",
              repoUrl: original.repoUrl,
              op: { type: "checkStartBranch", branch: "main", expectedRepositoryId: "1" },
            },
          ]);
          const { commandId } = required(startCommands[0], "Combined Start frame");
          const acks = wire.audit
            .slice(before)
            .filter(
              ({ direction, message }) =>
                direction === "runtime" &&
                message.kind === "commandAck" &&
                message.commandId === commandId,
            )
            .map(({ message }) => ({ accepted: message.accepted, result: message.result }));
          expect(acks).toEqual([
            {
              accepted: true,
              result: {
                ok: true,
                value: {
                  signing: { ok: true, value: { requiresSignedCommits: requiredSigning } },
                  existence: { ok: true, value: { exists: true } },
                },
              },
            },
          ]);
          expect(
            commands.filter(({ message }) => message.command?.type === "SpawnAgent"),
          ).toHaveLength(requiredSigning === false ? 1 : 0);
          const branchReads = (requests: typeof original.requests) =>
            requests.filter(
              ({ method, path }) =>
                method === "GET" && /\/(push_rule|repository\/branches\/main)$/.test(path),
            );
          expect(branchReads(original.requests.slice(reads))).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                path: expect.stringMatching(/\/push_rule$/),
                status: requiredSigning === null ? 403 : 200,
              }),
              expect.objectContaining({
                path: expect.stringMatching(/\/repository\/branches\/main$/),
                status: 200,
              }),
            ]),
          );
          expect(branchReads(sibling.requests.slice(siblingReads))).toEqual([]);
        };
        await startWithSigning(true);
        // An inconclusive reply still refuses: the first check's veto settled.
        await startWithSigning(null);
        await startWithSigning(false);
        await fixture.waitForGate(commitGate);
        const observed = await observeAgentCommit(fixture);
        original.setPipeline({
          sha: observed.sha,
          id: 501,
          status: "running",
          jobs: [{ id: 5011, name: CHECK, status: "running" }],
        });
        await fixture.release(commitGate);
        const publication = async () =>
          (await state.results()).currentResult?.attempts[0]?.publication;
        await expect.poll(publication, { timeout: 120_000 }).toMatchObject({
          state: "designated",
          designation: { submittedHeadSha: observed.sha, pullRequestNumber: 1 },
        });
        expect(original.branchHead(branch)).toBe(observed.sha);
        expect(original.branchContainsCommit(branch, originalBase)).toBe(true);
        expect(sibling.branchHead(branch)).toBeNull();
        expect(creates(original)).toHaveLength(1);
        expect(creates(sibling)).toEqual([]);

        const ci = page
          .getByTestId("pr-row")
          .filter({ has: page.locator(`a[href="${original.repoUrl}/-/merge_requests/1"]`) })
          .getByTestId("pr-ci-dot");
        await expect(ci.getByRole("img", { name: "CI in progress", exact: true })).toBeVisible({
          timeout: 90_000,
        });
        expect(await reviewNotices()).toEqual([]);
        // Withhold the provider webhook. The registered workers must poll the
        // exact publication and deliver the ready notification themselves.
        original.setPipeline({
          sha: observed.sha,
          id: 501,
          status: "success",
          jobs: [{ id: 5011, name: CHECK, status: "success" }],
        });
        await expect(ci.getByRole("img", { name: "All checks passing", exact: true })).toBeVisible({
          // A pending head's next safety read is due in two minutes; the
          // scheduler and browser refresh need time to consume that read.
          timeout: 160_000,
        });
        await expect.poll(reviewNotices, { timeout: 120_000 }).toHaveLength(1);
        const notice = required((await reviewNotices())[0], "Persisted task review notice");
        await openResultReview(page);
        const result = page.getByRole("dialog", { name: "Result", exact: true });
        await expect(result).toContainText(summary);
        await expect(result).toContainText("Ready for review");
        expect((await state.results()).currentResult?.attempts).toHaveLength(1);
        expect(creates(original)).toHaveLength(1);
        expect(creates(sibling)).toEqual([]);
        checkRegistrations();
        // Opening the Result acknowledges the notice. Across the scheduler
        // delivery and browser acknowledgment, no second notice is published.
        await expect.poll(reviewNotices).toEqual([]);
        const delivered = observer.signals.flatMap((signal) =>
          signal?.type === "notificationsChanged"
            ? signal.cards.filter(
                ({ taskId, category }) => taskId === fixture.task.id && category === "taskReview",
              )
            : [],
        );
        expect(new Set([notice.id, ...delivered.map(({ id }) => id)])).toEqual(
          new Set([notice.id]),
        );
        expect(await publication()).toMatchObject({
          state: "designated",
          designation: { submittedHeadSha: observed.sha, pullRequestNumber: 1 },
        });
      } finally {
        observer.dispose();
      }
    },
  );
});
