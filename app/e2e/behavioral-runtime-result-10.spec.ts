// Covers RES-10.
import { expect, test, type Page } from "@playwright/test";
import {
  awaitsRelease,
  commits,
  editsFiles,
  responds,
  script,
  submitsPlan,
  submitsResult,
} from "./helpers/agent-script";
import { settleTaskEffects } from "./helpers/behavioral-dormancy";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { releaseObservedCommit, required } from "./helpers/behavioral-result-cases";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { behavioralState } from "./helpers/behavioral-state";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";

const PATH = "src/tray/parked-ci.ts";
const CHECK = "tray-tests";
const CI_FAILURE = /CI check "[^"]+" failed\./;
const HANDOFF =
  /^(Preparing CI failure for the coordinator|Sending CI failure to the coordinator)$/;

interface DotFrame {
  task: string | null;
  pr: string | null;
  prLabel: string | null;
}

declare global {
  interface Window {
    __res10Dots?: DotFrame[];
  }
}

/**
 * Records every distinct class of the sidebar task dot and the PR CI dot, so
 * a single repaint between two polls cannot slip by unobserved.
 */
async function recordDots(page: Page, taskId: string): Promise<void> {
  await page.evaluate((id) => {
    const frames: DotFrame[] = [];
    const read = (): DotFrame => {
      const task = document.querySelector(
        `[data-testid="sidebar-tasks-pane"] [data-testid="sidebar-task-link-${id}"] .dot`,
      );
      const pr = document.querySelector('[data-testid="pr-ci-dot"] [role="img"]');
      return {
        task: task?.getAttribute("class") ?? null,
        pr: pr?.getAttribute("class") ?? null,
        prLabel: pr?.getAttribute("aria-label") ?? null,
      };
    };
    const record = () => {
      const frame = read();
      const last = frames.at(-1);
      if (last?.task === frame.task && last.pr === frame.pr && last.prLabel === frame.prLabel)
        return;
      frames.push(frame);
    };
    record();
    new MutationObserver(record).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class", "aria-label"],
    });
    window.__res10Dots = frames;
  }, taskId);
}

const recordedDots = (page: Page) => page.evaluate(() => window.__res10Dots ?? []);

const pulsesActive = (classes: string | null) =>
  classes !== null && /\bactive\b/.test(classes) && /\bpulse-soft\b/.test(classes);

