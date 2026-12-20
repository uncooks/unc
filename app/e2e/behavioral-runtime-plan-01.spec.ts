// Covers PLAN-01.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
  addsWorker,
  asksUser,
  awaitsRelease,
  bagRef,
  callsTool,
  editsFiles,
  fillsTaskDetails,
  finishesAssignment,
  readAgentAudit,
  readAgentPrompts,
  readAgentSessionHistory,
  readAgentSession,
  readAgentTurns,
  responds,
  runsCommands,
  script,
  submitsPlan,
  writesScratchFile,
} from "./helpers/agent-script";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { addPlanRegionComment } from "./helpers/plan-region-comment";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { loginViaApi } from "./helpers/login";
import { createTrpcClient } from "./helpers/trpc-client";
import { approvePlan, behavioralReview, openPlanReview } from "./helpers/behavioral-review";
import { behavioralScenario, withBehavioralRuntime } from "./helpers/behavioral-runtime";
import { agentMenuAction } from "./helpers/behavioral-errors";
import { behavioralState } from "./helpers/behavioral-state";

const exec = promisify(execFile);
const BODY = "# Tray plan\n\nInspect the tray thermostat and widen its hysteresis window.\n";
const PRE_PLAN_NUDGE = /^File changes detected before plan approval\./;
const COMMENT = /^The user commented on your plan unc:\/\/[^/\s]+\/plan\/\d+-\d+\. /;
const REJECTED = /^Plan rejected\. Comments on the plan/;
const REPLAN = /^The current plan was rejected\. A new plan is needed\./;
const TITLE = "Widen the tray hysteresis window";
const CONTENT = "Inspect the tray thermostat, widen its hysteresis and test the boundary.";

