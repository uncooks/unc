import { test, expect, type Page } from "@playwright/test";
import zlib from "node:zlib";
import superjson from "superjson";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { suppressToastPointerEvents } from "./helpers/toasts";
import { gotoResolved } from "./helpers/nav";
import { openProjectSettings } from "./helpers/sidebar";
import { captureBackgroundErrors } from "./helpers/background-errors";
import { todoIdFromText, createE2eMcpClient } from "./helpers/mcp";
import { openDiagramDialog, selectDiagramLabel } from "./helpers/plan-region-comment";
import { touch } from "./helpers/touch";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

/** The transcript header's task description is collapsed by default, so the
 *  project-qualified refs embedded in the task `content` are not mounted until this
 *  chevron is clicked. */
async function revealTaskDescription(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Expand description" }).click();
}

/** Navigate to the host task and mount its content links. Assumes a logged-in
 *  context — the session cookie survives navigations within one context. */
async function gotoHostTask(page: Page, hostTaskId: string): Promise<void> {
  await gotoResolved(page, `${projectBaseURL()}/api/go/task/${hostTaskId}`);
  await suppressToastPointerEvents(page);
  await page.waitForLoadState("networkidle");
  await revealTaskDescription(page);
}

async function openHostTask(
  page: Page,
  credentials: { email: string; password: string },
  hostTaskId: string,
): Promise<void> {
  await loginViaApi(page, credentials);
  await gotoHostTask(page, hostTaskId);
}

/** Observe native Escape leakage to other document-level dismissal handlers. */
async function observeEscapes(page: Page) {
  return page.evaluateHandle(() => {
    const controller = new AbortController();
    const state = {
      count: 0,
      stop() {
        controller.abort();
      },
    };
    document.addEventListener(
      "keydown",
      (event) => {
        if (event.key === "Escape") state.count++;
      },
      { signal: controller.signal },
    );
    return state;
  });
}

/**
 * A project-qualified task ref is the documented way to reference a task from
 * rendered content, and it is what collab agents write into documents and
 * messages. The ref carries a project slug and a **per-project wire number**,
 * not a task ULID, so it only works if both are resolved before `task.get` runs.
 *
 * The drawer body and its header's full-page link must resolve the same
 * project-scoped reference.
 *
 * The neighbour project exists to catch the dangerous wrong fix. `tasks.number`
 * is unique per project only, so an unscoped resolution does not fail loudly —
 * it silently opens a different, real task. The ref names its project, but
 * `resolveUncProjectId` still has to pick the right row out of the slug map.
 */