test("RES-10 CI fails on a parked review", async ({ page }, info) => {
  test.setTimeout(600_000);
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      runtimeWsProxy: true,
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
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const hooks = createGitLabWebhooks({
        provider,
        baseURL: required(info.project.use.baseURL, "baseURL"),
      });
      const initialCommit = fixture.gate("res-10-initial-commit");
      const repairing = fixture.gate("res-10-repairing");
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              submitsPlan("# Plan\n\nPark the tray window for review and repair any CI failure."),
            )
            .on(
              PLAN_APPROVED,
              editsFiles({ [PATH]: "export const parkedWindow = 1;\n" }),
              commits("feat: park the tray window", [PATH]),
              awaitsRelease(initialCommit, { timeoutMs: 120_000 }),
              submitsResult({ command_id: "res-10-initial", summary: "Tray window ready." }),
            )
            .on(
              CI_FAILURE,
              awaitsRelease(repairing, { busy: true, timeoutMs: 120_000 }),
              responds("The failed check is in hand."),
            ),
        ).build(),
      );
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
              name: "RES-10 failed CI follow-up",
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
                name: "RES-10-conversation",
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
        await settleTaskEffects(fixture, ["result_publish"]);

        await test.step("RES-10-Parked", async () => {
          provider.setPipeline({
            sha: initial.sha,
            id: 109,
            jobs: [{ id: 1091, name: CHECK, status: "success" }],
          });
          await hooks.deliver(hooks.pipelineHook());
          const { client, projectId } = fixture.seeded;
          await expect
            .poll(
              async () => {
                await client.e2e.runForgeRouting.mutate({ projectId });
                return (await state.artifacts()).artifacts.find(
                  (row) => row.type === "pr" && row.refData.headSha === initial.sha,
                )?.refData;
              },
              { timeout: 90_000 },
            )
            .toMatchObject({
              gitlabCiProof: {
                status: "passed",
                mr: 1,
                requestId: String(provider.mergeRequest(1).id),
              },
              ciRun: { pipelineId: 109, jobs: { [CHECK]: { id: 1091, status: "success" } } },
            });
          await expect
            .poll(
              async () => {
                await fixture.seeded.client.e2e.runDormancySweep.mutate({
                  ...state.owner,
                  ttlMs: 1,
                });
                return (await state.task())?.taskState;
              },
              { timeout: 60_000, intervals: [250, 500, 1_000] },
            )
            .toMatchObject({ phase: "assess", assessMode: "dormant" });
          await fixture.seeded.client.e2e.dispatchTaskEffects.mutate({
            ...state.owner,
            kinds: ["runtime_stop", "db_repair"],
          });
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find((agent) => agent.wireName === "coordinator")
                  ?.pid,
              { timeout: 40_000 },
            )
            .toBeNull();
          const dot = page
            .getByTestId("sidebar-tasks-pane")
            .getByTestId(`sidebar-task-link-${fixture.task.id}`)
            .locator(".dot");
          // A parked review with green checks waits on the user: solid amber.
          await expect(dot).toHaveClass(/attention/);
          await expect(dot).not.toHaveClass(/pulse-soft/);
        });

        await test.step("RES-10-Handoff-Pulses", async () => {
          await recordDots(page, fixture.task.id);
          provider.setPipeline({
            sha: initial.sha,
            id: 110,
            jobs: [{ id: 1101, name: CHECK, status: "failed" }],
          });
          // Pinned CI reads logs before committing its verdict. Keep the
          // coordinator parked at the actual wake command during handoff.
          const wake = required(fixture.runtimeWsProxy, "Runtime wire").holdNextCommand(
            "SpawnAgent",
          );
          try {
            const trace = provider.holdNextJobTrace();
            await hooks.deliver(hooks.pipelineHook());
            await trace.entered;
            trace.release();
            const prDot = page.getByTestId("pr-row").getByTestId("pr-ci-dot").getByRole("img");
            await expect(prDot).toHaveAccessibleName(HANDOFF, { timeout: 20_000 });
            await expect(prDot).toHaveClass(/pulse-soft/);
            await page.getByTestId("task-section-heading").hover();
            const tooltip = page.locator('[data-slot="tooltip-content"]');
            await expect(tooltip).toContainText(/Activity:\s*CI/);
            await page.getByTestId("pr-row").hover();
            await expect(tooltip.getByTestId("pr-ci-handoff")).toHaveText(HANDOFF);
            await page.mouse.move(0, 0);
          } finally {
            wake.release();
          }
        });

        await test.step("RES-10-Coordinator-Takes-Failure", async () => {
          const notice = await observer.waitForPrompt("coordinator", CI_FAILURE);
          expect(notice.promptText).toContain(`CI check "${CHECK}" failed.`);
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find((agent) => agent.wireName === "coordinator")
                  ?.state,
              { timeout: 40_000 },
            )
            .toBe("working");
          await state.waitForPhase("execute");
          expect((await state.results()).currentResult?.attempts[0]?.state).toBe(
            "changes_requested",
          );
          // The server commits the end of the handoff before its frame reaches the page.
          await expect(
            page.getByTestId("pr-row").getByTestId("pr-ci-dot").getByRole("img"),
          ).not.toHaveAccessibleName(HANDOFF, { timeout: 20_000 });
          const frames = await recordedDots(page);
          const handingOff = (frame: DotFrame) =>
            frame.prLabel !== null && HANDOFF.test(frame.prLabel);
          const start = frames.findIndex(handingOff);
          expect(start, JSON.stringify(frames)).toBeGreaterThan(0);
          // From the red head until the coordinator's input exists, both dots pulse
          // the active tone. The first frame without the handoff is the woken
          // coordinator's solid green, never amber or no dot.
          const end = frames.findIndex((frame, index) => index > start && !handingOff(frame));
          expect(end, JSON.stringify(frames)).toBeGreaterThan(start);
          // Before the handoff the head still shows its green checks, never a bare red one.
          expect(frames.slice(0, start).map((frame) => frame.prLabel)).not.toContain(
            "CI / merge issues",
          );
          for (const frame of frames.slice(start, end)) {
            expect(pulsesActive(frame.task), JSON.stringify(frame)).toBe(true);
            expect(pulsesActive(frame.pr), JSON.stringify(frame)).toBe(true);
          }
          for (const frame of frames.slice(end)) {
            expect(frame.task, JSON.stringify(frame)).toMatch(/\bactive\b/);
            expect(frame.task, JSON.stringify(frame)).not.toMatch(/\battention\b/);
          }
        });
        await fixture.release(repairing);
        await observer.waitForTurn("coordinator", CI_FAILURE);
      } finally {
        observer.dispose();
      }
    },
  );
});