test("PLAN-01 Planning with the user in the loop", async ({ page, browser }, testInfo) => {
  test.setTimeout(360_000);
  await withBehavioralRuntime(
    page,
    testInfo,
    {
      fakeGitLab: true,
      bindAgentPrograms: true,
      scenario: (unique, provider) => {
        const spec = behavioralScenario(unique, provider);
        spec.roles.push({
          name: "Dev",
          description: "Implements tray changes",
          systemPrompt: "Follow the scripted assignment.",
          adapter: "opencode",
          model: "fake/scripted",
        });
        spec.workflow.roleNames.push("Dev");
        const task = spec.tasks[0];
        if (!task) throw new Error("Scenario task missing");
        task.quick = true;
        spec.tasks.push({
          slug: "approval-slot-holder",
          title: "Approval slot holder",
          content: "Hold the runtime agent slot.",
          deliverable: "answer",
          requirePlanApproval: false,
          validationEffort: "off",
        });
        return spec;
      },
    },
    async (fixture) => {
      const state = behavioralState(fixture);
      const review = behavioralReview(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const details = fixture.gate("plan-01-details-filled");
      const gated = fixture.gate("plan-01-worker-refused");
      const dirty = fixture.gate("plan-01-preapproval-edits");
      const polls = fixture.gate("plan-01-start-polls");
      const question = fixture.gate("plan-01-ask-question");
      const resubmit = fixture.gate("plan-01-resubmit-rejected");
      const executionGate = fixture.gate("plan-01-execution");
      const replan = fixture.gate("plan-01-resubmit-replan");
      const firstApproval = script()
        .turn(
          writesScratchFile("unfilled-plan.md", BODY),
          callsTool(
            "submit_plan",
            { current_plan: null, path: bagRef("scratchPath") },
            { expectError: "cannot submit a plan: this task has no title, no content" },
          ),
          fillsTaskDetails({ title: TITLE, content: CONTENT }),
          awaitsRelease(details, { timeoutMs: 120_000 }),
          callsTool(
            "add_worker",
            { agent_id: "dev", n: 1, assignments: ["Inspect the tray modules."] },
            { expectError: "plan must be approved by the user before this action is allowed" },
          ),
          awaitsRelease(gated, { timeoutMs: 120_000 }),
          editsFiles({
            "src/tray/thermostat.ts":
              "// Preapproval experiment owned by this script.\nexport const draftWindow = 3;\n",
          }),
          awaitsRelease(dirty, { timeoutMs: 120_000 }),
          responds("I edited the thermostat before approval."),
        )
        .on(
          PRE_PLAN_NUDGE,
          runsCommands("git show HEAD:src/tray/thermostat.ts > src/tray/thermostat.ts"),
          submitsPlan(BODY),
          awaitsRelease(polls, { timeoutMs: 120_000 }),
          ...Array.from({ length: 5 }, () => callsTool("list_todos", {})),
          callsTool("list_todos", {}, { expectError: "Stop polling, end your turn." }),
          responds("Waiting for the user's Plan review."),
        )
        .on(
          COMMENT,
          responds("I will keep the test boundary explicit."),
          awaitsRelease(question, { timeoutMs: 120_000 }),
          asksUser({
            content: "Should the tray boundary remain at sixty-two degrees?",
            choices: ["Keep the boundary", "Change it"],
          }),
          responds("Waiting for the boundary decision."),
        )
        .on(REJECTED, awaitsRelease(resubmit, { timeoutMs: 120_000 }), submitsPlan(BODY))
        .on(
          PLAN_APPROVED,
          responds("Plan execution released."),
          awaitsRelease(executionGate, { timeoutMs: 120_000 }),
          addsWorker({
            agentId: "dev",
            assignments: ["Inspect the tray modules and report their coverage."],
          }),
          asksUser({
            content: "Should the execution boundary include the ladle?",
            choices: ["Include it", "Keep it separate"],
          }),
          responds("Developer assigned after execution release."),
        )
        .on(REPLAN, awaitsRelease(replan, { timeoutMs: 120_000 }), submitsPlan(BODY))
        .on(PLAN_APPROVED, responds("Replanned work is approved. Ready to execute."))
        .on("continue", responds("Paused plan execution resumed."))
        .onEach(/\[assignment #\d+ finished\]/, responds("Developer coverage report received."));
      const slotHolder = fixture.seeded.tasks[1];
      if (!slotHolder) throw new Error("Approval slot holder missing");
      const holderGate = fixture.gate("plan-01-slot-held");
      await fixture.program(
        "coordinator",
        script()
          .turn(awaitsRelease(holderGate, { busy: true, timeoutMs: 120_000 }))
          .build(),
        slotHolder,
      );
      await fixture.program("coordinator", idleReplies(firstApproval).build());
      await fixture.program(
        "dev_2",
        idleReplies(
          script()
            .turn(
              runsCommands("cat src/tray/thermostat.ts src/tray/ladle.ts"),
              finishesAssignment({
                outcome: "The tray modules define the hysteresis and refill boundaries.",
              }),
              responds("Tray modules inspected."),
            )
            .on("continue", responds("Developer resumed.")),
        ).build(),
      );
      const coordinatorTurns = () =>
        readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"));
      const cursor = () =>
        readAgentSession<Record<string, string>>(
          fixture.fakeAgentDir,
          fixture.branch("coordinator"),
        );
      let firstPlanId = "";
      let firstRef = "";
      let workerId = 0;
      const origin = testInfo.project.use.baseURL;
      if (!origin) throw new Error("Test origin missing");
      const bobContext = await browser.newContext({ baseURL: origin });
      let bobId = "";
      let bobClient: ReturnType<typeof createTrpcClient>;
      const taskLink = page.getByRole("link").filter({ hasText: TITLE });
      const accountId = fixture.seeded.user.accountId;
      try {
        const unique = crypto.randomUUID().slice(0, 8);
        const bob = await seedAuthUserAndOrg(bobContext.request, {
          email: `bob-${unique}@example.com`,
          password: "password12345",
          handle: `bob-${unique}`,
          organizationHandle: `bob-${unique}`,
        });
        await fixture.seeded.client.invitation.create.mutate({
          accountId,
          identifier: bob.email,
          role: "member",
        });
        const bobPage = await bobContext.newPage();
        await loginViaApi(bobPage, bob);
        bobClient = createTrpcClient(
          origin,
          (await bobContext.cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
        );
        await bobClient.invitation.accept.mutate({ token: await readInvitationToken(bob.email) });
        const self = await bobClient.user.getSelf.query();
        if (!self) throw new Error("Bob missing");
        bobId = self.id;
        await fixture.boot();
        await fixture.go();
        await test.step("PLAN-01-Fill-Details-Required", async () => {
          await fixture.waitForGate(details);
          const snapshot = await state.task();
          expect(snapshot?.task.title).toBe(TITLE);
          expect(
            (await fixture.seeded.client.task.taskMetaSlice.query(state.owner)).task.content,
          ).toBe(CONTENT);
          expect(snapshot?.task.kind).toBe("regular");
          expect((await cursor()).bag.scratchPath).toEqual(
            expect.stringContaining("/scratch/unfilled-plan.md"),
          );
        });
        await test.step("PLAN-01-Gated-Tools", async () => {
          await fixture.release(details);
          await fixture.waitForGate(gated);
          expect(
            (await state.agents()).agents.some(
              (agent) => agent.roleId === fixture.seeded.roleIds.Dev && agent.pid !== null,
            ),
          ).toBe(false);
        });
        await test.step("PLAN-01-Pre-Plan-Changes", async () => {
          await fixture.release(gated);
          await fixture.waitForGate(dirty);
          await fixture.release(dirty);
          const nudge = await observer.waitForPrompt("coordinator", PRE_PLAN_NUDGE);
          expect(nudge.promptText).toContain("revert only edits you made before approval");
          await fixture.waitForGate(polls);
          const coordinator = (await state.agents()).agents.find(
            (agent) => agent.roleId === fixture.seeded.roleIds.Coordinator,
          );
          if (!coordinator?.worktreePath) throw new Error("Coordinator worktree missing");
          expect(
            (
              await exec("git", [
                "-C",
                coordinator.worktreePath,
                "diff",
                "--",
                "src/tray/thermostat.ts",
              ])
            ).stdout,
          ).toBe("");
        });
        await test.step("PLAN-01-First-Submit", async () => {
          await fixture.waitForGate(polls);
          const plan = await state.waitForPlan();
          firstPlanId = plan.id;
          expect(plan.content).toBe(BODY);
          firstRef = String((await cursor()).bag.plan);
          expect(firstRef).toMatch(/\/plan\/\d+-1$/);
          expect((await state.task())?.taskState.planGate).toBe("awaiting_user");
          await expect
            .poll(
              () =>
                observer.signals.some(
                  (signal) =>
                    signal?.type === "notificationsChanged" &&
                    signal.cards.some(
                      (card) =>
                        card.taskId === fixture.task.id && card.title === "Plan ready for approval",
                    ),
                ),
              { timeout: 20_000 },
            )
            .toBe(true);
        });
        await test.step("PLAN-01-Poll-Loop", async () => {
          await fixture.release(polls);
          await expect
            .poll(
              async () =>
                (await coordinatorTurns())
                  .flatMap((turn) => turn.toolCalls)
                  .filter((call) => call.name === "list_todos").length,
              { timeout: 40_000 },
            )
            .toBe(6);
          const initial = (await coordinatorTurns()).find((turn) => turn.index === 0);
          if (!initial) throw new Error("Initial turn missing");
          expect(initial.toolCalls[0]).toMatchObject({
            name: "submit_plan",
            expectedError: "cannot submit a plan: this task has no title, no content",
          });
          expect(initial.toolCalls.find((call) => call.name === "add_worker")).toMatchObject({
            expectedError: "plan must be approved by the user before this action is allowed",
          });
          const calls = (await coordinatorTurns()).find((turn) =>
            turn.input.startsWith("File changes detected before plan approval."),
          )?.toolCalls;
          if (!calls) throw new Error("Nudge turn missing");
          expect(calls.find((call) => call.name === "submit_plan")).toMatchObject({
            arguments: { path: expect.stringContaining("/scratch/") },
          });
          expect(
            calls
              .slice(-6, -1)
              .every((call) => call.name === "list_todos" && call.error === undefined),
          ).toBe(true);
          expect(calls.at(-1)).toMatchObject({
            name: "list_todos",
            error: expect.stringContaining("Stop polling, end your turn."),
            expectedError: "Stop polling, end your turn.",
          });
        });
        await test.step("PLAN-01-Comment-Mentions-Member", async () => {
          await openPlanReview(page);
          await addPlanRegionComment(
            page,
            "Inspect the tray thermostat",
            "Keep the test boundary explicit.",
            bobId,
          );
          await page.getByRole("button", { name: "Send", exact: true }).click();
          const notice = await observer.waitForPrompt("coordinator", COMMENT);
          expect(notice.promptText).toContain("The plan is NOT rejected");
          expect(notice.promptText).toContain(`user://${encodeURIComponent(bobId)}`);
          await expect
            .poll(async () =>
              (await observer.cards(bobClient)).filter(
                (card) => card.taskId === fixture.task.id && card.category === "mentioned",
              ),
            )
            .toEqual([expect.objectContaining({ severity: "amber" })]);
          expect((await observer.cards()).filter((card) => card.category === "mentioned")).toEqual(
            [],
          );
          await fixture.waitForGate(question);
          await expect(
            page.getByText("I will keep the test boundary explicit.", { exact: true }),
          ).toBeVisible();
          expect((await state.plans()).pendingPlan?.id).toBe(firstPlanId);
          expect((await state.task())?.taskState.planGate).toBe("awaiting_user");
        });
        await test.step("PLAN-01-Mention-Not-Participation", async () => {
          await bobPage.goto(page.url());
          await expect(bobPage.getByRole("textbox", { name: "Task title" })).toBeVisible();
          await page.getByTestId(`sidebar-scope-trigger-${accountId}`).click();
          await page.getByTestId(`sidebar-scope-option-${accountId}-${bobId}`).click();
          await expect(taskLink).toHaveCount(0);
        });
        await test.step("PLAN-01-Reject-Supersedes-Question", async () => {
          await fixture.release(question);
          await expect
            .poll(
              async () =>
                (await fixture.seeded.client.task.todoSlice.query(state.owner)).pendingUserQuestion
                  ?.content,
              { timeout: 40_000 },
            )
            .toContain("tray boundary");
          await behavioralReview({
            seeded: { ...fixture.seeded, client: bobClient },
            task: fixture.task,
          }).rejectPlan("Preserve the boundary.", [
            {
              quote: "widen its hysteresis window",
              body: "Preserve the boundary and explain its test.",
            },
          ]);
          const notice = await observer.waitForPrompt("coordinator", REJECTED);
          expect(notice.promptText).toContain(
            "`widen its hysteresis window`: Preserve the boundary and explain its test.\nAdditional feedback: Preserve the boundary.",
          );
          await fixture.waitForGate(resubmit);
          const todos = await fixture.seeded.client.task.todoSlice.query(state.owner);
          expect(todos.pendingUserQuestion).toBeNull();
          expect(todos.todos.filter((todo) => todo.kind === "question")).toEqual([
            expect.objectContaining({
              completed: true,
              resolution: "[superseded by plan rejection]",
            }),
          ]);
          expect((await state.task())?.taskState.planGate).toBe("authoring");
        });
        await test.step("PLAN-01-Participant-Scope", async () => {
          await expect(taskLink).toBeVisible({ timeout: 20000 });
          expect((await state.task())?.task.createdBy).toBe(
            (await fixture.seeded.client.user.getSelf.query())?.id,
          );
        });
        await test.step("PLAN-01-Resubmit", async () => {
          await fixture.release(resubmit);
          await expect
            .poll(async () => (await state.plans()).pendingPlan?.revision, { timeout: 40_000 })
            .toBe(2);
          await observer.waitForTurn("coordinator", REJECTED);
          const turn = (await coordinatorTurns()).find((row) =>
            row.input.startsWith("Plan rejected. Comments on the plan"),
          );
          expect(
            turn?.toolCalls.find((call) => call.name === "submit_plan")?.arguments,
          ).toMatchObject({ current_plan: firstRef });
          expect(
            (await state.plans()).plans.find((plan) => plan.id === firstPlanId)?.approvalStatus,
          ).toBe("rejected");
        });
        await test.step("PLAN-01-Approve", async () => {
          const { client, projectId } = fixture.seeded;
          const coordinator = (await state.agents()).agents.find(
            (agent) => agent.wireName === "coordinator",
          );
          if (!coordinator?.runtimeId) throw new Error("Coordinator runtime missing");
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: coordinator.runtimeId,
            maxAgents: 1,
          });
          await agentMenuAction(page, coordinator.id, "Stop agent");
          await page
            .getByRole("alertdialog")
            .getByRole("button", { name: "Stop agent", exact: true })
            .click();
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find((row) => row.id === coordinator.id)?.pid,
              { timeout: 40_000 },
            )
            .toBeNull();
          await fixture.navigate(slotHolder);
          await fixture.go();
          await fixture.waitForGate(holderGate);
          const holderState = behavioralState({ seeded: fixture.seeded, task: slotHolder });
          const holderAgent = (await holderState.agents()).agents.find(
            (row) => row.wireName === "coordinator",
          );
          if (!holderAgent?.pid) throw new Error("Slot holder process missing");
          await fixture.navigate();
          await approvePlan(page);
          await state.waitForPhase("execute");
          await expect
            .poll(
              async () =>
                (await state.agentSlice()).agents.find((row) => row.id === coordinator.id)
                  ?.slotWait,
              { timeout: 40_000 },
            )
            .toMatchObject({ runtimeId: coordinator.runtimeId });
          const chip = page
            .getByTestId(`sidebar-agent-row-${String(coordinator.id)}`)
            .locator(".agent-chip .dot");
          await expect(chip).toHaveClass(/inactive/);
          await expect(chip).toHaveClass(/pulse-soft/);
          expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(0);
          await fixture.navigate(slotHolder);
          await agentMenuAction(page, holderAgent.id, "Stop agent");
          await page
            .getByRole("alertdialog")
            .getByRole("button", { name: "Stop agent", exact: true })
            .click();
          await fixture.release(holderGate);
          await fixture.navigate();
          const approval = await observer.waitForPrompt("coordinator", PLAN_APPROVED);
          await fixture.waitForGate(executionGate);
          expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
          expect(approval.sequence).toBeGreaterThan(0);
          await client.e2e.setRuntimeMaxAgents.mutate({
            projectId,
            runtimeId: coordinator.runtimeId,
            maxAgents: null,
          });
          await fixture.release(executionGate);
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find(
                  (agent) => agent.roleId === fixture.seeded.roleIds.Dev && agent.pid !== null,
                )?.id,
              { timeout: 40_000 },
            )
            .toBeGreaterThan(0);
          const worker = (await state.agents()).agents.find(
            (agent) => agent.roleId === fixture.seeded.roleIds.Dev && agent.pid !== null,
          );
          if (!worker) throw new Error("Dev agent missing");
          workerId = worker.id;
          await observer.waitForTurn("dev_2", /Inspect the tray modules/);
        });
        await test.step("PLAN-01-Replan", async () => {
          const currentRef = String((await cursor()).bag.plan);
          await expect.poll(async () => (await state.task())?.task.openUserQuestion).toBe(true);
          await review.requestReplanning(
            "Keep the developer's coverage report and clarify the ladle boundary.",
          );
          const notice = await observer.waitForPrompt("coordinator", REPLAN);
          expect(notice.promptText).toContain("clarify the ladle boundary");
          expect(notice.promptText).toContain("1 open user questions cancelled");
          expect((await state.task())?.task.openUserQuestion).toBe(false);
          expect(await observer.prompts("coordinator", REPLAN)).toHaveLength(1);
          await fixture.waitForGate(replan);
          expect((await state.agents()).agents.find((agent) => agent.id === workerId)?.roleId).toBe(
            fixture.seeded.roleIds.Dev,
          );
          await fixture.release(replan);
          await expect
            .poll(async () => (await state.plans()).pendingPlan?.revision, { timeout: 40_000 })
            .toBe(3);
          await observer.waitForTurn("coordinator", REPLAN);
          const turn = (await coordinatorTurns()).find((row) =>
            row.input.startsWith("The current plan was rejected. A new plan is needed."),
          );
          expect(
            turn?.toolCalls.find((call) => call.name === "submit_plan")?.arguments,
          ).toMatchObject({ current_plan: currentRef });
        });
        await test.step("PLAN-01-Approve-While-Paused", async () => {
          await openPlanReview(page);
          await expect(
            page.getByRole("heading", { name: "Plan pending approval", exact: true }),
          ).toBeVisible();
          const desktop = page.viewportSize();
          await page.setViewportSize({ width: 390, height: 844 });
          const pauseControl = page.getByRole("button", { name: "Pause", exact: true });
          // Pause lives only in the task panel footer; at 390px that is the drawer.
          await page.getByRole("button", { name: "Open task panel", exact: true }).click();
          await expect(pauseControl).toBeInViewport();
          await page.keyboard.press("Escape");
          await expect(pauseControl).toHaveCount(0);
          if (desktop) await page.setViewportSize(desktop);
          // Widening keeps the panel closed; its collapsed rail reopens it from the keyboard.
          await page.getByRole("button", { name: "Open task panel", exact: true }).focus();
          await page.keyboard.press("Enter");
          await expect(pauseControl).toBeVisible();
          await expect(
            page.getByRole("heading", { name: "Plan pending approval", exact: true }),
          ).toBeVisible();
          await pauseControl.hover();
          await expect(page.locator('[data-slot="tooltip-content"]')).toHaveText(
            "Pausing stops all running agents on this task",
          );
          const before = (await state.agents()).agents.find(
            (row) => row.wireName === "coordinator",
          );
          if (!before?.pid || !before.sessionId) throw new Error("Coordinator session missing");
          const historyBefore = await readAgentSessionHistory(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          );
          const beforePauseAudit = await readAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          );
          await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
          await page.getByRole("button", { name: "Pause", exact: true }).click();
          await expect(page.getByRole("button", { name: "Resume", exact: true })).toBeVisible();
          await expect
            .poll(
              async () => (await state.agents()).agents.find((row) => row.id === before.id)?.pid,
            )
            .toBeNull();
          await expect
            .poll(async () =>
              (await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).some(
                (row) =>
                  row.path === "/process/exit" &&
                  row.sequence > (beforePauseAudit.at(-1)?.sequence ?? 0),
              ),
            )
            .toBe(true);
          const stoppedAudit = await readAgentAudit(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          );
          const stoppedPrompts = await readAgentPrompts(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          );
          // Pausing from the footer leaves the approval view open with its controls.
          await expect(
            page.getByRole("heading", { name: "Plan pending approval", exact: true }),
          ).toBeVisible();
          await expect(page.getByTestId("plan-approve-full-primary")).toBeEnabled();
          await approvePlan(page);
          await state.waitForPhase("execute");
          expect((await state.task())?.taskState.pausedAt).not.toBeNull();
          // A runtime-owned retry pass completes while approval input remains gated by Pause.
          const retry = { ...state.owner, agentId: before.id };
          const fence = await fixture.seeded.client.e2e.requestAgentRetryPass.mutate(retry);
          await expect
            .poll(() =>
              fixture.seeded.client.e2e.agentRetryPassReceipt.query({ ...retry, passFence: fence }),
            )
            .not.toBeNull();
          expect(await readAgentAudit(fixture.fakeAgentDir, fixture.branch("coordinator"))).toEqual(
            stoppedAudit,
          );
          expect(
            await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator")),
          ).toEqual(stoppedPrompts);
          expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
          await fixture.navigate();
          await page.getByRole("button", { name: "Resume", exact: true }).click();
          await expect(page.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
          await expect
            .poll(
              async () =>
                (await readAgentSessionHistory(fixture.fakeAgentDir, fixture.branch("coordinator")))
                  .resumedIds.length,
            )
            .toBe(historyBefore.resumedIds.length + 1);
          const after = (await state.agents()).agents.find((row) => row.id === before.id);
          expect(after?.sessionId).toBe(before.sessionId);
          expect(after?.worktreePath).toBe(before.worktreePath);
          await expect
            .poll(
              async () =>
                (
                  await readAgentPrompts(fixture.fakeAgentDir, fixture.branch("coordinator"))
                ).filter((row) => row.promptText === "continue").length,
            )
            .toBe(1);
          await state.waitForPhase("execute");
          await expect
            .poll(async () => (await observer.prompts("coordinator", PLAN_APPROVED)).length, {
              timeout: 40_000,
            })
            .toBe(2);
          await expect
            .poll(
              async () =>
                (await coordinatorTurns()).some(
                  (turn) => turn.input === PLAN_APPROVED && turn.steps.length === 1,
                ),
              { timeout: 40_000 },
            )
            .toBe(true);
          for (const handle of ["coordinator", "dev_2"]) {
            const turns = await readAgentTurns(fixture.fakeAgentDir, fixture.branch(handle));
            expect(turns.every((turn) => turn.matcher !== "fallback" && turn.error === null)).toBe(
              true,
            );
            expect(
              turns
                .flatMap((turn) => turn.toolCalls)
                .every((call) => call.error === undefined || call.expectedError !== undefined),
            ).toBe(true);
          }
        });
        await testInfo.attach("plan-01 runtime command and process proof", {
          body: JSON.stringify(
            {
              agents: await state.agents(),
              processes: await Promise.all(
                ["coordinator", "dev_2"].map(async (handle) => ({
                  handle,
                  audit: await readAgentAudit(fixture.fakeAgentDir, fixture.branch(handle)),
                  session: await readAgentSessionHistory(
                    fixture.fakeAgentDir,
                    fixture.branch(handle),
                  ),
                })),
              ),
            },
            null,
            2,
          ),
          contentType: "application/json",
        });
      } finally {
        observer.dispose();
        await bobContext.close();
      }
    },
  );
});