test.describe("unc:// task refs resolve to the real task", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let orgSlug = "";
  let projectASlug = "";
  let projectAId = "";
  let hostTaskId = "";
  let targetTaskId = "";
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;
  /** Every new project opens with #1–#3 as its onboarding Manager tasks. */
  const onboardingTasks = 3;
  const targetNumber = onboardingTasks + 2;
  const surfacesNumber = onboardingTasks + 3;
  const missingNumber = 9999;
  /** One past the `integer` column — unstorable, so it can never name a task. */
  const overflowNumber = 2147483648;

  /**
   * The invariant: a recognized custom scheme renders as a live, styled link,
   * so clicking it must always produce visible feedback. These are the shapes
   * that are NOT well-formed references — each must report itself rather than
   * swallow the click. Enumerated deliberately: the previous two rounds each
   * widened the accepted range instead, which only moved the cutoff and left
   * the next shape silent.
   *
   * A function of the slug, because a ref names its project: the malformed
   * shapes are the ones that fail `parseUncRef` AFTER a real project segment,
   * which is where a reader's typo actually lands.
   */
  function malformedLinks(slug: string): { label: string; href: string }[] {
    return [
      // NOTE: the bare schemes go FIRST — each is a substring of every other
      // href on its scheme, and the assertion below matches toasts by href.
      { label: "bare unc scheme", href: "unc://" },
      { label: "zero", href: `unc://${slug}/task/0` },
      { label: "negative", href: `unc://${slug}/task/-5` },
      { label: "leading zero", href: `unc://${slug}/task/01` },
      { label: "non-numeric", href: `unc://${slug}/task/abc` },
      { label: "absurd digits", href: `unc://${slug}/task/99999999999999999999999` },
      // A task number is bounded at the parser now, exactly like a seq. This is
      // the shape that used to reach the not-found drawer named; it is
      // malformed today, and malformed still owes the reader a toast.
      { label: "unstorable", href: `unc://${slug}/task/${String(overflowNumber)}` },
      // Containment and version are grammar, not decoration: a todo child of 0
      // is as malformed as a task 0, and `result` has no child axis at all.
      { label: "todo zero", href: `unc://${slug}/task/1/0` },
      { label: "result child", href: `unc://${slug}/result/7/3` },
      { label: "unknown type", href: `unc://${slug}/nosuchtype/1` },
      { label: "unslug project", href: "unc://Not_A_Slug/task/1" },
      { label: "artifact zero", href: `unc://${slug}/artifact/0` },
      { label: "artifact unstorable", href: `unc://${slug}/artifact/${String(overflowNumber)}` },
      { label: "document zero", href: `unc://${slug}/document/0` },
      { label: "document unstorable", href: `unc://${slug}/document/${String(overflowNumber)}` },
      { label: "document revision zero", href: `unc://${slug}/document/1-0` },
      // EVERY scheme, not just the one under repair. A round of this fix
      // shipped still swallowing three of these, because only the scheme being
      // worked on was clicked through.
      { label: "bare memory scheme", href: "memory://" },
      { label: "memory zero", href: "memory://0" },
      { label: "memory unstorable", href: "memory://2147483648" },
      { label: "memory absurd", href: "memory://999999999999999999999" },
      { label: "upload malformed", href: "upload://not-a-uuid" },
    ];
  }
  const targetTitle = "Target task in project A";
  const documentTitle = "Seeded spec for document links";
  const neighbourTitle = "Neighbour task in project B";
  const surfacesTitle = "Ref surfaces in project A";
  const artifactTitle = "Seeded artifact for ref scope";
  const markdownArtifactTitle = "Legacy Markdown artifact";
  const resultSummary = "The repository Result a result ref opens.";
  const scrollPadding = Array.from(
    { length: 24 },
    (_, i) =>
      `Review context paragraph ${String(i + 1)}. Enough prose to exercise reader scrolling.`,
  ).join("\n\n");
  let screenshotArtifactId = "";
  /** The refs the surfaces task links, filled in by setup and read by the
   *  tests below. Each is asserted against the row it names before the fixture
   *  content is written, so a shifted sequence fails setup rather than a test. */
  let surfacesTaskId = "";
  let planRef = "";
  let missingPlanRef = "";
  let validationRef = "";
  let closedFindingRef = "";
  let resultRef = "";
  let attemptRef = "";
  let supportingItemRef = "";
  let bareTaskRef = "";
  const openFindingTitle = "The reviewer still wants this fixed";
  const closedFindingTitle = "The owner rejected this one";

  /**
   * One test aborts a request on purpose and asserts what the drawer does about
   * it, so its console noise IS the subject rather than a regression. Every
   * other test still owes silence, which is what `expectNone` pins.
   */
  let deliberateRequestFailures = false;

  test.beforeEach(({ page }) => {
    deliberateRequestFailures = false;
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    if (!deliberateRequestFailures) await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    orgSlug = `tasklink-e2e-org-${unique}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-tasklink-${unique}@example.com`,
      password: "password12345",
      handle: `pwtasklink-${unique}`,
      organizationHandle: orgSlug,
    });
  });

  test("setup: two projects, both owning the same task number", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));

    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const projectA = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `task-link-a-${unique}`,
      // No default kinds: the test creates its own `convention` kind.
      defaultKinds: false,
    });
    const projectB = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `task-link-b-${unique}`,
    });
    if (!projectA || !projectB) throw new Error("Failed to create projects");
    projectASlug = projectA.slug;
    projectAId = projectA.id;

    const coordinatorRole = await client.role.create.mutate({
      projectId: projectA.id,
      name: "Link-Coordinator",
      description: "Creates canonical task-link questions",
      systemPrompt: "Create questions for task-link fixtures",
      agent: { type: "claude", model: "claude" },
    });
    if (!coordinatorRole) throw new Error("Failed to create task-link coordinator role");
    const workflow = await client.workflow.create.mutate({
      projectId: projectA.id,
      name: "Link-Workflow",
      coordinatorRoleId: coordinatorRole.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create task-link workflow");

    // Inline document refs are attachment ingress now, so the valid ref must
    // exist when task.create resolves it.
    const seededDocument = await client.document.create.mutate({
      projectId: projectA.id,
      placement: "library",
      title: documentTitle,
      kind: "general",
      body:
        "## Scope\n\nThe seeded spec body.\n\n" +
        `Missing: [the missing doc](unc://${projectASlug}/document/${String(missingNumber)}).`,
      rationale: "Seed the document-link browser fixture.",
    });
    expect(seededDocument.seq).toBe(1);
    // Project B gets its first two tasks FIRST. Its second is the trap: a resolution
    // that is not project-scoped would open this task instead.
    const fixtureTask1 = await client.task.create.mutate({
      projectId: projectB.id,
      slug: `b-one-${unique.slice(0, 8)}`,
      title: "Filler task in project B",
      content: "Filler.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectB.id,
      taskId: fixtureTask1.id,
      preset: "executing",
    });
    const neighbour = await client.task.create.mutate({
      projectId: projectB.id,
      slug: `b-two-${unique.slice(0, 8)}`,
      title: neighbourTitle,
      content: "This task must never be opened by a project-A link.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectB.id,
      taskId: neighbour.id,
      preset: "executing",
    });
    expect(neighbour.number).toBe(targetNumber);

    // Project A's first task is the host whose rendered content carries the links.
    const host = await client.task.create.mutate({
      projectId: projectA.id,
      slug: `a-host-${unique.slice(0, 8)}`,
      title: "Host task with task links",
      content:
        "People: [Jane Doe](user://jane%40example.com) and [Jane *formatted*](user://jane%40example.com). " +
        `Resolvable: [the target](unc://${projectASlug}/task/${String(targetNumber)}). ` +
        `Unresolvable: [the missing one](unc://${projectASlug}/task/${String(missingNumber)}). ` +
        // The same number in the neighbouring project, spelled out. Refs are
        // cross-project by design, so this one legitimately opens project B's
        // task — the trap is a project-A ref landing there, not this.
        `Neighbour: [the other project](unc://${projectB.slug}/task/${String(targetNumber)}). ` +
        // The project's first document is seq 1. Seq and the version axis both
        // point at the exact row created above.
        `Doc: [the seeded spec](unc://${projectASlug}/document/1). ` +
        `Revision: [the first revision](unc://${projectASlug}/document/1-1). ` +
        // The surfaces task carries the Result ref in its OWN body, so opening
        // it from here is what puts a Result dialog on top of a task drawer.
        `Surfaces: [the surfaces task](unc://${projectASlug}/task/${String(surfacesNumber)}). ` +
        malformedLinks(projectASlug)
          .map((l) => `Malformed: [${l.label}](${l.href}).`)
          .join(" "),
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectA.id,
      taskId: host.id,
      preset: "executing",
    });
    hostTaskId = host.id;
    expect(host.number).toBe(onboardingTasks + 1);

    // Project A's second task is what the project-A task ref must open. Its own content
    // carries a todo ref, which names its own task — so it resolves from inside
    // the drawer without borrowing the route's host task id.
    const targetContent = `Nested todo ref: [the seeded todo](unc://${projectASlug}/task/${String(targetNumber)}/1). Image: [nested screenshot](unc://${projectASlug}/artifact/1).`;
    const target = await client.task.create.mutate({
      projectId: projectA.id,
      workflowId: workflow.id,
      slug: `a-target-${unique.slice(0, 8)}`,
      title: targetTitle,
      content: targetContent,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.task.update.mutate({
      projectId: projectA.id,
      taskId: target.id,
      brief: targetContent,
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectA.id,
      taskId: target.id,
      preset: "executing",
    });
    targetTaskId = target.id;
    expect(target.number).toBe(targetNumber);

    // Seeded on the TARGET task through the real ask_user path, so the todo
    // owner and pendingUserQuestionIds change in one canonical transition.
    const coordinatorWire = `link_coordinator_${unique.slice(0, 8)}`;
    await client.e2e.injectAgent.mutate({
      projectId: projectA.id,
      taskId: targetTaskId,
      roleId: coordinatorRole.id,
      wireName: coordinatorWire,
    });
    const mcp = await createE2eMcpClient(origin, {
      projectId: projectA.id,
      task: `task_${String(target.number)}`,
      sub: coordinatorWire,
      role: "coordinator",
      executionGeneration: 0,
    });
    const question = todoIdFromText(
      await mcp.callToolText("ask_user", {
        user: seed.handle,
        questions: [{ content: "Seeded on the target task." }],
      }),
    );
    expect(question).toBe(1);
    const snapshot = await client.task.snapshot.query({
      projectId: projectA.id,
      taskId: targetTaskId,
    });
    if (!snapshot) throw new Error("Canonical task-link snapshot is missing");
    const todoSlice = await client.task.todoSlice.query({
      projectId: projectA.id,
      taskId: targetTaskId,
    });
    const questionTodo = todoSlice.todos.find((todo) => todo.seq === question);
    if (!questionTodo) throw new Error("Canonical task-link question was not persisted");
    expect(todoSlice.pendingUserQuestion?.seq).toBe(question);
    expect(todoSlice.pendingUserQuestion?.seq).toBe(questionTodo.seq);

    // The artifact the memory below names. Through the production insert, so it
    // carries the project-local `seq` a canonical artifact ref
    // addresses — the direct-row fixtures leave that null.
    const artifact = await client.e2e.injectSeqArtifact.mutate({
      projectId: projectA.id,
      taskId: targetTaskId,
      title: artifactTitle,
    });
    expect(artifact.seq).toBe(1);
    screenshotArtifactId = artifact.artifactId;
    const markdownArtifact = await client.e2e.injectSeqArtifact.mutate({
      projectId: projectA.id,
      taskId: targetTaskId,
      title: markdownArtifactTitle,
      markdown: `# Scoped notes\n\n[The owning agent](agent://${coordinatorWire}) and [the owning task](unc://${projectASlug}/task/${String(targetNumber)}).`,
    });
    expect(markdownArtifact.seq).toBe(2);

    // Project A's third task holds every non-task ref in one body. Its refs are written
    // as the deterministic first sequence of each kind in a fresh project, and
    // each one is checked against the row it names further down, so a shifted
    // sequence fails here instead of inside a test.
    planRef = `unc://${projectASlug}/plan/1`;
    missingPlanRef = `unc://${projectASlug}/plan/${String(missingNumber)}`;
    validationRef = `unc://${projectASlug}/validation/1`;
    closedFindingRef = `unc://${projectASlug}/validation/1/1`;
    resultRef = `unc://${projectASlug}/result/1`;
    attemptRef = `unc://${projectASlug}/result/1-1`;
    supportingItemRef = `unc://${projectASlug}/result/1-1/2`;
    bareTaskRef = `unc://${projectASlug}/task/${String(targetNumber)}`;
    const surfaces = await client.task.create.mutate({
      projectId: projectA.id,
      workflowId: workflow.id,
      slug: `a-surfaces-${unique.slice(0, 8)}`,
      title: surfacesTitle,
      content:
        `Plan: [the plan](${planRef}). ` +
        `Absent: [a plan that never existed](${missingPlanRef}). ` +
        `Pass: [the validation](${validationRef}). ` +
        `Closed: [the rejected finding](${closedFindingRef}). ` +
        `Result: [the result](${resultRef}). ` +
        `Attempt: [the attempt](${attemptRef}). ` +
        `Item: [the supporting item](${supportingItemRef}). ` +
        `Publication: [the publishing item](unc://${projectASlug}/result/1-1/1). ` +
        `Live: [the live finding](unc://${projectASlug}/validation/1/3). ` +
        `Image: [the screenshot](unc://${projectASlug}/artifact/1). ` +
        `Absent image: [missing screenshot](unc://${projectASlug}/artifact/9999). ` +
        `Late image: [late screenshot](unc://${projectASlug}/artifact/9998). ` +
        `Retry image: [retry screenshot](unc://${projectASlug}/artifact/9997). ` +
        `Code finding: [the code finding](unc://${projectASlug}/validation/2/1). ` +
        `Code review: [the code review](unc://${projectASlug}/validation/2). ` +
        // A labelled memory link and the bare ref on the next line both
        // render as pills; the bare one is labelled with the ref itself.
        `Labelled: [a memory](memory://1).\n\n` +
        `Bare: ${bareTaskRef}`,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    // `plan_authoring`, not `executing`: an exact current-plan snapshot is only
    // installable while the task is authoring one, and the preset is a
    // revision-1 write that cannot be applied twice.
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectA.id,
      taskId: surfaces.id,
      preset: "plan_authoring",
    });
    surfacesTaskId = surfaces.id;
    expect(surfaces.number).toBe(surfacesNumber);

    // `actOnValidationFinding` delivers its notice to a coordinator, so the
    // surfaces task needs one before the rejection below can run.
    const surfacesCoordinator = await client.e2e.injectAgent.mutate({
      projectId: projectA.id,
      taskId: surfaces.id,
      roleId: coordinatorRole.id,
      wireName: "coordinator",
    });
    const plan = await client.e2e.injectPendingPlan.mutate({
      projectId: projectA.id,
      taskId: surfaces.id,
      content: "# Seeded plan\n\nThe body a plan ref opens.",
      approvalStatus: "approved",
    });
    const planSlice = await client.task.planSlice.query({
      projectId: projectA.id,
      taskId: surfaces.id,
    });
    const seededPlan = planSlice.plans.find((row) => row.id === plan.planId);
    if (!seededPlan) throw new Error("Seeded plan is missing from the plan slice");
    expect(seededPlan.number).toBe(1);

    // One pass carrying both shapes the findings drawer has to show: a finding
    // the owner closed (position 1, which the ref names) and one still open.
    await client.e2e.injectCompletedValidation.mutate({
      projectId: projectA.id,
      taskId: surfaces.id,
      planId: plan.planId,
      kind: "plan",
      result: scrollPadding,
      findings: [
        {
          severity: "MINOR",
          title: closedFindingTitle,
          detail: "Reported with a scope question the owner answered by rejecting it.",
          decisionNote: "Proposes widening the scope.",
        },
        { severity: "MAJOR", title: openFindingTitle, detail: "Still waiting on a fix." },
        {
          severity: "MINOR",
          title: "The live finding closes",
          detail: "A row that moves into the closed fold.",
        },
      ],
    });
    const seededTarget = await client.task.getValidationTarget.query({
      projectId: projectA.id,
      taskId: surfaces.id,
      selector: { kind: "plan", planId: plan.planId },
    });
    const seededFinding = seededTarget?.all.find((row) => row.title === closedFindingTitle);
    if (!seededFinding) throw new Error("Seeded finding is missing");
    // The ref the fixture content links, checked against the row rather than
    // assumed from its position.
    expect(seededFinding.ref).toBe(closedFindingRef);
    await client.task.actOnValidationFinding.mutate({
      projectId: projectA.id,
      taskId: surfaces.id,
      findingRef: closedFindingRef,
      action: "reject",
      text: "Out of scope for this task.",
      commandId: `e2e-reject-finding:${unique.slice(0, 12)}`,
    });

    // Project A's fourth task owns the Result. The task is closed straight after the
    // submission, which cancels the Result — so the ref names a row the task's
    // own slice no longer carries, and every mutation control is gone.
    const resultHolder = await client.task.create.mutate({
      projectId: projectA.id,
      workflowId: workflow.id,
      slug: `a-result-${unique.slice(0, 8)}`,
      title: "Result holder in project A",
      content: "Holds the cancelled Result a ref opens.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    const resultCoordinator = await client.e2e.injectAgent.mutate({
      projectId: projectA.id,
      taskId: resultHolder.id,
      roleId: coordinatorRole.id,
      wireName: "coordinator",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectA.id,
      taskId: resultHolder.id,
      preset: "executing",
    });
    await client.e2e.seedSubmittedRepositoryResult.mutate({
      projectId: projectA.id,
      taskId: resultHolder.id,
      coordinatorAgentId: resultCoordinator.agentId,
      summary: `${resultSummary}\n\n${scrollPadding}`,
      branch: `ref-result-${unique.slice(0, 8)}`,
      headSha: "e".repeat(40),
      publicationState: "failed",
    });
    await client.e2e.injectCompletedValidation.mutate({
      projectId: projectA.id,
      taskId: resultHolder.id,
      kind: "result",
      result: scrollPadding,
      findings: [
        { severity: "MAJOR", title: "Named code finding", detail: "Code detail to expand." },
        { severity: "MINOR", title: "Another code finding", detail: "Another detail." },
      ],
    });
    // The task's own slice, not the submission's return: `ResultAttemptView`
    // keeps its ids non-enumerable, so they do not survive the wire.
    const submittedSlice = await client.task.resultSlice.query({
      projectId: projectA.id,
      taskId: resultHolder.id,
    });
    const openResult = submittedSlice.currentResult;
    if (!openResult) throw new Error("Seeded Result is missing from the task slice");
    expect(openResult.ref).toBe(resultRef);
    const seededAttempt = openResult.attempts.at(-1);
    if (!seededAttempt) throw new Error("Seeded Result has no attempt");
    expect(seededAttempt.ref).toBe(attemptRef);
    const supportingItem = seededAttempt.items.find((item) => item.role !== "primary");
    if (!supportingItem) throw new Error("Seeded Result has no supporting item");
    expect(supportingItem.ref).toBe(supportingItemRef);

    // Cancelling the task is what cancels its open Result — the one production
    // path that does. The browser's own abandon goes through the guarded
    // terminal command and leaves the Result open.
    await client.e2e.cancelOpenTask.mutate({
      projectId: projectA.id,
      taskId: resultHolder.id,
    });
    const cancelled = await client.project.getResultView.query({
      projectId: projectA.id,
      resultId: openResult.id,
    });
    // The whole point of the ref path: the task's slice no longer carries this
    // Result, and reading it by id still works.
    expect(cancelled?.state).toBe("cancelled");
    const afterCancel = await client.task.resultSlice.query({
      projectId: projectA.id,
      taskId: resultHolder.id,
    });
    expect(afterCancel.currentResult).toBeNull();
    expect(surfacesCoordinator.agentId).toBeGreaterThan(0);

    // A memory carrying the same link kinds. Project settings renders it with a
    // project but no task — the surface where task-scoped kinds went silent.
    // A fresh project has only the reserved `unc` kind, and `memory.list`
    // excludes it — a memory seeded there exists but never renders in the
    // settings table, so the surface under test would look empty.
    const kind = await client.memory.createKind.mutate({
      projectId: projectA.id,
      name: "convention",
      description: "Fixture kind for link-scope coverage",
    });
    const kindId = kind?.id;
    if (!kindId) throw new Error("failed to create a listable memory kind");
    await client.memory.create.mutate({
      projectId: projectA.id,
      kindId,
      description: `Link scope fixture ${unique.slice(0, 8)}`,
      content:
        "Task-fenced: [an agent](agent://coordinator). " +
        `Project-scoped: [an artifact](unc://${projectASlug}/artifact/1) and ` +
        `[a Markdown artifact](unc://${projectASlug}/artifact/2) and ` +
        `[a task](unc://${projectASlug}/task/${String(targetNumber)}) and ` +
        `[a todo](unc://${projectASlug}/task/${String(targetNumber)}/1) and ` +
        `[a document](unc://${projectASlug}/document/1). ` +
        // A formatted label stays a link mark, the one case that still needs
        // Cmd/Ctrl (or a long press) in an editable surface.
        `Formatted: [formatted label for *the document*](unc://${projectASlug}/document/1).`,
    });
  });

  test("Markdown opens from a task-less ref with the owner's agent scope", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.goto(`/${orgSlug}/${projectASlug}`);
    await page.waitForLoadState("networkidle");
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectAId, "memories");
    await page.getByTestId("settings-memory-row").first().click();
    await page
      .getByTestId("settings-memory-edit-dialog")
      .getByRole("link", { name: "a Markdown artifact" })
      .click();

    const viewer = page
      .locator('[data-slot="dialog-content"]')
      .filter({ hasText: markdownArtifactTitle });
    await expect(viewer).toBeVisible({ timeout: 10_000 });
    await expect(viewer.getByRole("heading", { name: "Scoped notes" })).toBeVisible();
    await viewer.getByRole("link", { name: "The owning agent" }).click();
    await expect(
      page.locator('[data-slot="drawer-content"]').filter({ hasText: "Link-Coordinator" }),
    ).toBeVisible({ timeout: 10_000 });
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  });

  test("user ref pills retain their href and consume plain and modified clicks", async ({
    page,
  }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);
    const before = page.url();
    const pages = page.context().pages().length;
    const person = page
      .locator('a.md-ref[href="user://jane%40example.com"]')
      .filter({ hasText: "Jane Doe" });
    await expect(person).toHaveAttribute("data-ref-kind", "user");
    await expect(person).toHaveAttribute("title", "Jane Doe");
    await person.click();
    await expect(page).toHaveURL(before);
    await person.click({ modifiers: ["ControlOrMeta"] });
    await expect(page).toHaveURL(before);
    expect(page.context().pages()).toHaveLength(pages);
    const formatted = page.getByRole("link", { name: "Jane formatted", exact: true });
    await expect(formatted).toHaveAttribute("href", "user://jane%40example.com");
    await formatted.click({ modifiers: ["ControlOrMeta"] });
    await expect(page).toHaveURL(before);
    expect(page.context().pages()).toHaveLength(pages);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  });

  test("a task ref opens the real task, scoped to the project it names", async ({ page }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);

    await page.getByRole("link", { name: "the target", exact: true }).click();

    const drawer = page.locator('[data-slot="drawer-content"]').filter({ hasText: targetTitle });
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    // The header names the task by its ref in the project the link named.
    await expect(
      drawer.locator('[data-slot="ref-header"]').getByRole("button", { name: "Copy ref" }),
    ).toHaveAttribute("data-copy-ref", `unc://${projectASlug}/task/${String(targetNumber)}`);
    await expect(drawer).not.toContainText("Task not found");
    // The same-numbered neighbour in project B is never what a project-A ref opens.
    await expect(
      page.locator('[data-slot="drawer-content"]').filter({ hasText: neighbourTitle }),
    ).toHaveCount(0);

    // This rich-text link is in both the brief and content, but only one copy renders.
    await expect(drawer.getByRole("link", { name: "the seeded todo", exact: true })).toHaveCount(1);

    // Nested refs inside the resolved body resolve against the project and task
    // they name. A drawer that forwarded the (absent) caller id or inherited the
    // route's task id would open nothing, or the wrong task's todo.
    await drawer.getByRole("link", { name: "the seeded todo" }).click();
    const todoDrawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.locator(
        `[data-slot="ref-header"] [data-copy-ref="unc://${projectASlug}/task/${String(targetNumber)}/1"]`,
      ),
    });
    await expect(todoDrawer).toBeVisible({ timeout: 10_000 });
    await expect(todoDrawer).toContainText("Seeded on the target task.");
    await page.keyboard.press("Escape");

    // The fallback resolves because it is built from the RESOLVED row's ULID.
    const header = drawer.locator('[data-slot="ref-header"]');
    const fullPage = header.getByTestId("task-drawer-open-full-page");
    await expect(fullPage).toHaveAccessibleName("Open full task page");
    await expect(fullPage).toHaveAttribute("href", `/api/go/task/${targetTaskId}`);
    // The header icon is the only full-page affordance; none is repeated below the body.
    await expect(
      drawer.getByRole("link", { name: "Open full task page", exact: true }),
    ).toHaveCount(1);
    await expect(drawer.getByText("Open full task page", { exact: true })).toHaveCount(0);
    await fullPage.click();
    await page.waitForURL(`**/${orgSlug}/${projectASlug}/${String(targetNumber)}`, {
      timeout: 20_000,
    });
    await expect(page.getByText(targetTitle).first()).toBeVisible({ timeout: 20_000 });
  });

  /**
   * The other half of naming the project: a ref that names a SIBLING project
   * opens that project's task. `resolveUncProjectId` walks the slug map for a
   * project under the same account, so cross-project references work from any
   * surface — and the neighbour above is only a trap for a project-A ref.
   */
  test("a ref naming a sibling project opens that project's task", async ({ page }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);

    await page.getByRole("link", { name: "the other project" }).click();

    await expect(
      page.locator('[data-slot="drawer-content"]').filter({ hasText: neighbourTitle }),
    ).toBeVisible({ timeout: 10_000 });
  });

  /**
   * Documents are the medium a collab task hands a spec to the coding tasks
   * that follow, so a document ref has to work from ordinary rendered prose — a
   * task description here, and by the same code path a memory, a plan body or
   * another document. Both shapes of the same reference are pinned: the bare
   * seq, and the hyphen version axis that names one exact revision.
   */
  test("a document ref opens the document drawer, by seq and by revision", async ({ page }) => {
    deliberateRequestFailures = true;
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);

    const drawer = page.getByTestId("document-drawer");

    // The bare seq opens the live document on its current revision.
    await page.getByRole("link", { name: "the seeded spec", exact: true }).click();
    await expect(drawer, "the seq ref did not open the document drawer").toBeVisible({
      timeout: 10_000,
    });
    await expect(drawer.getByTestId("document-view-title")).toHaveText(documentTitle);
    await expect(drawer.getByTestId("document-revision-body")).toContainText(
      "The seeded spec body",
    );
    // Never the fallback: a resolution that renders nothing is the dead click
    // this drawer used to produce whenever the project slug map was cold.
    await expect(page.getByTestId("document-drawer-unavailable")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: 10_000 });

    // The version axis opens ONE frozen revision instead, in the same revision
    // view the document page renders, comment bar included.
    await page.getByRole("link", { name: "the first revision", exact: true }).click();
    await expect(drawer, "the revision ref did not open the document drawer").toBeVisible({
      timeout: 10_000,
    });
    await expect(drawer.getByTestId("document-revision-view")).toBeVisible();
    await expect(drawer.getByTestId("document-view-title")).toHaveText(documentTitle);
    await expect(drawer.getByTestId("document-revision-body")).toContainText(
      "The seeded spec body",
    );
    await expect(drawer.getByTestId("document-comments-create-task")).toBeVisible();
    await expect(page.getByTestId("document-drawer-unavailable")).toHaveCount(0);

    // The text fills the drawer like every other drawer body: expanded on a
    // wide viewport, where any centred reading cap would leave it far short.
    await page.setViewportSize({ width: 1600, height: 900 });
    await drawer.locator('[data-slot="drawer-expand"]').click();
    const prose = drawer.getByTestId("document-revision-body").locator(".md-prose").first();
    const widths = () =>
      drawer.evaluate((panel, proseSelector) => {
        const body = panel.querySelector(proseSelector);
        return {
          drawer: panel.getBoundingClientRect().width,
          prose: body?.getBoundingClientRect().width ?? 0,
        };
      }, '[data-testid="document-revision-body"] .md-prose');
    await expect(prose).toBeVisible();
    await expect.poll(async () => (await widths()).drawer).toBeGreaterThan(1400);
    // The shared view's gutters are `pl-8` + `pr-5` (52px) plus the drawer's
    // 1px border; allow up to a scrollbar's width more, and never less.
    await expect
      .poll(async () => {
        const { drawer: panel, prose: body } = await widths();
        const gutter = panel - body;
        return gutter >= 52 && gutter <= 52 + 1 + 16;
      })
      .toBe(true);

    // A document body can retain a stale link without claiming a task grant.
    // It must resolve as absent and never substitute the surrounding document.
    await drawer.getByRole("link", { name: "the missing doc", exact: true }).click();
    const missingDrawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.getByTestId("unc-ref-missing"),
    });
    await expect(missingDrawer.getByTestId("unc-ref-missing")).toContainText("Document not found", {
      timeout: 10_000,
    });
    await expect(missingDrawer.getByRole("button", { name: "Retry" })).toHaveCount(0);
    await expect(missingDrawer).not.toContainText("The seeded spec body");
    await expect(page.getByTestId("document-drawer-unavailable")).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(missingDrawer).toHaveCount(0, { timeout: 10_000 });
    await expect(drawer).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: 10_000 });
  });

  /**
   * Every kind that parses opens something. The eight that reported nothing are
   * the point of this block: a chip that swallows its click is indistinguishable
   * from a chip that opened a surface off-screen, so each one is followed to the
   * body it names.
   */
  test("a plan ref opens the plan, and an absent plan number opens not-found", async ({ page }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);

    await page.getByRole("link", { name: "the plan", exact: true }).click();
    const drawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.locator('[data-slot="ref-header"] [data-copy-ref$="/plan/1-1"]'),
    });
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await expect(drawer).toContainText("The body a plan ref opens.");
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: 10_000 });

    // A row that is absent is a not-found BODY, never a toast: the ref is
    // well-formed, so the reader gets the drawer they asked for and the ref
    // they followed printed inside it.
    await page.getByRole("link", { name: "a plan that never existed", exact: true }).click();
    await expect(page.getByTestId("unc-ref-missing")).toBeVisible({ timeout: 10_000 });
    await expect(page.getByTestId("unc-ref-missing")).toContainText(missingPlanRef);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
  });

  test("a Result ref opens the named Result read-only, on its attempt and item", async ({
    page,
  }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);

    await page.getByRole("link", { name: "the result", exact: true }).click();
    const panel = page.getByTestId("result-panel");
    await expect(panel).toBeVisible({ timeout: 10_000 });
    await expect(panel).toContainText(resultSummary);
    // The task's own slice carries neither this Result nor a review target, so
    // reaching it at all proves the ref read it by id. Read-only is the other
    // half: a cancelled Result offers no decision, and the failed designation
    // it shows would otherwise come with a Retry.
    await expect(panel).toContainText("Pull request failed");
    await expect(panel.getByRole("button", { name: "Retry publication" })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Accept" })).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Request changes" })).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0, { timeout: 10_000 });

    await page.getByRole("link", { name: "the attempt", exact: true }).click();
    await expect(panel).toBeVisible({ timeout: 10_000 });
    await expect(panel).toContainText(resultSummary);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0, { timeout: 10_000 });

    // A supporting item sits behind a disclosure. The ref has to open it, or
    // the dialog lands on an attempt with the named row out of sight.
    await page.getByRole("link", { name: "the supporting item", exact: true }).click();
    await expect(panel).toBeVisible({ timeout: 10_000 });
    const focused = panel.locator('[data-focused="true"]');
    await expect(focused).toHaveCount(1);
    await expect(focused).toBeVisible();
  });

  test("a validation ref opens the findings, and a closed finding arrives visible", async ({
    page,
  }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);

    // Scoped to the drawer throughout: the transcript row for a completed pass
    // renders the same report component, so an unscoped query matches both.
    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: "Plan validation" });

    await page.getByRole("link", { name: "the validation", exact: true }).click();
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    const report = drawer.getByTestId("validation-report");
    await expect(report).toContainText(openFindingTitle);
    // What is closed still folds away by default.
    await expect(report).not.toContainText(closedFindingTitle);
    await expect(drawer.getByTestId("validation-report-closed")).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0, { timeout: 10_000 });

    // Naming a closed finding opens the fold it sits in — otherwise following
    // a ref to it lands on a report that does not show it.
    await page.getByRole("link", { name: "the rejected finding", exact: true }).click();
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    await expect(drawer.getByTestId("validation-report-closed")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(report).toContainText(closedFindingTitle);
    await expect(report.locator('[data-highlighted="true"]')).toHaveCount(1);
  });

  test("finding and Result deep links reveal once and preserve reader scrolling", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);
    for (const linkName of [
      "the rejected finding",
      "the code finding",
      "the code review",
      "the supporting item",
    ]) {
      const before = await page.evaluate(() => ({ x: scrollX, y: scrollY }));
      await page.getByRole("link", { name: linkName, exact: true }).click();
      const drawer = page.locator('[data-slot="drawer-content"]');
      const scroller = drawer.locator('[data-slot="scroll-area-viewport"]');
      await expect(scroller).toBeVisible();
      await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
      if (linkName.includes("finding")) {
        const target = drawer.locator('[data-highlighted="true"]');
        await expect(target).toBeInViewport();
      }
      if (linkName === "the supporting item") {
        await expect(drawer.locator('[data-focused="true"]')).toBeInViewport();
      }
      await expect(drawer).toHaveJSProperty("scrollTop", 0);
      expect(await page.evaluate(() => ({ x: scrollX, y: scrollY }))).toEqual(before);
      // Real reader input, followed by a report rerender without browser click auto-scroll.
      await scroller.hover();
      await page.mouse.wheel(0, -20_000);
      await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBe(0);
      const toggle = drawer.getByTestId("validation-report").getByRole("button").first();
      if (linkName !== "the supporting item") {
        await expect(toggle).toBeAttached();
        const expanded = await toggle.getAttribute("aria-expanded");
        await toggle.evaluate((node) => {
          if (node instanceof HTMLElement) node.click();
        });
        await expect(toggle).toHaveAttribute(
          "aria-expanded",
          expanded === "true" ? "false" : "true",
        );
      }
      // Sample across several frames: even a short-lived recenter is a regression.
      const positions = await scroller.evaluate(async (node) => {
        const result = [];
        for (let i = 0; i < 15; i++) {
          await new Promise(requestAnimationFrame);
          result.push(node.scrollTop);
        }
        return result;
      });
      expect(positions.every((position) => position === 0)).toBe(true);
      await page.keyboard.press("Escape");
      await expect(drawer).toHaveCount(0);
    }
  });

  test("live finding closure and PR publication preserve an already consumed deep link", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 1280, height: 600 });
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const drawer = page.locator('[data-slot="drawer-content"]');
    const scroller = drawer.locator('[data-slot="scroll-area-viewport"]');
    await page.getByRole("link", { name: "the live finding", exact: true }).click();
    const highlighted = drawer.locator('[data-highlighted="true"]');
    await expect(highlighted).toBeInViewport();
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
    const initialFinding = await highlighted.elementHandle();
    await scroller.hover();
    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBe(0);
    // An external owner decision arrives through the live entity stream. Moving
    // the row into the closed fold replaces its node, not its reveal request.
    await client.task.actOnValidationFinding.mutate({
      projectId: projectAId,
      taskId: surfacesTaskId,
      findingRef: `unc://${projectASlug}/validation/1/3`,
      action: "reject",
      text: "Close the highlighted fixture finding.",
      commandId: `close-scroll-fixture:${crypto.randomUUID()}`,
    });
    await expect.poll(() => initialFinding.evaluate((node) => node.isConnected)).toBe(false);
    await expect(highlighted).toContainText("REJECTED");
    await expect(drawer.getByTestId("validation-report-closed")).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    await expect(scroller).toHaveJSProperty("scrollTop", 0);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);

    let designated = false;
    const prUrl = "https://github.com/example/repository/pull/42";
    await page.route("**/api/trpc/**", async (route) => {
      const procedures = decodeURIComponent(
        new URL(route.request().url()).pathname.split("/api/trpc/")[1] ?? "",
      ).split(",");
      const index = procedures.indexOf("project.getResultView");
      if (index === -1) return route.fallback();
      const response = await route.fetch();
      const body = (await response.json()) as (
        | { result: { data: ReturnType<typeof superjson.serialize> } }
        | { error: ReturnType<typeof superjson.serialize> }
      )[];
      const entry = body[index];
      if (entry && "result" in entry) {
        const view = superjson.deserialize<
          Awaited<ReturnType<typeof client.project.getResultView.query>>
        >(entry.result.data);
        if (!view) throw new Error("The publication fixture Result is missing");
        for (const attempt of view.attempts) {
          const code = attempt.items.find((item) => item.type === "repository_snapshot");
          if (!code?.snapshot) throw new Error("The publication fixture has no code snapshot");
          // An unpublished snapshot without a task-link fallback is a metadata
          // button; designation replaces that node with the provider anchor.
          code.snapshot.sourceTaskId = null;
          code.directTaskId = null;
          code.acceptedResultTaskId = null;
          attempt.publication = designated
            ? {
                attemptId: attempt.id,
                state: "designated",
                retryable: false,
                failure: null,
                designation: {
                  id: "fixture-publication",
                  provider: "github",
                  pullRequestId: "42",
                  pullRequestNumber: 42,
                  pullRequestUrl: prUrl,
                  baseBranch: "main",
                  headBranch: code.snapshot.branch,
                  submittedHeadSha: code.snapshot.headSha,
                },
              }
            : {
                attemptId: attempt.id,
                state: "pending",
                retryable: false,
                failure: null,
                designation: null,
              };
        }
        entry.result.data = superjson.serialize(view);
      }
      await route.fulfill({ response, json: body });
    });
    await page.getByRole("link", { name: "the publishing item", exact: true }).click();
    const focused = drawer.locator('[data-focused="true"]');
    await expect(focused).toBeInViewport();
    await expect(focused).toHaveJSProperty("tagName", "BUTTON");
    const initialItem = await focused.elementHandle();
    await scroller.hover();
    await page.mouse.wheel(0, -20_000);
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBe(0);
    designated = true;
    // A publication change reaches the open drawer as a task entity frame naming
    // `result_attempt_publications`, which refetches `project.getResultView`.
    await client.e2e.touchTaskActionSources.mutate({
      projectId: projectAId,
      taskId: surfacesTaskId,
      source: "result_attempt_publications",
    });
    await expect(focused).toHaveJSProperty("tagName", "A");
    await expect(focused).toHaveAttribute("href", prUrl);
    expect(await initialItem.evaluate((node) => node.isConnected)).toBe(false);
    await expect(scroller).toHaveJSProperty("scrollTop", 0);
    await expect(drawer).toHaveJSProperty("scrollTop", 0);
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    // Closing and deliberately following the same deep link creates a fresh request.
    await page.getByRole("link", { name: "the publishing item", exact: true }).click();
    await expect(focused).toBeInViewport();
    await expect.poll(() => scroller.evaluate((node) => node.scrollTop)).toBeGreaterThan(0);
  });

  test("cold image refs stay in one modal through resolution, retry, and dismissal", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    deliberateRequestFailures = true;
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);
    let release: () => void = () => {
      throw new Error("Image resolver gate is not initialized");
    };
    let gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let fail = false;
    await page.route("**/api/trpc/**", async (route) => {
      const procedures = decodeURIComponent(
        new URL(route.request().url()).pathname.split("/api/trpc/")[1] ?? "",
      ).split(",");
      const resolverIndex = procedures.indexOf("project.resolveUncRef");
      if (resolverIndex !== -1) {
        await gate;
        if (fail) return route.abort("failed");
      }
      const response = await route.fetch();
      const body = (await response.json()) as (
        | { result: { data: ReturnType<typeof superjson.serialize> } }
        | { error: ReturnType<typeof superjson.serialize> }
      )[];
      if (
        resolverIndex !== -1 &&
        /\/artifact\/999[78]/.test(decodeURIComponent(route.request().url()))
      ) {
        body[resolverIndex] = {
          result: {
            data: superjson.serialize({
              kind: "artifact",
              artifact: {
                id: screenshotArtifactId,
                type: "screenshot",
                title: artifactTitle,
                seq: 1,
              },
            }),
          },
        };
      }
      // The seeded artifact supplies real identity/ownership; its image bytes and
      // viewer metadata are deterministic fixtures, independent of blob storage.
      const viewerIndex = procedures.indexOf("project.artifactViewer");
      if (viewerIndex !== -1) {
        const original = body[viewerIndex];
        if (original && "result" in original) {
          const metadata = superjson.deserialize<
            NonNullable<
              Awaited<
                ReturnType<
                  ReturnType<typeof createTrpcClient>["project"]["artifactViewer"]["query"]
                >
              >
            >
          >(original.result.data);
          original.result.data = superjson.serialize({
            ...metadata,
            type: "screenshot",
            filename: "fixture.png",
          });
        }
      }
      await route.fulfill({ response, json: body });
    });
    await page.route(`**/api/artifact-file/${screenshotArtifactId}*`, (route) =>
      route.fulfill({
        contentType: "image/png",
        body: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aQ1cAAAAASUVORK5CYII=",
          "base64",
        ),
      }),
    );
    const monitor = await page.evaluateHandle(() => {
      const mounts: Element[] = [];
      const observer = new MutationObserver((records) => {
        for (const record of records)
          for (const node of record.addedNodes) {
            if (node instanceof Element) {
              if (node.matches('[data-slot="drawer-content"]')) mounts.push(node);
              mounts.push(...node.querySelectorAll('[data-slot="drawer-content"]'));
            }
          }
      });
      observer.observe(document.body, { childList: true, subtree: true });
      return { mounts, observer };
    });
    const dialog = page.locator('[data-slot="dialog-content"]');
    await page.getByRole("link", { name: "the screenshot", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: "Artifact", exact: true })).toBeVisible();
    await expect(dialog.getByTestId("unc-ref-loading")).toBeVisible();
    // The href it was opened from names the artifact until it resolves.
    const header = dialog.locator('[data-slot="ref-header"]');
    await expect(
      header.getByText(`unc://${projectASlug}/artifact/1`, { exact: true }),
    ).toBeVisible();
    // A dialog's own X, never a drawer's expand.
    await expect(header.getByRole("button", { name: "Close", exact: true })).toBeVisible();
    await expect(header.locator('[data-slot="drawer-expand"]')).toHaveCount(0);
    release();
    const image = dialog.getByRole("img", { name: artifactTitle });
    await expect(image).toBeVisible();
    await expect
      .poll(() =>
        image.evaluate((node) => (node instanceof HTMLImageElement ? node.naturalWidth : 0)),
      )
      .toBeGreaterThan(0);
    expect(await monitor.evaluate(({ mounts }) => mounts.length)).toBe(0);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    // A missing ref reports in the same modal, never in a drawer.
    await page.getByRole("link", { name: "missing screenshot", exact: true }).click();
    await expect(dialog.getByTestId("unc-ref-missing")).toBeVisible();
    await expect(
      header.getByText(`unc://${projectASlug}/artifact/9999`, { exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    expect(await monitor.evaluate(({ mounts }) => mounts.length)).toBe(0);

    // A distinct ref is cold even with persisted query caches. Close while its
    // resolver is held, then let the response arrive: neither surface reopens.
    gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.getByRole("link", { name: "late screenshot", exact: true }).click();
    await expect(dialog.getByTestId("unc-ref-loading")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    release();
    await page.waitForLoadState("networkidle");
    await expect(dialog).toHaveCount(0);
    await expect(page.locator('[data-slot="drawer-content"]')).toHaveCount(0);

    fail = true;
    await page.getByRole("link", { name: "retry screenshot", exact: true }).click();
    await expect(dialog.getByTestId("unc-ref-error")).toBeVisible({ timeout: 30_000 });
    fail = false;
    await dialog.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(dialog.getByRole("img", { name: artifactTitle })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);

    expect(await monitor.evaluate(({ mounts }) => mounts.length)).toBe(0);

    // The task drawer contains the same prose links. Opening/closing its image
    // must preserve the background entry, with one Escape dismissing one level.
    await page.getByRole("link", { name: bareTaskRef, exact: true }).click();
    const drawer = page.locator('[data-slot="drawer-content"]');
    await expect(
      drawer.getByRole("link", { name: "nested screenshot", exact: true }),
    ).toBeVisible();
    const backgroundMounts = await monitor.evaluate(({ mounts }) => mounts.length);
    await drawer.getByRole("link", { name: "nested screenshot", exact: true }).click();
    await expect(dialog.getByRole("img", { name: artifactTitle })).toBeVisible();
    // Opened over a drawer, it takes none of the drawer's controls.
    await expect(header.locator('[data-slot="drawer-expand"]')).toHaveCount(0);
    await expect(header.getByRole("button", { name: "Close", exact: true })).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(drawer).toBeVisible();
    expect(await monitor.evaluate(({ mounts }) => mounts.length)).toBe(backgroundMounts);

    // Hold focus in the background during the modal's focus handoff.
    const focusGate = await drawer.evaluateHandle((background) => {
      const state = { backgroundEscapes: 0 };
      const retainFocus = (event: FocusEvent) => {
        event.stopImmediatePropagation();
        if (event.target instanceof Node && !background.contains(event.target)) {
          background.focus({ preventScroll: true });
        }
      };
      const trackEscape = (event: KeyboardEvent) => {
        if (event.key === "Escape" && background.contains(document.activeElement)) {
          state.backgroundEscapes++;
        }
      };
      window.addEventListener("focusin", retainFocus, true);
      window.addEventListener("keydown", trackEscape, true);
      background.focus({ preventScroll: true });
      return {
        state,
        stop() {
          window.removeEventListener("focusin", retainFocus, true);
          window.removeEventListener("keydown", trackEscape, true);
        },
      };
    });
    try {
      await drawer.getByRole("link", { name: "nested screenshot", exact: true }).click();
      await expect(dialog).toBeVisible();
      expect(
        await drawer.evaluate((background) => background.contains(document.activeElement)),
      ).toBe(true);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      expect(await focusGate.evaluate(({ state }) => state.backgroundEscapes)).toBe(1);
      await expect(drawer).toBeVisible();
      expect(await monitor.evaluate(({ mounts }) => mounts.length)).toBe(backgroundMounts);
    } finally {
      await focusGate.evaluate((gate) => {
        gate.stop();
      });
      await focusGate.dispose();
    }
    await drawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    await expect(
      drawer.getByRole("button", { name: "Collapse drawer", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
    await monitor.evaluate(({ observer }) => {
      observer.disconnect();
    });
    await monitor.dispose();
  });

  /**
   * The second hop failing, and the Retry that has to get out of it.
   *
   * `project.resolveUncRef` answering does not mean the body's own read will:
   * the pass can be deleted in between, and the request can fail outright. The
   * drawer showed `Loading…` for every one of those, which is a spinner nothing
   * clears.
   */
  test("a validation ref whose second hop fails offers a Retry that works", async ({ page }) => {
    // React Query retries three times with backoff before a query settles as an
    // error, and this test waits that out twice.
    test.setTimeout(90_000);
    deliberateRequestFailures = true;
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);

    // Installed after the page has loaded: `getValidationTarget` rides a batch,
    // and aborting that batch mid-load takes `task.snapshot` down with it. The
    // body mounts only when the drawer opens, so nothing has cached it yet.
    let blocked = true;
    await page.route("**/api/trpc/**", async (route) => {
      if (blocked && route.request().url().includes("getValidationTarget")) {
        await route.abort("failed");
        return;
      }
      await route.fallback();
    });

    await page.getByRole("link", { name: "the validation", exact: true }).click();
    const drawer = page.locator('[data-slot="drawer-content"]').filter({ hasText: "Validation" });
    const failed = drawer.getByTestId("unc-ref-error");
    await expect(failed).toBeVisible({ timeout: 30_000 });
    // Never an access claim: the request that would have decided access is the
    // one that failed.
    await expect(failed).not.toContainText(/access|permission|allowed/i);

    // Same button, unblocked route: it has to reach the report. That is the
    // half a `refetch()` without a latch reset never gets to.
    blocked = false;
    await failed.getByRole("button", { name: "Retry" }).click();
    await expect(drawer.getByTestId("validation-report")).toContainText(openFindingTitle, {
      timeout: 30_000,
    });
    await page.unroute("**/api/trpc/**");
  });

  /**
   * The failure a `.catch` cannot see, and the Retry that has to survive it.
   *
   * A request that never settles never rejects, so only the bound turns it into
   * an error body. From there Retry has to issue a REPLACEMENT request:
   * TanStack replaces an in-flight fetch only when the query already holds data,
   * so `refetch()` on a first request that hangs hands back the same pending
   * promise, shows Loading for another ten seconds and lands on the same error
   * having asked the server nothing.
   */
  test("a hung first request times out, and Retry issues a replacement", async ({ page }) => {
    test.setTimeout(120_000);
    deliberateRequestFailures = true;
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);

    let hang = true;
    let attempts = 0;
    await page.route("**/api/trpc/**", async (route) => {
      if (route.request().url().includes("getValidationTarget")) {
        attempts += 1;
        // Held, never answered: the request stays in flight for the life of the
        // page, which is the state the bound exists for.
        if (hang) return;
      }
      await route.fallback();
    });

    await page.getByRole("link", { name: "the validation", exact: true }).click();
    const drawer = page.locator('[data-slot="drawer-content"]').filter({ hasText: "Validation" });
    const failed = drawer.getByTestId("unc-ref-error");
    await expect(failed).toBeVisible({ timeout: 30_000 });
    expect(attempts).toBe(1);

    hang = false;
    await failed.getByRole("button", { name: "Retry" }).click();
    await expect(drawer.getByTestId("validation-report")).toContainText(openFindingTitle, {
      timeout: 30_000,
    });
    // The half that a latch reset alone does not buy: a second request reached
    // the server.
    expect(attempts).toBeGreaterThan(1);
    await page.unroute("**/api/trpc/**");
  });

  /**
   * Stacking, across two different primitives: a Result is a centred dialog and
   * a task is a side drawer, and both are `z-50`. Portal order is what decides,
   * and portal order is stack order now that every ref surface renders from one
   * array.
   */
  test("a ref opened from inside a ref drawer stacks, and Escape drops one level", async ({
    page,
  }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);

    await page.getByRole("link", { name: "the surfaces task", exact: true }).click();
    const taskDrawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: surfacesTitle });
    await expect(taskDrawer).toBeVisible({ timeout: 10_000 });

    await taskDrawer.getByRole("link", { name: "the result", exact: true }).click();
    const panel = page.getByTestId("result-panel");
    await expect(panel).toBeVisible({ timeout: 10_000 });
    // On top AND live: a dialog painted under the drawer would still be
    // "visible" to a locator.
    await expect(panel).toContainText(resultSummary);
    // Probed inside the panel's VISIBLE box. The panel is the content of the
    // drawer's scroller now, so its own rect runs past the window and a point
    // taken from the rect alone lands outside it, where nothing is hit at all.
    const onTop = await panel.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const top = Math.max(rect.top, 0);
      const bottom = Math.min(rect.bottom, window.innerHeight);
      const left = Math.max(rect.left, 0);
      const right = Math.min(rect.right, window.innerWidth);
      if (bottom <= top || right <= left) return false;
      const hit = document.elementFromPoint(
        (left + right) / 2,
        top + Math.min(8, bottom - top - 1),
      );
      return hit !== null && el.contains(hit);
    });
    expect(onTop).toBe(true);

    const escaped = await observeEscapes(page);
    await page.keyboard.press("Escape");
    await expect(panel).toHaveCount(0, { timeout: 10_000 });
    // Exactly one level: the drawer underneath survives the same Escape that
    // closed the dialog above it.
    await expect(taskDrawer).toBeVisible();
    expect(await escaped.evaluate((state) => state.count)).toBe(0);
    await taskDrawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    await expect(
      taskDrawer.getByRole("button", { name: "Collapse drawer", exact: true }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(taskDrawer).toHaveCount(0);
    expect(await escaped.evaluate((state) => state.count)).toBe(0);
    await escaped.evaluate((state) => {
      state.stop();
    });
    await escaped.dispose();
  });

  /**
   * Criterion 8, in the read-only renderer: a bare ref in prose is a pill
   * labelled with the ref itself, it paints as a chip, and it opens the same
   * drawer its Markdown-linked form opens. A labelled memory link in the
   * same prose is a pill too, carrying its own label.
   */
  test("a bare ref in prose renders as a pill and opens its drawer", async ({ page }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, surfacesTaskId);

    const bare = page.locator(`a.md-ref[href="${bareTaskRef}"]`);
    await expect(bare).toBeVisible({ timeout: 10_000 });
    await expect(bare).toHaveAttribute("data-ref-kind", "task");
    // Read-only markup never claims to be editable.
    await expect(bare).not.toHaveAttribute("contenteditable", /.*/);
    // The label is the ref itself, not a rewritten one.
    await expect(bare.locator(".md-ref-label")).toHaveText(bareTaskRef);
    // The icon is decorative, so the link's accessible name is the label alone.
    await expect(bare.locator("svg")).toHaveAttribute("aria-hidden", "true");
    await expect(page.getByRole("link", { name: bareTaskRef, exact: true })).toBeVisible();
    const chip = await bare.evaluate((el) => {
      const style = window.getComputedStyle(el);
      return {
        background: style.backgroundColor,
        radius: style.borderTopLeftRadius,
        decoration: style.textDecorationLine,
      };
    });
    expect(chip.background).not.toMatch(/^rgba\([^)]*,\s*0(?:\.0+)?\)$/);
    expect(Number.parseFloat(chip.radius)).toBeGreaterThan(0);
    expect(chip.decoration).toContain("none");

    const labelled = page.locator('a.md-ref[href="memory://1"]');
    await expect(labelled).toBeVisible();
    await expect(labelled).toHaveAttribute("data-ref-kind", "memory");
    await expect(labelled.locator(".md-ref-label")).toHaveText("a memory");

    await bare.click();
    await expect(
      page.locator('[data-slot="drawer-content"]').filter({ hasText: targetTitle }),
    ).toBeVisible({ timeout: 10_000 });
  });

  test("an unresolvable task number shows not-found with no dead fallback link", async ({
    page,
  }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);

    await page.getByRole("link", { name: "the missing one" }).click();

    // The drawer names WHICH reference is stale — several task links can sit in
    // one paragraph, and a bare "Task not found" leaves the reader guessing.
    const drawer = page
      .locator('[data-slot="drawer-content"]')
      .filter({ hasText: `Task #${String(missingNumber)} not found` });
    await expect(drawer).toBeVisible({ timeout: 10_000 });
    // No link at all, rather than a `/api/go/task/…` built from a number that
    // names nothing — a fallback that cannot resolve is how the original defect
    // stayed invisible.
    await expect(drawer.getByRole("link", { name: "Open full task page" })).toHaveCount(0);
  });

  test("every malformed ref reports itself instead of swallowing the click", async ({ page }) => {
    // One full host-task load per malformed link, 21 of them: about 35s.
    test.slow();
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);

    for (const link of malformedLinks(projectASlug)) {
      // Reload between links so each assertion proves THIS click produced
      // feedback rather than matching a leftover toast. (Removing the toast
      // nodes by hand instead breaks sonner's re-render — the first click then
      // reports and every later one appears silent, which is a harness lie in
      // the exact shape of the bug under test.)
      await gotoHostTask(page, hostTaskId);
      const anchor = page.getByRole("link", { name: link.label, exact: true });
      // It renders as a live, styled link — so the click owes the user an answer.
      await expect(anchor).toBeVisible();
      await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
      await anchor.click();

      const toast = page.locator("[data-sonner-toast]").filter({ hasText: link.href });
      await expect(toast, `no feedback for ${link.href}`).toBeVisible({ timeout: 10_000 });
      // And it must not have navigated away from the host task. `gotoHostTask`
      // suppressed toast pointer events, so the stack cannot block the next click.
      await expect(page.getByRole("link", { name: "the target", exact: true })).toBeVisible();
    }
  });

  /**
   * A memory in project settings has project context but no task context.
   * Links that require task context must show feedback when they cannot resolve.
   *
   * One kind is left in that set: a linked agent wire name is looked up among
   * one task's agents, and nothing in the href says which task. Everything
   * addressed by a project-qualified ref carries its coordinates — a todo names its task, an
   * artifact names its project seq — so all of it resolves here, which is the
   * point of the grammar and worth pinning.
   *
   * The editor there is `editable`. Every plain-label link there is a pill,
   * which opens on a plain click. Only the formatted-label link stays a link
   * mark and needs Cmd/Ctrl.
   */
  test("task-fenced links report on a surface that has no task", async ({ page }) => {
    // Several reloads, each waiting for network idle and reopening settings.
    test.slow();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    // A PROJECT route, deliberately: opening settings from a task page would
    // inherit that task and hide exactly the condition under test.
    await page.goto(`/${orgSlug}/${projectASlug}`);
    await page.waitForLoadState("networkidle");
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectAId, "memories");

    await page.getByTestId("settings-memory-row").first().click();
    const dialog = page.getByTestId("settings-memory-edit-dialog");
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    const agentAnchor = dialog.getByRole("link", { name: "an agent", exact: true });
    await expect(agentAnchor).toBeVisible();
    await agentAnchor.click();
    await expect(
      page.locator("[data-sonner-toast]").filter({ hasText: "No task context" }),
      "no feedback for agent://coordinator without task scope",
    ).toBeVisible({ timeout: 10_000 });
    await page.reload();
    await page.waitForLoadState("networkidle");
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectAId, "memories");
    await page.getByTestId("settings-memory-row").first().click();
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // The artifact is the kind that moved: it resolves by project and seq, so a
    // surface with no task opens the viewer instead of reporting scope.
    await dialog.getByRole("link", { name: "an artifact", exact: true }).click();
    const viewer = page.locator('[data-slot="dialog-content"]').filter({ hasText: artifactTitle });
    await expect(viewer).toBeVisible({ timeout: 10_000 });
    await expect(viewer).toContainText(`unc://${projectASlug}/artifact/1`);
    await page.reload();
    await page.waitForLoadState("networkidle");
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectAId, "memories");
    await page.getByTestId("settings-memory-row").first().click();
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // A link mark with a formatted label is text the user may be editing, so a
    // plain click places the cursor: no drawer, and no toast either.
    // ProseMirror may split one link mark into several anchors around the
    // emphasis, so take the first fragment by href.
    const formattedAnchor = dialog
      .locator(`a:not(.md-ref)[href="unc://${projectASlug}/document/1"]`)
      .first();
    await expect(formattedAnchor).toBeVisible();
    await expect(formattedAnchor).toContainText("formatted label");
    await formattedAnchor.click();
    await expect(page.getByTestId("document-drawer")).toHaveCount(0);
    await expect(page.locator("[data-sonner-toast]")).toHaveCount(0);
    await formattedAnchor.click({ modifiers: ["ControlOrMeta"] });
    await expect(page.getByTestId("document-drawer")).toBeVisible({ timeout: 10_000 });
    await page.reload();
    await page.waitForLoadState("networkidle");
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectAId, "memories");
    await page.getByTestId("settings-memory-row").first().click();
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // The plain-label document link is a pill, an atom the caret cannot enter,
    // so a plain click opens it in this editable surface. `documents.seq` is
    // per-project like `memory.seq`, so it resolves with no task in scope.
    const documentAnchor = dialog.getByRole("link", { name: "a document", exact: true });
    await expect(documentAnchor).toHaveClass(/md-ref/);
    await documentAnchor.click();
    const documentDrawer = page.getByTestId("document-drawer");
    await expect(documentDrawer).toBeVisible({ timeout: 10_000 });
    await expect(documentDrawer.getByTestId("document-view-title")).toHaveText(documentTitle);

    await page.keyboard.press("Escape");
    await expect(documentDrawer).toHaveCount(0);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("link", { name: "a document", exact: true })).toBeVisible();
    await page.reload();
    await page.waitForLoadState("networkidle");
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectAId, "memories");
    await page.getByTestId("settings-memory-row").first().click();
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    await dialog.getByRole("link", { name: "a task", exact: true }).click();
    await expect(
      page.locator('[data-slot="drawer-content"]').filter({ hasText: targetTitle }),
    ).toBeVisible({ timeout: 10_000 });

    await page.reload();
    await page.waitForLoadState("networkidle");
    await suppressToastPointerEvents(page);
    await openProjectSettings(page, projectAId, "memories");
    await page.getByTestId("settings-memory-row").first().click();
    await expect(dialog).toBeVisible({ timeout: 10_000 });

    // And the todo, which a task-less surface could not reach before the ref
    // carried its task number. It resolves the task by number in the ref's
    // project, then opens that task's todo — no ambient scope involved.
    await dialog.getByRole("link", { name: "a todo", exact: true }).click();
    const todoDrawer = page.locator('[data-slot="drawer-content"]').filter({
      has: page.locator(
        `[data-slot="ref-header"] [data-copy-ref="unc://${projectASlug}/task/${String(targetNumber)}/1"]`,
      ),
    });
    await expect(todoDrawer).toBeVisible({ timeout: 10_000 });
    await expect(todoDrawer).toContainText("Seeded on the target task.");
  });

  /**
   * Whether a phone can reach a ref inside an EDITABLE surface. A pill opens on
   * a tap, since the caret cannot enter it. A link mark with a formatted label
   * is editable text, so a tap places the cursor there and the 500ms long
   * press is the only way to open it.
   */
  test.describe("touch in an editable surface", () => {
    // `hasTouch` without the phone viewport on purpose: what is under test is
    // the touch AFFORDANCE, not the layout, and the 390px sidebar hides the
    // settings entry point this fixture needs.
    test.use({ hasTouch: true });

    async function openMemoryDialog(page: Page) {
      await loginViaApi(page, { email: seed.email, password: seed.password });
      await page.goto(`/${orgSlug}/${projectASlug}`);
      await page.waitForLoadState("networkidle");
      await suppressToastPointerEvents(page);
      await openProjectSettings(page, projectAId, "memories");
      await page.getByTestId("settings-memory-row").first().click();
      const dialog = page.getByTestId("settings-memory-edit-dialog");
      await expect(dialog).toBeVisible({ timeout: 10_000 });
      return dialog;
    }

    test("a tap opens a task pill", async ({ page }) => {
      const dialog = await openMemoryDialog(page);
      const pill = dialog.getByRole("link", { name: "a task", exact: true });
      await expect(pill).toHaveClass(/md-ref/);
      await pill.tap();
      await expect(
        page.locator('[data-slot="drawer-content"]').filter({ hasText: targetTitle }),
      ).toBeVisible({ timeout: 10_000 });
    });

    test("a long press opens a formatted link where a tap places the cursor", async ({ page }) => {
      const dialog = await openMemoryDialog(page);
      const anchor = dialog
        .locator(`a:not(.md-ref)[href="unc://${projectASlug}/document/1"]`)
        .first();
      await expect(anchor).toContainText("formatted label");

      await anchor.dispatchEvent("touchstart");
      await anchor.dispatchEvent("touchend");
      await expect(page.getByTestId("document-drawer")).toHaveCount(0);

      await anchor.dispatchEvent("touchstart");
      await expect(page.getByTestId("document-drawer")).toBeVisible({ timeout: 10_000 });
    });
  });

  test("one Escape closes the drawer while a header action's tooltip is open", async ({ page }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);
    await page.getByRole("link", { name: "the target", exact: true }).click();
    const drawer = page.locator('[data-slot="drawer-content"]').filter({ hasText: targetTitle });
    await expect(drawer).toBeVisible({ timeout: 10_000 });

    // Keyboard focus on a header action opens its tooltip, a layer of its own.
    await page.keyboard.press("Tab");
    await drawer.getByTestId("task-drawer-open-full-page").focus();
    await expect(
      page.locator('[data-slot="tooltip-content"]').filter({ hasText: "Open full task page" }),
    ).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(drawer).toHaveCount(0);
  });

  test("the named status dot and full-page icon clear the drawer's expand control", async ({
    page,
  }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, hostTaskId);
    await page.getByRole("link", { name: "the target", exact: true }).click();

    const drawer = page.locator('[data-slot="drawer-content"]').filter({ hasText: targetTitle });
    await expect(drawer).toBeVisible({ timeout: 10_000 });

    const header = drawer.locator('[data-slot="ref-header"]');
    const status = header
      .locator(".ref-header-lead")
      .getByRole("img", { name: /^execute · Question for you(?: · .+)?$/ });
    await expect(status).toBeVisible();

    // Read all three rectangles in the same animation frame.
    await expect
      .poll(
        async () =>
          drawer.evaluate((el) => {
            const fullPage = el.querySelector('[data-testid="task-drawer-open-full-page"]');
            const statusDot = el.querySelector(
              '[data-slot="ref-header"] .ref-header-lead [role="img"]',
            );
            const expand = el.querySelector(
              'button[aria-label="Expand drawer"], button[aria-label="Collapse drawer"]',
            );
            if (!fullPage || !statusDot || !expand) return Number.POSITIVE_INFINITY;
            const overlap = (a: Element, b: Element) => {
              const x = a.getBoundingClientRect();
              const y = b.getBoundingClientRect();
              return Math.min(
                Math.min(x.right, y.right) - Math.max(x.left, y.left),
                Math.min(x.bottom, y.bottom) - Math.max(x.top, y.top),
              );
            };
            return Math.max(
              overlap(statusDot, fullPage),
              overlap(statusDot, expand),
              overlap(fullPage, expand),
            );
          }),
        { timeout: 10_000, message: "drawer header controls overlap" },
      )
      .toBeLessThanOrEqual(0);
  });

  test("regular-task memories open stored field diffs and read-only conflicts", async ({
    page,
  }) => {
    await openHostTask(page, { email: seed.email, password: seed.password }, targetTaskId);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    await client.e2e.injectMemoryChanges.mutate({ projectId: projectAId, taskId: targetTaskId });
    const changes = page.getByTestId("task-memory-changes");
    await expect(changes.locator('[data-memory-status="pending"]')).toBeVisible({
      timeout: 15_000,
    });
    await changes.locator('[data-memory-status="pending"]').click();
    const drawer = page.getByTestId("memory-change-drawer");
    await expect(drawer).toBeVisible();
    await expect(drawer.getByTestId("memory-change-diff")).toContainText("runtime secret store");
    await expect(drawer.getByTestId("memory-diff-field-description")).toHaveCount(0);
    await expect(drawer.getByTestId("memory-diff-field-content")).toBeVisible();
    await expect(
      drawer.getByTestId("memory-diff-field-content").locator("[data-diff]").first(),
    ).toBeVisible();
    const escaped = await observeEscapes(page);
    // The review's expand is labelled: the line diff is a different view, not a wider one.
    const expand = drawer.locator('[data-slot="drawer-expand"]');
    await expect(expand).toHaveText("Expand");
    await drawer.getByRole("button", { name: "Expand drawer", exact: true }).click();
    await expect(drawer.locator("table.diff-split").first()).toBeVisible();
    await expect(
      drawer.getByRole("button", { name: "Collapse drawer", exact: true }),
    ).toBeVisible();
    await expect(expand).toHaveText("Collapse");
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();
    expect(await escaped.evaluate((state) => state.count)).toBe(0);
    await escaped.evaluate((state) => {
      state.stop();
    });
    await escaped.dispose();
    await changes.locator('[data-memory-status="applied"]').click();
    const appliedContent = drawer.getByTestId("memory-diff-field-content").getByRole("document");
    await expect(appliedContent).toBeVisible();
    await expect(appliedContent.locator('[data-diff="deleted"]').first()).toBeVisible();
    await expect(appliedContent.locator('[data-diff="inserted"]').first()).toBeVisible();
    // Inline review renders both versions; each side includes its unchanged text.
    await expect
      .poll(() =>
        appliedContent.evaluate((document) => {
          const side = (excluded: "inserted" | "deleted") => {
            const copy = document.cloneNode(true) as HTMLElement;
            for (const segment of copy.querySelectorAll(`[data-diff="${excluded}"]`))
              segment.remove();
            return copy.textContent.trim();
          };
          return { old: side("inserted"), new: side("deleted") };
        }),
      )
      .toEqual({
        old: "Deployment credentials belong in source configuration.",
        new: "Release notes are maintained in the shared runtime configuration.",
      });
    await page.keyboard.press("Escape");
    await expect(drawer).not.toBeVisible();
    await changes.locator('[data-memory-status="conflict"]').click();
    await expect(drawer.getByText("Conflict marker body", { exact: true })).toBeVisible();
    await expect(drawer.getByText(/<<<<<<< current/)).toBeVisible();
    for (const action of ["Apply proposal", "Keep current", "Edit resolution", "Apply edited"]) {
      await expect(drawer.getByRole("button", { name: action, exact: true })).toHaveCount(0);
    }
    await expect(drawer.getByRole("textbox")).toHaveCount(0);
    await page.keyboard.press("Escape");
    const history = await client.memory.taskChanges.query({
      projectId: projectAId,
      taskId: targetTaskId,
    });
    expect(history.changes.some((change) => change.status === "conflict")).toBe(true);
  });
  test("memory application moves Applying to Applied through live invalidation", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    const task = await client.task.create.mutate({
      projectId: projectAId,
      slug: `memory-apply-${crypto.randomUUID().slice(0, 8)}`,
      title: "Memory application live states",
      content: "Inspect staged memory application.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    await client.e2e.setTaskStatePreset.mutate({
      projectId: projectAId,
      taskId: task.id,
      preset: "executing",
    });
    await gotoHostTask(page, task.id);
    const owner = { projectId: projectAId, taskId: task.id };
    await client.e2e.injectMemoryChanges.mutate(owner);
    const changes = page.getByTestId("task-memory-changes");
    // Follow the one memory whose pending stage the application settles.
    const pendingRow = changes.getByRole("button", { name: /Deployment cache \(pending\)$/ });
    await expect(pendingRow).toBeVisible({ timeout: 15_000 });
    const pendingRowId = await pendingRow.getAttribute("data-testid");
    if (!pendingRowId) throw new Error("pending memory row has no test id");
    const settledRow = changes.getByTestId(pendingRowId);
    await expect(settledRow).toHaveAttribute("data-memory-status", "pending");
    await client.e2e.injectMemoryChanges.mutate({ ...owner, phase: "waiting" });
    await changes.locator('[data-memory-status="conflict"]').first().click();
    const drawer = page.getByTestId("memory-change-drawer");
    await expect(drawer.getByRole("status").filter({ hasText: "Waiting for runtime" })).toBeVisible(
      { timeout: 15_000 },
    );
    // The seeded held repair and the application fixture are separate task-owned snapshots.
    await client.e2e.injectMemoryChanges.mutate({ ...owner, phase: "applying" });
    await expect(drawer.getByRole("status").filter({ hasText: "Applying…" })).toBeVisible({
      timeout: 15_000,
    });
    await page.screenshot({
      path: `${process.env.UNC_AGENT_DIR ?? "/tmp"}/scratch/memory-applying.png`,
    });
    await client.e2e.injectMemoryChanges.mutate({ ...owner, phase: "applied" });
    await expect(drawer.getByRole("status").filter({ hasText: "Applying…" })).toHaveCount(0, {
      timeout: 15_000,
    });
    await page.keyboard.press("Escape");
    await expect(settledRow).toHaveAttribute("data-memory-status", "applied");
  });
});

