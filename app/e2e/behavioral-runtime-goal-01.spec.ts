import { execFile } from "node:child_process";
import { readFile, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { expect, test } from "@playwright/test";
import {
  accepts,
  awaitsRelease,
  bagRef,
  callsTool,
  decidesFindings,
  fillsTaskDetails,
  finishesValidation,
  readAgentSession,
  requestsValidation,
  responds,
  script,
  submitsPlan,
  readAgentTurns,
  reportsFindings,
  writesScratchFile,
} from "./helpers/agent-script";
import { configureGoal, GOAL_IDLE_NUDGE, goalScenario } from "./helpers/behavioral-goal";
import { observeBehavioralNotifications } from "./helpers/behavioral-observer";
import { idleReplies, PLAN_APPROVED } from "./helpers/behavioral-programs";
import { approvePlan } from "./helpers/behavioral-review";
import { required } from "./helpers/behavioral-result-cases";
import { assertScriptedTurns } from "./helpers/behavioral-result-evidence";
import { withBehavioralRuntime, type BehavioralTask } from "./helpers/behavioral-runtime";
import { behavioralState, worktreeHead } from "./helpers/behavioral-state";
import { discardRefusedChatMessage, expectRefusedChatMessage } from "./helpers/command-outbox";

// Covers GOAL-01.

const exec = promisify(execFile);
const PLAN = "# Goal plan\n\nReview a core dependency and preserve migration order.\n";
const ASSIGNMENT = "Implement the core dependency and explain the migration order.";
const PLAN_REF = "unc://[^\\s]+/plan/\\d+-\\d+";
const CHILD_NOTICE =
  /A goal child unc:\/\/\S+\/task\/\d+ submitted Plan revision .*requires your approval/;
const SETTLED = /Validation round settled for Plan revision/;

test("GOAL-01 The goal starts and reviews its first child Plan", async ({ page }, info) => {
  test.setTimeout(420_000);
  let base = "";
  await withBehavioralRuntime(
    page,
    info,
    {
      fakeGitLab: true,
      expectedBackgroundDiagnostics: [
        /^console: Failed to load resource: the server responded with a status of 409 \(Conflict\)$/,
        /^tRPC 409: .*\/api\/trpc\/task\.sendCoordinatorInput/,
        /^tRPC error CONFLICT: A goal runs reviews per child task: .*\/api\/trpc\/task\.sendCoordinatorInput/,
      ],
      scenario: (unique, provider) => {
        base = `goal/missing-${unique}`;
        expect(required(provider, "GitLab").branchHead(base)).toBeNull();
        return goalScenario(unique, provider);
      },
    },
    async (fixture) => {
      const provider = required(fixture.provider, "GitLab");
      const main = provider.branchHead("main");
      expect(main).toMatch(/^[a-f0-9]{40}$/);
      const state = behavioralState(fixture);
      const observer = observeBehavioralNotifications(page, fixture);
      const create = fixture.gate("goal-01-create-children");
      const created = fixture.gate("goal-01-created");
      const childStarted = fixture.gate("goal-01-child-started");
      const validate = fixture.gate("goal-01-validate-plan");
      const accept = fixture.gate("goal-01-accept-plan");
      const goalieBag = async () =>
        (
          await readAgentSession<{ childA: { id: string } }>(
            fixture.fakeAgentDir,
            fixture.branch("coordinator"),
          )
        ).bag;
      await fixture.program(
        "coordinator",
        idleReplies(
          script()
            .turn(
              fillsTaskDetails({ title: "Review the core dependency", content: ASSIGNMENT }),
              submitsPlan(PLAN),
              responds("Goal Plan is ready."),
            )
            .on(PLAN_APPROVED, responds("Goal execution approved."))
            .on(
              /added validator @reviewer/,
              awaitsRelease(create, { timeoutMs: 120_000 }),
              callsTool(
                "create_child",
                {
                  user_managed: false,
                  title: "Core dependency",
                  assignment: ASSIGNMENT,
                  workflow: "Standard",
                  require_plan_approval: true,
                },
                { saveAs: "childA" },
              ),
              awaitsRelease(created, { timeoutMs: 120_000 }),
              responds("Core dependency started."),
            )
            .on(
              CHILD_NOTICE,
              awaitsRelease(validate, { timeoutMs: 120_000 }),
              requestsValidation({
                refPattern: PLAN_REF,
                assignment: "Check the core child's Plan.",
              }),
              responds("Child Plan review requested."),
            )
            .on(
              SETTLED,
              awaitsRelease(accept, { timeoutMs: 120_000 }),
              accepts({ refPattern: PLAN_REF }),
              responds("Child Plan accepted."),
            )
            .onEach(GOAL_IDLE_NUDGE, responds("Waiting for the core dependency.")),
        ).build(),
      );
      await fixture.program(
        "reviewer",
        idleReplies(
          script().turn(
            finishesValidation("The child Plan is sound."),
            responds("Plan review complete."),
          ),
        ).build(),
      );
      let childA: BehavioralTask | undefined;
      try {
        await fixture.boot();
        await test.step("GOAL-01-Missing-Base-Provisioned", async () => {
          await page.getByTestId("task-setup-base-branch").click();
          const field = page.getByRole("textbox", { name: "Base branch", exact: true });
          await field.fill(base);
          await field.press("Enter");
          await page.getByTestId("task-setup-base-branch-create").click();
          await expect(page.getByTestId("task-setup-base-branch-error")).toHaveText(
            "If missing, it will be created from main when the goal starts.",
          );
          await fixture.go();
          await expect.poll(() => provider.branchHead(base), { timeout: 40_000 }).toBe(main);
          await expect
            .poll(
              async () =>
                (await state.agents()).agents.find((row) => row.wireName === "coordinator")?.pid,
              { timeout: 40_000 },
            )
            .toBeGreaterThan(0);
          const goalie = required(
            (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
            "Goalie",
          );
          expect(goalie.branchName).toBe(fixture.branch("coordinator"));
          expect((await stat(goalie.worktreePath)).isDirectory()).toBe(true);
          expect(await worktreeHead(goalie.worktreePath)).toBe(main);
          expect(
            (
              await exec("git", ["-C", goalie.worktreePath, "branch", "--show-current"])
            ).stdout.trim(),
          ).toBe(fixture.branch("coordinator"));
          expect(
            provider.requests.find(
              (request) =>
                request.method === "GET" &&
                decodeURIComponent(request.path).endsWith(`/repository/branches/${base}`),
            ),
          ).toMatchObject({ status: 404 });
          expect(
            provider.requests.filter(
              (row) => row.method === "POST" && row.path.endsWith("/repository/branches"),
            ),
          ).toEqual([expect.objectContaining({ body: { branch: base, ref: main }, status: 201 })]);
        });
        await test.step("GOAL-01-Goal-Plan", async () => {
          expect((await state.waitForPlan()).content).toBe(PLAN);
          expect((await state.task())?.task).toMatchObject({
            kind: "goal",
            title: "Review the core dependency",
          });
          expect(
            (await fixture.seeded.client.task.taskMetaSlice.query(state.owner)).task.content,
          ).toBe(ASSIGNMENT);
          expect((await state.task())?.taskState.planGate).toBe("awaiting_user");
          await approvePlan(page);
          await state.waitForPhase("execute");
          await observer.waitForTurn("coordinator", PLAN_APPROVED);
        });
        await test.step("GOAL-01-Join-List", async () => {
          await page.getByTestId("sidebar-agents-add").click();
          const items = page.locator('[data-testid^="sidebar-agents-add-"]');
          await expect(items.first()).toBeVisible();
          const ids = await items.evaluateAll((nodes) =>
            nodes.map((node) =>
              node.getAttribute("data-testid")?.replace("sidebar-agents-add-", ""),
            ),
          );
          const names = Object.fromEntries(
            Object.entries(fixture.seeded.roleIds).map(([name, id]) => [id, name]),
          );
          expect(ids.map((id) => (id ? names[id] : undefined))).toEqual(["Docs", "Reviewer"]);
          await page
            .getByTestId(`sidebar-agents-add-${fixture.seeded.roleIds.Reviewer ?? ""}`)
            .click();
          await observer.waitForPrompt("coordinator", /added validator @reviewer/);
          await fixture.waitForGate(create);
        });
        await test.step("GOAL-01-Validator-Mention-Refused", async () => {
          const before = await observer.prompts("coordinator", /[\s\S]/);
          const composer = page.locator(
            '[contenteditable="true"][data-placeholder="Message to coordinator..."]',
          );
          await expect(composer).toBeVisible();
          await composer.click();
          await page.keyboard.type("@reviewer");
          await page.getByTestId("chat-composer").getByTestId("mention-agent-reviewer").click();
          await page.keyboard.type("look closely at child ordering");
          await page.getByTestId("task-chat-send").click();
          const refused = await expectRefusedChatMessage(
            page,
            "look closely at child ordering",
            "A goal runs reviews per child task",
          );
          await expect(composer).not.toContainText("look closely at child ordering");
          expect(await observer.prompts("coordinator", /[\s\S]/)).toHaveLength(before.length);
          expect((await state.validations()).validations).toHaveLength(0);
          await discardRefusedChatMessage(page, refused);
        });
        await test.step("GOAL-01-Child-Topology", async () => {
          await configureGoal(fixture, { holdChildStarts: true, childEffort: "off" });
          await fixture.release(create);
          await fixture.waitForGate(created);
          const children = await fixture.seeded.client.task.list.query({
            projectId: fixture.seeded.projectId,
            relatedTaskId: fixture.task.id,
          });
          childA = required(
            children.find((row) => row.title === "Core dependency"),
            "Child A",
          );
          expect(childA.number).toBe(fixture.task.number + 1);
          const aState = behavioralState({ ...fixture, task: childA });
          expect((await aState.task())?.task).toMatchObject({
            goalTaskId: fixture.task.id,
            relatedTaskId: fixture.task.id,
          });
          expect((await aState.agents()).agents.every((agent) => agent.pid === null)).toBe(true);
          await fixture.program(
            "coordinator",
            idleReplies(
              script()
                .turn(
                  callsTool(
                    "read",
                    { ref: (await goalieBag()).childA.id },
                    { saveAs: "assignment" },
                  ),
                  awaitsRelease(childStarted, { timeoutMs: 120_000 }),
                  submitsPlan(
                    "# Child Plan\n\nImplement the core dependency and preserve migration order.\n",
                  ),
                  responds("Child Plan submitted."),
                )
                .on(PLAN_APPROVED, responds("Executing the approved core dependency Plan.")),
            ).build(),
            childA,
          );
          await fixture.release(created);
        });
        const child = required(childA, "Child A");
        const childState = behavioralState({ ...fixture, task: child });
        const childObserver = observeBehavioralNotifications(page, fixture, child);
        try {
          await test.step("GOAL-01-Child-Plan-Reaches-Goalie", async () => {
            const goalie = required(
              (await state.agents()).agents.find((row) => row.wireName === "coordinator"),
              "Goalie",
            );
            const parent = await worktreeHead(goalie.worktreePath);
            await configureGoal(fixture, { holdChildStarts: false, childEffort: "off" });
            await fixture.waitForGate(childStarted);
            const childAgent = required(
              (await childState.agents()).agents.find((row) => row.wireName === "coordinator"),
              "Child coordinator",
            );
            expect(await worktreeHead(childAgent.worktreePath)).toBe(parent);
            const childRef = (await goalieBag()).childA.id;
            expect(
              (await childObserver.waitForPrompt("coordinator", /to get your assignment/))
                .promptText,
            ).toContain(`read ${childRef}`);
            const assignment = (
              await readAgentSession<{ assignment: string }>(
                fixture.fakeAgentDir,
                fixture.branch("coordinator", child),
              )
            ).bag.assignment;
            const contentPath = required(
              /^content_path: (.+)$/m.exec(assignment)?.[1],
              "Child assignment path",
            );
            expect(await readFile(contentPath, "utf8")).toBe(ASSIGNMENT);
            await fixture.release(childStarted);
            await fixture.waitForGate(validate);
            const notice = await observer.waitForPrompt("coordinator", CHILD_NOTICE);
            expect((await childState.waitForPlan()).content).toContain("preserve migration order");
            await childObserver.waitForTurn("coordinator", /to get your assignment/);
            const cursor = await readAgentSession<Record<string, string>>(
              fixture.fakeAgentDir,
              fixture.branch("coordinator", child),
            );
            expect(String(cursor.bag.plan)).toMatch(new RegExp(PLAN_REF));
            expect(notice.promptText).toContain(String(cursor.bag.plan));
            expect(
              (await childState.validations()).validations.filter((row) => row.automatic),
            ).toHaveLength(0);
            expect((await childState.validations()).validations).toHaveLength(0);
          });
          await test.step("GOAL-01-Goalie-Validates-Plan", async () => {
            await fixture.release(validate);
            await observer.waitForPrompt("reviewer", /plan/i);
            await observer.waitForPrompt("coordinator", SETTLED);
            await fixture.waitForGate(accept);
            const validation = await childState.waitForValidation({
              kind: "plan",
              status: "completed",
            });
            expect(validation.automatic).toBe(false);
            expect(validation.findings).toHaveLength(0);
          });
          await test.step("GOAL-01-Goalie-Accepts-Plan", async () => {
            await fixture.release(accept);
            await childState.waitForPhase("execute");
            await childObserver.waitForTurn("coordinator", PLAN_APPROVED);
            expect(await childObserver.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
            await observer.waitForTurn("coordinator", SETTLED);
            await assertScriptedTurns(fixture, ["coordinator", "reviewer"]);
            await assertScriptedTurns(fixture, ["coordinator"], child);
            expect((await goalieBag()).childA).toBeDefined();
          });
        } finally {
          childObserver.dispose();
        }
      } finally {
        await fixture.seeded.client.e2e.setRuntimeMaxAgents.mutate({
          projectId: fixture.seeded.projectId,
          runtimeId: fixture.runtimeId,
          maxAgents: null,
        });
        observer.dispose();
      }
    },
  );
});

test.describe("GOAL-11", () => {
  // Covers GOAL-11.

  const SETTLED = /Validation round settled for Plan revision/;
  const ASSIGNMENT = "Review the goal's own pending Plan, not a child.";

  test("GOAL-11: The goalie manually requests review of its own Plan", async ({ page }, info) => {
    test.setTimeout(420_000);
    await withBehavioralRuntime(
      page,
      info,
      {
        fakeGitLab: true,
        scenario: (unique, provider) => {
          const scenario = goalScenario(unique, provider, {
            goalValidators: ["Reviewer"],
            extraValidatorRoles: ["Reviewer"],
          });
          required(scenario.tasks[0], "Goal").validationEffort = "full";
          return scenario;
        },
      },
      async (fixture) => {
        const { client, projectId, roleIds, workflowIds } = fixture.seeded;
        await client.workflow.update.mutate({
          projectId,
          id: required(workflowIds.Goal, "Goal workflow"),
          roleIds: [required(roleIds.Dev, "Dev"), required(roleIds.Reviewer, "Reviewer")],
          defaultValidatorRoleId: required(roleIds.Reviewer, "Reviewer"),
        });
        const state = behavioralState(fixture);
        const observer = observeBehavioralNotifications(page, fixture);
        const request = fixture.gate("goal-11-request");
        const requested = fixture.gate("goal-11-requested");
        const review = fixture.gate("goal-11-review");
        const revise = fixture.gate("goal-11-revise");
        const triaged = fixture.gate("goal-11-triaged");
        const revised = fixture.gate("goal-11-revised");
        const approved = fixture.gate("goal-11-approved");
        const refused = fixture.gate("goal-11-refused");
        await fixture.program(
          "coordinator",
          script()
            .turn(
              fillsTaskDetails({
                title: "Review the goal Plan",
                content: "Review the own goal Plan manually.",
              }),
              writesScratchFile(
                "first.md",
                "# Goal Plan\nReview this goal before starting children.",
                "firstPath",
              ),
              callsTool(
                "submit_plan",
                { current_plan: null, path: bagRef("firstPath") },
                { saveAs: "first" },
              ),
              awaitsRelease(request, { busy: true, timeoutMs: 120_000 }),
              callsTool(
                "request_validation",
                {
                  ref: bagRef("first.id"),
                  assignment: ASSIGNMENT,
                },
                { saveAs: "requested" },
              ),
              awaitsRelease(requested, { busy: true, timeoutMs: 120_000 }),
              responds("Own Plan review requested."),
            )
            .on(
              SETTLED,
              awaitsRelease(revise, { busy: true, timeoutMs: 120_000 }),
              writesScratchFile(
                "second.md",
                "# Goal Plan\nClarify the reviewed goal before starting children.",
                "secondPath",
              ),
              callsTool(
                "submit_plan",
                { current_plan: bagRef("first.id"), path: bagRef("secondPath") },
                { expectError: "submit_plan_undecided_findings", saveAs: "undecided" },
              ),
              decidesFindings("all", "fixed", "The revision states the child entry criteria."),
              awaitsRelease(triaged, { busy: true, timeoutMs: 120_000 }),
              callsTool(
                "submit_plan",
                { current_plan: bagRef("first.id"), path: bagRef("secondPath") },
                { saveAs: "second" },
              ),
              callsTool(
                "request_validation",
                {
                  ref: bagRef("first.id"),
                  assignment: ASSIGNMENT,
                },
                { expectError: "ref does not name", saveAs: "stale" },
              ),
              awaitsRelease(revised, { busy: true, timeoutMs: 120_000 }),
              responds("Revised Plan still needs user approval."),
            )
            .on(
              PLAN_APPROVED,
              awaitsRelease(approved, { busy: true, timeoutMs: 120_000 }),
              callsTool(
                "request_validation",
                {
                  ref: bagRef("second.id"),
                  assignment: ASSIGNMENT,
                },
                { expectError: "current and pending", saveAs: "approvedRefusal" },
              ),
              awaitsRelease(refused, { busy: true, timeoutMs: 120_000 }),
              responds("Approved Plan is not a pending review target."),
            )
            .build(),
        );
        await fixture.program(
          "reviewer",
          script()
            .turn(
              awaitsRelease(review, { busy: true, timeoutMs: 120_000 }),
              reportsFindings([
                {
                  severity: "MINOR",
                  title: "State the child entry criteria",
                  detail: "The goal Plan does not say when the first child may start.",
                },
              ]),
              finishesValidation("One wording finding."),
              responds("Plan finding reported."),
            )
            .build(),
        );
        const bag = async () =>
          (
            await readAgentSession<{
              first: { id: string };
              second: { id: string };
              undecided: { error: string };
            }>(fixture.fakeAgentDir, fixture.branch("coordinator"))
          ).bag;
        let firstRevision = 0;
        let reviewerCount = 0;
        let findingRef = "";
        let revisedPlan: Awaited<ReturnType<typeof state.waitForPlan>> | undefined;
        try {
          await test.step("GOAL-11-Submit-Stays-Pending", async () => {
            await fixture.boot();
            await fixture.go();
            await fixture.waitForGate(request);
            firstRevision = (await state.waitForPlan()).revision;
            expect(await state.phase()).toBe("plan");
            expect((await state.validations()).validations).toHaveLength(0);
            expect(
              (
                await client.task.list.query({
                  projectId,
                  relatedTaskId: fixture.task.id,
                })
              ).filter((task) => task.id !== fixture.task.id),
            ).toHaveLength(0);
          });
          await test.step("GOAL-11-Own-Plan-Request", async () => {
            const ref = (await bag()).first.id;
            expect(ref).toMatch(/\/plan\/\d+-\d+$/);
            await fixture.release(request);
            await fixture.waitForGate(requested);
            await fixture.waitForGate(review);
            const pass = await state.waitForValidation({ kind: "plan", status: "running" });
            reviewerCount = (await state.agents()).agents.filter(
              (agent) => agent.roleId === roleIds.Reviewer,
            ).length;
            expect(pass.planId).toBe((await state.plans()).plans[0]?.id);
            const prompts = await observer.prompts("reviewer", new RegExp(ref));
            expect(prompts.length).toBeGreaterThan(0);
            expect(prompts.map((prompt) => prompt.promptText).join("\n")).toContain(ASSIGNMENT);
            expect(await state.phase()).toBe("plan");
          });
          await test.step("GOAL-11-Review-Settles", async () => {
            await fixture.release(requested);
            await fixture.release(review);
            await fixture.waitForGate(revise);
            const pass = await state.waitForValidation({
              kind: "plan",
              status: "completed",
              roundStatus: "settled",
            });
            const finding = required(pass.findings[0], "own Plan finding");
            findingRef = finding.ref;
            expect(pass.findings).toHaveLength(1);
            expect(finding).toMatchObject({ severity: "MINOR", status: "open" });
            const settled = (await observer.prompts("coordinator", SETTLED))
              .map((prompt) => prompt.promptText)
              .join("\n");
            expect(settled).toContain(findingRef);
            expect(settled).toContain("Findings on your own goal Plan are yours to triage");
            expect(settled).toContain("request_validation on its new ref");
            expect(settled).not.toContain("Choose:");
            await expect
              .poll(
                async () =>
                  (await state.agents()).agents.find((agent) => agent.wireName === "reviewer")
                    ?.state,
              )
              .toBe("unknown");
            await state.waitForPlan();
          });
          await test.step("GOAL-11-Own-Finding-Triage", async () => {
            await fixture.release(revise);
            await fixture.waitForGate(triaged);
            expect((await bag()).undecided.error).toContain(
              `submit_plan_undecided_findings:${findingRef}`,
            );
            const pass = await state.waitForValidation({ kind: "plan", status: "completed" });
            expect(pass.findings.find((finding) => finding.ref === findingRef)).toMatchObject({
              status: "open",
              decision: "fixed",
              decisionStatus: "resolved",
            });
            expect((await state.waitForPlan()).revision).toBe(firstRevision);
            expect(await state.phase()).toBe("plan");
          });
          await test.step("GOAL-11-Resubmit-Is-Manual", async () => {
            await fixture.release(triaged);
            await fixture.waitForGate(revised);
            revisedPlan = await state.waitForPlan();
            expect(revisedPlan.revision).toBe(firstRevision + 1);
            await client.e2e.dispatchTaskEffects.mutate({
              ...state.owner,
              kinds: ["automatic_validation_kick"],
              limit: 128,
            });
            expect((await state.validations()).validations).toHaveLength(1);
            expect(
              (await state.agents()).agents.filter((agent) => agent.roleId === roleIds.Reviewer),
            ).toHaveLength(reviewerCount);
            await fixture.release(revised);
          });
          await test.step("GOAL-11-User-Approves", async () => {
            await approvePlan(page, {
              ...state.owner,
              planId: required(revisedPlan, "Revised goal Plan").id,
            });
            await state.waitForPhase("execute");
            await fixture.waitForGate(approved);
            expect(await observer.prompts("coordinator", PLAN_APPROVED)).toHaveLength(1);
          });
          await test.step("GOAL-11-Approved-Plan-Refused", async () => {
            await fixture.release(approved);
            await fixture.waitForGate(refused);
            expect((await state.validations()).validations).toHaveLength(1);
            expect(await state.phase()).toBe("execute");
            await fixture.release(refused);
            await expect
              .poll(async () =>
                (await readAgentTurns(fixture.fakeAgentDir, fixture.branch("coordinator"))).some(
                  (turn) => turn.input.includes(PLAN_APPROVED),
                ),
              )
              .toBe(true);
            await assertScriptedTurns(fixture, ["coordinator", "reviewer"]);
          });
        } finally {
          await fixture.seeded.client.e2e.setRuntimeMaxAgents.mutate({
            projectId: fixture.seeded.projectId,
            runtimeId: fixture.runtimeId,
            maxAgents: null,
          });
          observer.dispose();
          await page.goto("about:blank");
        }
      },
    );
  });
});