/** A solid-colour RGB PNG of the given size, for screenshot fixtures with known geometry. */
function solidPng(width: number, height: number): string {
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.writeUInt8(8, 8);
  header.writeUInt8(2, 9);
  const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(width * 3, 0x9a)]);
  const pixels = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", zlib.deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]).toString("base64");
}

test.describe("artifact dialog: header actions, navigation and comments", () => {
  test.describe.configure({ mode: "serial" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let slug = "";
  let projectId = "";
  let hostTaskId = "";
  let ownerTaskId = "";
  const ids = { markdown: "", image: "", tall: "", file: "" };
  const titles = {
    markdown: "Review notes",
    image: "Wide screenshot",
    tall: "Tall screenshot",
    file: "Plain bundle",
  };
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
  });

  test.afterEach(async () => {
    await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test.beforeAll(async ({ request }, testInfo) => {
    const unique = `${String(testInfo.workerIndex)}${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(request, {
      email: `pw-artdlg-${unique}@example.com`,
      password: "password12345",
      handle: `pwartdlg-${unique}`,
      organizationHandle: `artdlg-e2e-org-${unique}`,
    });
  });

  const dialog = (page: Page) => page.locator('[data-slot="dialog-content"]');

  async function openFromHost(page: Page, label: string): Promise<void> {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoHostTask(page, hostTaskId);
    await page.getByRole("link", { name: label, exact: true }).click();
    await expect(dialog(page)).toBeVisible({ timeout: 10_000 });
    // The narrow loading card transitions to the viewer's size once the ref
    // resolves to its type, and Download arrives after that with the viewer
    // metadata. Geometry is measured below: let the open and resize transitions
    // settle first.
    await expect(dialog(page).getByRole("link", { name: "Download", exact: true })).toBeVisible({
      timeout: 10_000,
    });
    await dialog(page).evaluate((element) =>
      Promise.all(
        element
          .getAnimations({ subtree: true })
          .map((animation) => animation.finished.catch(() => undefined)),
      ),
    );
  }

  /** Persisted owner-task events whose text matches, read from the task's event feed. */
  async function ownerMessages(page: Page, pattern: RegExp): Promise<string[]> {
    const response = await page.request.get(`/api/task-events/${ownerTaskId}`);
    expect(response.ok()).toBe(true);
    const found: string[] = [];
    type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
    const visit = (value: Json): void => {
      if (typeof value === "string") {
        if (pattern.test(value)) found.push(value);
      } else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") Object.values(value).forEach(visit);
    };
    visit((await response.json()) as Json);
    return found;
  }

  /** Exactly one persisted owner-task event carries the message. */
  async function expectOneOwnerMessage(page: Page, pattern: RegExp): Promise<void> {
    await expect.poll(() => ownerMessages(page, pattern), { timeout: 15_000 }).toHaveLength(1);
  }

  const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  test("setup: an owner task with four artifacts, linked from another task", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.request.post("/api/account/ensure-active", {
      headers: { "Content-Type": "application/json", Origin: origin },
    });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `art-dlg-${unique}`,
    });
    if (!project) throw new Error("Failed to create project");
    slug = project.slug;
    projectId = project.id;
    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Artifact-Coordinator",
      description: "Owns the artifacts",
      systemPrompt: "Own artifacts",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("Failed to create role");
    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Artifact-Workflow",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("Failed to create workflow");
    const owner = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `art-owner-${unique.slice(0, 8)}`,
      title: "Artifact owner",
      content: "Owns the artifacts.",
      requirePlanApproval: false,
      deliverable: "answer",
    });
    ownerTaskId = owner.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId: project.id,
      taskId: owner.id,
      preset: "executing",
    });
    await client.e2e.injectAgent.mutate({
      projectId: project.id,
      taskId: owner.id,
      roleId: role.id,
      wireName: "coordinator",
      state: "idle",
    });
    const markdown = await client.e2e.injectSeqArtifact.mutate({
      projectId: project.id,
      taskId: owner.id,
      title: titles.markdown,
      transcript: true,
      markdown:
        "# Findings\n\nThe total on the summary page is wrong.\n\nEverything else checks out.",
    });
    const image = await client.e2e.injectSeqArtifact.mutate({
      projectId: project.id,
      taskId: owner.id,
      title: titles.image,
      png: solidPng(400, 200),
    });
    const tall = await client.e2e.injectSeqArtifact.mutate({
      projectId: project.id,
      taskId: owner.id,
      title: titles.tall,
      png: solidPng(200, 2000),
    });
    const file = await client.e2e.injectSeqArtifact.mutate({
      projectId: project.id,
      taskId: owner.id,
      title: titles.file,
    });
    expect([markdown.seq, image.seq, tall.seq, file.seq]).toEqual([1, 2, 3, 4]);
    Object.assign(ids, {
      markdown: markdown.artifactId,
      image: image.artifactId,
      tall: tall.artifactId,
      file: file.artifactId,
    });
    const host = await client.task.create.mutate({
      projectId: project.id,
      workflowId: workflow.id,
      slug: `art-host-${unique.slice(0, 8)}`,
      title: "Artifact links",
      content:
        `Notes: [the notes](unc://${slug}/artifact/1). ` +
        `Wide: [the wide shot](unc://${slug}/artifact/2). ` +
        `Tall: [the tall shot](unc://${slug}/artifact/3).`,
      requirePlanApproval: false,
      deliverable: "answer",
    });
    hostTaskId = host.id;
    await client.e2e.setTaskStatePreset.mutate({
      projectId: project.id,
      taskId: host.id,
      preset: "executing",
    });
  });

  test("header icons, copyable ref and arrow navigation through the owner's artifacts", async ({
    page,
  }) => {
    await openFromHost(page, "the notes");
    const view = dialog(page);
    await expect(view).toContainText(titles.markdown);
    await expect(view.getByRole("link", { name: "Open in new tab", exact: true })).toHaveAttribute(
      "href",
      `/api/artifact-file/${ids.markdown}`,
    );
    await expect(view.getByRole("link", { name: "Download", exact: true })).toHaveAttribute(
      "href",
      `/api/artifact-file/${ids.markdown}?download=1`,
    );
    await expect(view.getByRole("link", { name: "Download", exact: true })).toHaveAttribute(
      "download",
      /.+/,
    );
    await expect(view.getByText("Open in new tab", { exact: true })).toHaveCount(0);
    await expect(view.getByText(`unc://${slug}/artifact/1`, { exact: true })).toBeVisible();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await view.getByText(`unc://${slug}/artifact/1`, { exact: true }).hover();
    await view.getByRole("button", { name: "Copy ref" }).click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(`unc://${slug}/artifact/1`);

    const title = view.locator('[data-slot="dialog-title"]');
    await view.getByRole("link", { name: "Download", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(title).toContainText(titles.image);
    await page.keyboard.press("ArrowDown");
    await expect(title).toContainText(titles.tall);
    await page.keyboard.press("ArrowRight");
    await expect(title).toContainText(titles.file);
    await expect(view.getByRole("link", { name: "Open in new tab", exact: true })).toHaveCount(0);
    await expect(view.getByRole("link", { name: "Download", exact: true })).toHaveAttribute(
      "href",
      `/api/artifact-file/${ids.file}?download=1`,
    );
    // The newest artifact is the end: no wrap.
    await view.getByRole("link", { name: "Download", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(title).toContainText(titles.file);
    await page.keyboard.press("ArrowLeft");
    await expect(title).toContainText(titles.tall);
    await page.keyboard.press("ArrowUp");
    await expect(title).toContainText(titles.image);

    // Typing in the comment field keeps the arrows for the caret.
    await view.getByRole("textbox", { name: "General comment" }).click();
    await page.keyboard.press("ArrowLeft");
    await expect(title).toContainText(titles.image);

    // A fresh open starts from the linked artifact again.
    await view.getByRole("button", { name: "Close", exact: true }).click();
    await expect(view).toHaveCount(0);
    await page.getByRole("link", { name: "the notes", exact: true }).click();
    await expect(title).toContainText(titles.markdown);
  });

  test("text comments and a note reach the owner task's chat once", async ({ page }) => {
    await openFromHost(page, "the notes");
    const view = dialog(page);
    const paragraph = view.locator(".md-prose p", { hasText: "The total on the summary page" });
    await expect(paragraph).toBeVisible({ timeout: 10_000 });
    const box = await paragraph.boundingBox();
    if (!box) throw new Error("paragraph missing");
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 16 });
    await page.mouse.up();
    await view.getByTestId("plan-selection-comment").click();
    const regionInput = page.getByRole("textbox", { name: "What should change?" });
    await expect(regionInput).toBeFocused();
    await regionInput.fill("Recompute the total");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);
    // Unsent drafts keep the arrows from discarding them.
    await view.getByRole("link", { name: "Download", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    await expect(view).toContainText(titles.markdown);

    await view.getByRole("textbox", { name: "General comment" }).click();
    await page.keyboard.type("Otherwise fine");
    await view.getByTestId("artifact-comments-send").dblclick();
    await expect(view).toHaveCount(0, { timeout: 10_000 });

    // One event for the double click, anchored to the artifact and the quoted line.
    await expectOneOwnerMessage(
      page,
      new RegExp(
        `^${escapeRegExp(`Comments on [\`${titles.markdown}\`](unc://${slug}/artifact/1):`)}\\n` +
          "L3 `The total on the summary page[^`]*`: Recompute the total\\n" +
          "General: Otherwise fine\\n?$",
      ),
    );
  });

  test("Cmd/Ctrl+Enter saves a text comment; on the artifact it sends, never past an open card", async ({
    page,
  }) => {
    await openFromHost(page, "the notes");
    const view = dialog(page);
    const paragraph = view.locator(".md-prose p", { hasText: "The total on the summary page" });
    await expect(paragraph).toBeVisible({ timeout: 10_000 });
    const box = await paragraph.boundingBox();
    if (!box) throw new Error("paragraph missing");
    await page.mouse.move(box.x + 2, box.y + box.height / 2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 16 });
    await page.mouse.up();
    await view.getByTestId("plan-selection-comment").click();
    const regionInput = page.getByRole("textbox", { name: "What should change?" });
    await expect(regionInput).toBeFocused();
    await regionInput.fill("Recount the rows");
    const card = page.getByTestId("anchored-comment-popover");
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(card).toHaveCount(0);

    // An open card holds the shortcut, even with focus off its editor.
    await view.locator("[data-comment-rail-pin]").click();
    await expect(card).toHaveCount(1);
    await card.getByRole("button", { name: "Save", exact: true }).focus();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(card).toHaveCount(1);
    await expect(view).toBeVisible();
    await card.getByRole("button", { name: "Save", exact: true }).click();
    await expect(card).toHaveCount(0);

    // Closed, focus is back on the artifact and the shortcut sends.
    await expect(view.getByTestId("artifact-comments")).toBeFocused();
    await page.keyboard.press("ControlOrMeta+Enter");
    await expect(view).toHaveCount(0, { timeout: 10_000 });
    await expectOneOwnerMessage(
      page,
      new RegExp(
        `^${escapeRegExp(`Comments on [\`${titles.markdown}\`](unc://${slug}/artifact/1):`)}\\n` +
          "L3 `The total on the summary page[^`]*`: Recount the rows\\n?$",
      ),
    );
  });

  test("the artifact note sends with the Send-with shortcut under either preference", async ({
    page,
  }) => {
    const client = async () =>
      createTrpcClient(
        projectBaseURL(),
        (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
      );
    // Enter (the default) sends a note typed a moment ago, before it settles.
    await openFromHost(page, "the notes");
    let view = dialog(page);
    let note = view.getByRole("textbox", { name: "General comment" });
    await note.fill("Shortcut note under Enter");
    await note.press("Enter");
    await expect(view).toHaveCount(0, { timeout: 10_000 });
    await expectOneOwnerMessage(
      page,
      new RegExp(
        `^${escapeRegExp(`Comments on [\`${titles.markdown}\`](unc://${slug}/artifact/1):`)}\\n` +
          "General: Shortcut note under Enter\\n?$",
      ),
    );

    await (await client()).user.updateUiPrefs.mutate({ submitShortcut: "mod-enter" });
    try {
      await openFromHost(page, "the notes");
      view = dialog(page);
      note = view.getByRole("textbox", { name: "General comment" });
      await note.fill("Shortcut note under Cmd/Ctrl+Enter");
      await note.press("Enter");
      await expect(note.locator("p")).toHaveCount(2);
      await expect(view).toBeVisible();
      await note.press("ControlOrMeta+Enter");
      await expect(view).toHaveCount(0, { timeout: 10_000 });
      await expectOneOwnerMessage(
        page,
        new RegExp(
          `^${escapeRegExp(`Comments on [\`${titles.markdown}\`](unc://${slug}/artifact/1):`)}\\n` +
            "General: Shortcut note under Cmd/Ctrl\\+Enter\\n?$",
        ),
      );
    } finally {
      await (await client()).user.updateUiPrefs.mutate({ submitShortcut: "enter" });
    }
  });

  test("a pin's shortcut waits for an upload in flight elsewhere on the artifact", async ({
    page,
  }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });
    try {
      await openFromHost(page, "the wide shot");
      const view = dialog(page);
      const frame = view.getByTestId("artifact-image-frame");
      await expect(frame).toHaveAttribute("style", /width: 400px; height: 200px/, {
        timeout: 10_000,
      });
      // Open a pin first: no new pin opens while an upload is in flight.
      const box = await frame.boundingBox();
      if (!box) throw new Error("frame missing");
      await page.mouse.click(box.x + 100, box.y + 50);
      const card = page.getByTestId("anchored-comment-popover");
      const editor = card.getByRole("textbox", { name: "What should change?" });
      await expect(editor).toBeFocused();
      await editor.fill("Wait for the log");

      // The general note starts an upload while the pin is still open.
      const bar = view.getByTestId("comment-bar");
      const note = bar.getByRole("textbox", { name: "General comment" });
      await bar
        .locator("input[type='file']")
        .first()
        .setInputFiles({
          name: "held.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("held line"),
        });
      await expect(note.getByTestId("prose-upload-pending")).toBeVisible();
      await expect(card).toHaveCount(1);

      // The pin's shortcut neither saves nor closes it until the upload lands.
      await editor.focus();
      await editor.press("ControlOrMeta+Enter");
      await expect(card).toHaveCount(1);
      await expect(editor).toBeFocused();
      await expect(editor).toHaveText("Wait for the log");
      await expect(view).toBeVisible();

      release();
      await expect(note.locator('a[href^="upload://"]')).toBeVisible({ timeout: 15_000 });
      await editor.press("ControlOrMeta+Enter");
      await expect(card).toHaveCount(0);
      await expect(view.getByTestId("artifact-comment-pin")).toHaveCount(1);
    } finally {
      release();
      await page.unroute("**/api/upload");
    }
  });

  test("a text comment's shortcut waits for an upload in flight elsewhere on the artifact", async ({
    page,
  }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });
    try {
      await openFromHost(page, "the notes");
      const view = dialog(page);
      const paragraph = view.locator(".md-prose p", { hasText: "The total on the summary page" });
      await expect(paragraph).toBeVisible({ timeout: 10_000 });
      const box = await paragraph.boundingBox();
      if (!box) throw new Error("paragraph missing");
      await page.mouse.move(box.x + 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width - 2, box.y + box.height / 2, { steps: 16 });
      await page.mouse.up();
      await view.getByTestId("plan-selection-comment").click();
      const card = page.getByTestId("anchored-comment-popover");
      const editor = card.getByRole("textbox", { name: "What should change?" });
      await expect(editor).toBeFocused();
      await editor.fill("Recount after the log");

      // The general note starts an upload while the card is still open.
      const bar = view.getByTestId("comment-bar");
      const note = bar.getByRole("textbox", { name: "General comment" });
      await bar
        .locator("input[type='file']")
        .first()
        .setInputFiles({
          name: "held.txt",
          mimeType: "text/plain",
          buffer: Buffer.from("held line"),
        });
      await expect(note.getByTestId("prose-upload-pending")).toBeVisible();
      await expect(card).toHaveCount(1);

      // The card's shortcut neither saves nor closes it until the upload lands.
      await editor.focus();
      await editor.press("ControlOrMeta+Enter");
      await expect(card).toHaveCount(1);
      await expect(editor).toBeFocused();
      await expect(editor).toHaveText("Recount after the log");
      await expect(view).toBeVisible();

      release();
      await expect(note.locator('a[href^="upload://"]')).toBeVisible({ timeout: 15_000 });
      await editor.press("ControlOrMeta+Enter");
      await expect(card).toHaveCount(0);
      await expect(view.locator("[data-comment-rail-pin]")).toHaveCount(1);
    } finally {
      release();
      await page.unroute("**/api/upload");
    }
  });

  test("a screenshot pin is sent in image pixels; zoomed pans and pin clicks add nothing", async ({
    page,
  }) => {
    await openFromHost(page, "the wide shot");
    const view = dialog(page);
    const frame = view.getByTestId("artifact-image-frame");
    await expect(frame).toHaveAttribute("style", /width: 400px; height: 200px/, {
      timeout: 10_000,
    });
    const box = await frame.boundingBox();
    if (!box) throw new Error("frame missing");
    await page.mouse.click(box.x + 100, box.y + 50);
    await expect(view.getByTestId("artifact-comment-pin")).toHaveCount(1);
    const pinInput = page.getByRole("textbox", { name: "What should change?" });
    await expect(pinInput).toBeFocused();
    await pinInput.fill("Misaligned header");
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("anchored-comment-popover")).toHaveCount(0);
    const pins = view.getByTestId("artifact-comment-pin");
    await expect(pins).toHaveCount(1);

    // Zoomed in, a drag pans and a pin click opens its card: neither adds a pin.
    await view.getByRole("button", { name: "Zoom in" }).click();
    await view.getByRole("button", { name: "Zoom in" }).click();
    const zoomed = await frame.boundingBox();
    if (!zoomed) throw new Error("frame missing");
    await page.mouse.move(zoomed.x + zoomed.width / 2 + 40, zoomed.y + zoomed.height / 2 + 30);
    await page.mouse.down();
    await page.mouse.move(zoomed.x + zoomed.width / 2 + 90, zoomed.y + zoomed.height / 2 + 30, {
      steps: 8,
    });
    await page.mouse.up();
    await expect(pins).toHaveCount(1);
    await pins.first().click();
    await expect(page.getByTestId("anchored-comment-popover")).toBeVisible();
    await expect(pins).toHaveCount(1);
    await page.keyboard.press("Escape");

    // Revealing a pin zoomed out of view resets the zoom to the fit.
    for (let press = 0; press < 6; press++)
      await view.getByRole("button", { name: "Zoom in" }).click();
    // Each press re-lays the zoomed frame on a later frame: poll until the pin
    // has left the surface rather than reading one mid-zoom snapshot.
    const surface = frame.locator("xpath=ancestor::div[contains(@class,'overflow-clip')]");
    await expect
      .poll(async () => {
        const pinBox = await pins.first().boundingBox();
        const surfaceBox = await surface.boundingBox();
        if (!pinBox || !surfaceBox) return false;
        return pinBox.y + pinBox.height < surfaceBox.y || pinBox.x + pinBox.width < surfaceBox.x;
      })
      .toBe(true);
    await view.getByTestId("comment-list-trigger").click();
    await page.getByRole("button", { name: /Misaligned header/ }).click();
    await expect(view.getByText("100%", { exact: true })).toBeVisible();
    await expect(page.getByTestId("anchored-comment-popover")).toContainText("Misaligned header");

    // A pin by the bottom edge opens its card inside the image area.
    await expect.poll(async () => (await frame.boundingBox())?.height).toBe(200);
    const fitted = await frame.boundingBox();
    if (!fitted) throw new Error("frame missing");
    await page.mouse.click(fitted.x + 200, fitted.y + 196);
    await expect(pins).toHaveCount(2);
    await expect(pinInput).toBeFocused();
    const card = page.getByTestId("anchored-comment-popover");
    await expect
      .poll(async () => {
        const [cardBox, root] = await Promise.all([card.boundingBox(), surface.boundingBox()]);
        return Boolean(
          cardBox &&
          root &&
          cardBox.y >= root.y - 1 &&
          cardBox.y + cardBox.height <= root.y + root.height + 1,
        );
      })
      .toBe(true);
    // A blank pin's card closes without a draft.
    await page.keyboard.press("Escape");
    await expect(card).toHaveCount(0);

    await view.getByTestId("artifact-comments-send").click();
    await expect(view).toHaveCount(0, { timeout: 10_000 });
    await expectOneOwnerMessage(
      page,
      new RegExp(
        `^${escapeRegExp(`Comments on [\`${titles.image}\`](unc://${slug}/artifact/2):`)}\\n` +
          escapeRegExp("(100, 50) px: Misaligned header") +
          "\\n?$",
      ),
    );
  });

  test("previewing a draft upload from the shared viewer keeps the comments", async ({ page }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await gotoResolved(page, `${projectBaseURL()}/api/go/task/${ownerTaskId}`);
    await suppressToastPointerEvents(page);
    // The transcript chip opens the app-wide viewer, which replaces its artifact in place.
    await page.getByTestId(`transcript-artifact-${ids.markdown}`).click();
    const view = dialog(page);
    await expect(view.locator('[data-slot="dialog-title"]')).toContainText(titles.markdown, {
      timeout: 10_000,
    });
    const note = view.getByRole("textbox", { name: "General comment" });
    await note.click();
    await page.keyboard.type("See the attached log");
    await view
      .locator("input[type='file']")
      .first()
      .setInputFiles({
        name: "trace.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("trace line"),
      });
    const pill = note.locator('a[href^="upload://"]');
    await expect(pill).toBeVisible({ timeout: 10_000 });
    const uploadId = (await pill.getAttribute("href"))?.replace("upload://", "") ?? "";
    const [popup] = await Promise.all([page.waitForEvent("popup"), pill.click()]);
    expect(new URL(popup.url()).pathname).toBe(`/api/upload/${uploadId}`);
    await popup.close();
    await expect(view.locator('[data-slot="dialog-title"]')).toContainText(titles.markdown);
    await expect(note).toContainText("See the attached log");
    await expect(pill).toBeVisible();
  });

  test("a press on the image during a pin upload keeps that pin's editor", async ({ page }) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**/api/upload", async (route) => {
      await held;
      await route.continue();
    });
    await openFromHost(page, "the wide shot");
    const view = dialog(page);
    const frame = view.getByTestId("artifact-image-frame");
    await expect(frame).toHaveAttribute("style", /width: 400px; height: 200px/, {
      timeout: 10_000,
    });
    const box = await frame.boundingBox();
    if (!box) throw new Error("frame missing");
    await page.mouse.click(box.x + 100, box.y + 50);
    const editor = page.getByRole("textbox", { name: "What should change?" });
    await expect(editor).toBeFocused();
    await editor.pressSequentially("With a log ", { delay: 5 });
    await editor.evaluate((element) => {
      const data = new DataTransfer();
      data.items.add(new File(["held body"], "held.log", { type: "text/plain" }));
      element.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    });
    await expect(editor.getByTestId("prose-upload-pending")).toBeVisible();
    await expect(view.getByTestId("artifact-comments-send")).toBeDisabled();

    // Click an exposed pixel, not the comment card that overlays the image.
    const point = await frame.locator("img").evaluate((image) => {
      const { left, top, width, height } = image.getBoundingClientRect();
      for (const fx of [0.95, 0.05])
        for (const fy of [0.05, 0.95]) {
          const x = left + fx * width;
          const y = top + fy * height;
          if (document.elementFromPoint(x, y) === image) return { x, y };
        }
      return null;
    });
    if (!point) throw new Error("No exposed photo corner");
    await page.mouse.click(point.x, point.y);
    await expect(page.getByTestId("anchored-comment-popover")).toBeVisible();
    await expect(view.getByTestId("artifact-comment-pin")).toHaveCount(1);
    await expect(editor).toBeFocused();
    await expect(editor).toContainText("With a log");

    await view.getByRole("button", { name: "Close", exact: true }).click();
    await expect(view).toBeVisible();
    await expect(editor).toContainText("With a log");
    await expect(view.getByTestId("artifact-comments-send")).toBeDisabled();

    release();
    await expect(editor.locator('a.md-ref[data-ref-kind="upload"]')).toHaveCount(1, {
      timeout: 15_000,
    });
    await page.unroute("**/api/upload");
  });

  test("a tall screenshot fits inside the viewer at zoom 1", async ({ page }) => {
    await openFromHost(page, "the tall shot");
    const view = dialog(page);
    const frame = view.getByTestId("artifact-image-frame");
    await expect(frame.locator("img")).toBeVisible({ timeout: 10_000 });
    const root = frame.locator("xpath=ancestor::div[contains(@class,'overflow-clip')]");
    await expect
      .poll(async () => {
        const [inner, outer] = await Promise.all([frame.boundingBox(), root.boundingBox()]);
        return Boolean(
          inner &&
          outer &&
          inner.height > 0 &&
          inner.y >= outer.y - 1 &&
          inner.y + inner.height <= outer.y + outer.height + 1,
        );
      })
      .toBe(true);
  });

  // Runs last: it adds the owner's newest artifact.
  test("a Markdown artifact's expanded diagram keeps its arrows and comments through the artifact", async ({
    page,
  }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    const flow = await client.e2e.injectSeqArtifact.mutate({
      projectId,
      taskId: ownerTaskId,
      title: "Paging flow",
      transcript: true,
      markdown: "# Flow\n\n```mermaid\nflowchart LR\n  A[Alpha]\n  B[Beta]\n  A --> B\n```",
    });
    await gotoResolved(page, `${origin}/api/go/task/${ownerTaskId}`);
    await suppressToastPointerEvents(page);
    await page.getByTestId(`transcript-artifact-${flow.artifactId}`).click();
    const view = page.locator('[data-slot="dialog-content"]:not([data-testid="diagram-dialog"])');
    const title = view.locator('[data-slot="dialog-title"]');
    await expect(title).toContainText("Paging flow", { timeout: 10_000 });

    // Arrows inside the diagram dialog stay there: the artifact does not step
    // to the older one under it.
    const expanded = await openDiagramDialog(page, view);
    await expanded.getByRole("button", { name: "Zoom in", exact: true }).focus();
    await page.keyboard.press("ArrowLeft");
    await expect(expanded).toBeVisible();
    await expect(title).toContainText("Paging flow");

    await selectDiagramLabel(expanded.getByTestId("diagram-dialog-canvas"), "Beta");
    await expanded.getByTestId("diagram-selection-comment").click({ timeout: 10_000 });
    const editor = expanded.getByRole("textbox", { name: "What should change?" });
    await expect(editor).toBeFocused({ timeout: 10_000 });
    await editor.fill("Name the second step.");
    await editor.press("Escape");
    await expect(expanded.getByTestId("anchored-comment-popover")).toHaveCount(0);
    await expanded.getByRole("button", { name: "Close", exact: true }).click();
    await expect(expanded).toHaveCount(0);
    await expect(view.getByRole("button", { name: "1 comment", exact: true })).toBeVisible();
    await expect(title).toContainText("Paging flow");
  });

  test("a streamed reply's expanded diagram stays open through the next chunk and the final message, and pans by touch", async ({
    browser,
  }) => {
    const origin = projectBaseURL();
    const context = await browser.newContext({
      baseURL: origin,
      hasTouch: true,
      isMobile: true,
      viewport: { width: 390, height: 844 },
    });
    const page = await context.newPage();
    try {
      await loginViaApi(page, seed);
      const cookies = await context.cookies();
      const client = createTrpcClient(
        origin,
        cookies.map((c) => `${c.name}=${c.value}`).join("; "),
      );
      const responseId = Date.now() % 1_000_000_000;
      const prose =
        "Streamed flow:\n\n```mermaid\nflowchart TD\n  A[Alpha]\n  B[Beta]\n  A --> B\n```\n";
      const ending = "\nThat is the whole flow.";
      const stream = (delta: string) =>
        client.e2e.injectAgentResponseDelta.mutate({
          projectId,
          taskId: ownerTaskId,
          responseId,
          delta,
        });
      await stream(prose);
      await gotoResolved(page, `${origin}/api/go/task/${ownerTaskId}`);
      const reply = page.locator(".milkdown-wrap", { hasText: "Streamed flow:" });
      const dialog = await openDiagramDialog(page, reply);
      const canvas = dialog.getByTestId("diagram-dialog-canvas");

      // The next chunk of the same reply re-renders its prose and the block's
      // controls; the dialog is not theirs to close.
      await stream(ending);
      await expect(reply).toContainText("That is the whole flow.", { timeout: 10_000 });
      await expect(dialog).toBeVisible();
      await expect(canvas.locator(":scope > svg")).toBeVisible();

      // Zoomed, a vertical finger drag from blank canvas pans the whole way.
      await dialog.getByRole("button", { name: "Zoom in", exact: true }).click();
      await expect(dialog.getByText("125%", { exact: true })).toBeVisible();
      const settled = () =>
        expect
          .poll(() => dialog.evaluate((element) => element.getAnimations({ subtree: true }).length))
          .toBe(0);
      await settled();
      // The zoomed surface claims touch: left to the browser, a vertical drag
      // is a page scroll and cancels the pan after its first move.
      const surface = canvas.locator("xpath=../..");
      await expect
        .poll(() => surface.evaluate((element) => getComputedStyle(element).touchAction))
        .toBe("none");
      const frame = await surface.boundingBox();
      const before = await canvas.boundingBox();
      if (!frame || !before) throw new Error("diagram surface has no box");
      const finger = await touch(page);
      try {
        const start = { x: frame.x + 12, y: frame.y + 12 };
        await finger.start(start);
        await finger.moveTo({ x: start.x, y: start.y + 150 }, 5);
        await finger.end();
      } finally {
        await finger.dispose();
      }
      await settled();
      const after = await canvas.boundingBox();
      if (!after) throw new Error("diagram canvas has no box");
      expect(after.y - before.y).toBeCloseTo(150, -1);
      expect(after.x - before.x).toBeCloseTo(0, -1);

      // The final message supersedes the streamed preview and replaces its
      // row; the dialog, its zoom and its pan stay.
      await client.e2e.injectChatMessage.mutate({
        projectId,
        taskId: ownerTaskId,
        kind: "agent",
        text: prose + ending,
        responseId,
      });
      await expect(reply).not.toHaveClass(/animate-pulse/, { timeout: 10_000 });
      await expect(reply).toHaveCount(1);
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText("125%", { exact: true })).toBeVisible();
      expect(await canvas.boundingBox()).toEqual(after);
    } finally {
      await context.close();
    }
  });

  test("a streamed reply's expanded diagram belongs to the page it opened on", async ({ page }) => {
    const origin = projectBaseURL();
    await loginViaApi(page, seed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(origin, cookies.map((c) => `${c.name}=${c.value}`).join("; "));
    await client.e2e.injectAgentResponseDelta.mutate({
      projectId,
      taskId: ownerTaskId,
      responseId: Date.now() % 1_000_000_000,
      delta: "Paged flow:\n\n```mermaid\nflowchart TD\n  A[Alpha]\n  B[Beta]\n  A --> B\n```\n",
    });
    await gotoResolved(page, `${origin}/api/go/task/${hostTaskId}`);
    const hostUrl = page.url();
    await page.getByTestId(`sidebar-task-link-${ownerTaskId}`).click();
    const reply = page.locator(".milkdown-wrap", { hasText: "Paged flow:" });
    const dialog = await openDiagramDialog(page, reply);
    await dialog.getByRole("button", { name: "Maximize", exact: true }).click();
    await expect(dialog.getByRole("button", { name: "Restore", exact: true })).toBeVisible();

    // Back is a new page: the viewer closes with the page it opened on.
    await page.goBack();
    await expect(page).toHaveURL(hostUrl);
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId(`sidebar-task-link-${ownerTaskId}`)).toBeVisible();

    // And forgets it: expanded again, it starts at its default size.
    await page.goForward();
    const reopened = await openDiagramDialog(page, reply);
    await expect(reopened.getByRole("button", { name: "Maximize", exact: true })).toBeVisible();
  });
});
