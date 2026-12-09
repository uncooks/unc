import { expect, test, type Page, type Request } from "@playwright/test";
import type { JsonValue } from "@/lib/json-value";
import { approvePlan, openPlanReview } from "./helpers/behavioral-review";

test("Plan review reopens after its automatic panel yields to coordinator work", async ({
  page,
}) => {
  await page.setContent(`
    <div id="plan-controls">
      <button data-testid="plan-approve-full-primary">Approve</button>
      <button aria-label="Collapse" onclick="collapsePlan()">Collapse</button>
    </div>
    <button data-testid="plan-review-open-primary" hidden onclick="
      this.hidden = true;
      document.querySelector('#plan-controls').hidden = false;
      document.body.dataset.reopened = 'true';
    ">Review plan</button>
    <script>
      function collapsePlan() {
        document.querySelector('#plan-controls').hidden = true;
        document.querySelector('[data-testid=plan-review-open-primary]').hidden = false;
      }
    </script>
  `);
  const approve = page.getByTestId("plan-approve-full-primary");
  // The initial readiness assertion completes; yield before the Collapse click.
  let observations = 0;
  await page.addLocatorHandler(
    approve,
    async () => {
      observations += 1;
      if (observations !== 2) return;
      await page.locator("#plan-controls").evaluate((panel) => {
        panel.setAttribute("hidden", "");
      });
      await page.getByTestId("plan-review-open-primary").evaluate((button) => {
        button.removeAttribute("hidden");
      });
      await page.locator("body").evaluate((body) => {
        body.dataset.yielded = "true";
      });
    },
    { noWaitAfter: true },
  );

  await openPlanReview(page);

  await expect(approve).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-yielded", "true");
  await expect(page.locator("body")).toHaveAttribute("data-reopened", "true");
});

test("Plan approval reopens a panel that yields immediately before the click", async ({ page }) => {
  page.setDefaultTimeout(5_000);
  await page.setContent(`
    <template>
      <button data-testid="plan-approve-full-primary" onclick="
        document.body.dataset.approvals = String(Number(document.body.dataset.approvals || 0) + 1);
        this.remove();
      ">Approve</button>
      <button aria-label="Collapse" onclick="collapsePlan()">Collapse</button>
    </template>
    <div id="plan-controls"></div>
    <button data-testid="plan-review-open-primary" hidden onclick="
      this.hidden = true;
      document.querySelector('#plan-controls').replaceChildren(
        document.querySelector('template').content.cloneNode(true)
      );
      document.body.dataset.reopens = String(Number(document.body.dataset.reopens || 0) + 1);
    ">Review plan</button>
    <script>
      function collapsePlan() {
        document.querySelector('#plan-controls').replaceChildren();
        document.querySelector('[data-testid=plan-review-open-primary]').hidden = false;
      }
      document.querySelector('#plan-controls').replaceChildren(
        document.querySelector('template').content.cloneNode(true)
      );
    </script>
  `);
  const approve = page.getByTestId("plan-approve-full-primary");
  let manualObservations = 0;
  let yielded = false;
  await page.addLocatorHandler(
    approve,
    async () => {
      if (yielded || !(await page.locator("body").getAttribute("data-reopens"))) return;
      manualObservations += 1;
      // After manual opening: visible, enabled, then the approval click.
      if (manualObservations !== 3) return;
      yielded = true;
      await page.locator("#plan-controls").evaluate((panel) => {
        panel.replaceChildren();
      });
      await page.getByTestId("plan-review-open-primary").evaluate((button) => {
        button.removeAttribute("hidden");
      });
    },
    { noWaitAfter: true },
  );

  await approvePlan(page);

  expect(yielded).toBe(true);
  await expect(page.locator("body")).toHaveAttribute("data-reopens", "2");
  await expect(page.locator("body")).toHaveAttribute("data-approvals", "1");
});

const expectedPlan = {
  projectId: "project-current",
  taskId: "task-current",
  planId: "plan-current",
};

function approvalInput(commandId: string, identity = expectedPlan) {
  return {
    projectId: identity.projectId,
    taskId: identity.taskId,
    action: { kind: "approve_plan", ownerKind: "plan", ownerId: identity.planId },
    commandId,
  };
}

function persistedApproval(commandId: string) {
  return {
    result: {
      data: {
        json: {
          ok: true,
          commandOutcome: {
            kind: "approvePlan",
            commandId,
            state: "accepted",
            committedVersion: 29,
          },
        },
      },
    },
  };
}

async function approvalFixture(
  page: Page,
  options: {
    batch?: boolean;
    prefix?: "unrelated" | "wrong-owner" | "wrong-project" | "wrong-task";
  } = {},
) {
  const batch = options.batch ?? true;
  const entered = Promise.withResolvers<undefined>();
  const reply = Promise.withResolvers<{ status: number; body: JsonValue }>();
  const requests: Request[] = [];
  const other = approvalInput("other-command", {
    projectId: options.prefix === "wrong-project" ? "project-other" : expectedPlan.projectId,
    taskId: options.prefix === "wrong-task" ? "task-other" : expectedPlan.taskId,
    planId: options.prefix === "wrong-owner" ? "plan-other" : expectedPlan.planId,
  });
  const prefix = options.prefix ?? "unrelated";
  const path = batch
    ? `/api/trpc/${prefix === "unrelated" ? "task.commentOnPlan" : "task.approvePlan"},task.approvePlan?batch=1`
    : "/api/trpc/task.approvePlan";
  const input = batch
    ? { "0": { json: other }, "1": { json: approvalInput("expected-command") } }
    : { json: approvalInput("expected-command") };
  await page.route("http://plan-approval.fixture/**", async (route) => {
    if (route.request().isNavigationRequest()) {
      await route.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" });
      return;
    }
    requests.push(route.request());
    entered.resolve(undefined);
    const response = await reply.promise;
    await route.fulfill({ status: response.status, json: response.body });
  });
  await page.goto("http://plan-approval.fixture/");
  await page.setContent(`
    <div data-plan-owner-id="plan-stale">
      <button data-testid="plan-approve-full-primary" onclick="
        document.body.dataset.staleClicks = String(Number(document.body.dataset.staleClicks || 0) + 1);
      ">Approve stale Plan</button>
    </div>
    <div id="current-plan" data-plan-owner-id="plan-current" hidden>
      <button aria-label="Collapse" onclick="
        document.querySelector('#current-plan').hidden = true;
        document.querySelector('[data-testid=plan-review-open-primary]').hidden = false;
      ">Collapse</button>
      <button data-testid="plan-approve-full-primary" onclick="
        document.body.dataset.currentClicks = String(Number(document.body.dataset.currentClicks || 0) + 1);
        sendApproval();
      ">Approve current Plan</button>
    </div>
    <button data-testid="plan-review-open-primary" hidden onclick="
      this.hidden = true;
      document.querySelector('#current-plan').hidden = false;
      document.body.dataset.manualReview = 'true';
    ">Review plan</button>
    <script>
      function sendApproval() {
        fetch(${JSON.stringify(path)}, {
          method: 'POST',
          headers: {'Content-Type': 'application/json'},
          body: JSON.stringify(${JSON.stringify(input)})
        }).catch(() => {});
      }
    </script>
  `);
  const reveal = () =>
    page.locator("#current-plan").evaluate((panel) => {
      panel.removeAttribute("hidden");
    });
  const response = (target: JsonValue) =>
    batch ? [persistedApproval("other-command"), target] : target;
  return { entered, reply, requests, reveal, response };
}

test("Plan approval waits for the rendered current owner and persisted response", async ({
  page,
}) => {
  const fixture = await approvalFixture(page);
  let finished = false;
  const approval = approvePlan(page, expectedPlan);
  const observed = approval.then(
    () => {
      finished = true;
    },
    () => {
      finished = true;
    },
  );
  // The stale control remains visible alongside the replacement owner.
  await expect(page.getByRole("button", { name: "Approve stale Plan" })).toBeEnabled();
  await fixture.reveal();
  await fixture.entered.promise;
  expect(finished).toBe(false);
  await expect(page.locator("body")).not.toHaveAttribute("data-stale-clicks");
  await expect(page.locator("body")).toHaveAttribute("data-current-clicks", "1");
  await expect(page.locator("body")).toHaveAttribute("data-manual-review", "true");
  fixture.reply.resolve({
    status: 200,
    body: fixture.response(persistedApproval("expected-command")),
  });
  await approval;
  await observed;
  expect(fixture.requests).toHaveLength(1);
  await expect(page.locator("body")).not.toHaveAttribute("data-stale-clicks");
});

for (const prefix of ["wrong-owner", "wrong-project", "wrong-task"] as const) {
  test(`Plan approval correlates batch index despite ${prefix} success`, async ({ page }) => {
    const fixture = await approvalFixture(page, { prefix });
    const approval = approvePlan(page, expectedPlan);
    const rejected = expect(approval).rejects.toThrow("Plan approval was not persisted");
    await fixture.reveal();
    await fixture.entered.promise;
    // An unrelated accepted item cannot conceal the exact target's refusal.
    fixture.reply.resolve({
      status: 200,
      body: fixture.response({ error: { json: { message: "Plan owner is no longer current" } } }),
    });
    await rejected;
    expect(fixture.requests).toHaveLength(1);
    await expect(page.locator("body")).toHaveAttribute("data-current-clicks", "1");
    await expect(page.locator("body")).not.toHaveAttribute("data-stale-clicks");
  });
}

test("Plan approval rejects a mismatched persisted command without another click", async ({
  page,
}) => {
  const fixture = await approvalFixture(page);
  const rejected = expect(approvePlan(page, expectedPlan)).rejects.toThrow(
    "Persisted Plan approval command",
  );
  await fixture.reveal();
  await fixture.entered.promise;
  fixture.reply.resolve({
    status: 200,
    body: fixture.response(persistedApproval("wrong-command")),
  });
  await rejected;
  expect(fixture.requests).toHaveLength(1);
  await expect(page.locator("body")).toHaveAttribute("data-current-clicks", "1");
});

test("Plan approval rejects a failed HTTP response without another click", async ({ page }) => {
  const fixture = await approvalFixture(page);
  const rejected = expect(approvePlan(page, expectedPlan)).rejects.toThrow(
    "Plan approval HTTP response",
  );
  await fixture.reveal();
  await fixture.entered.promise;
  fixture.reply.resolve({
    status: 409,
    body: fixture.response(persistedApproval("expected-command")),
  });
  await rejected;
  expect(fixture.requests).toHaveLength(1);
  await expect(page.locator("body")).toHaveAttribute("data-current-clicks", "1");
});

test("Plan approval observes the nonbatched SuperJSON transport", async ({ page }) => {
  const fixture = await approvalFixture(page, { batch: false });
  const approval = approvePlan(page, expectedPlan);
  await fixture.reveal();
  await fixture.entered.promise;
  fixture.reply.resolve({
    status: 200,
    body: fixture.response(persistedApproval("expected-command")),
  });
  await approval;
  expect(fixture.requests).toHaveLength(1);
  await expect(page.locator("body")).toHaveAttribute("data-current-clicks", "1");
  await expect(page.locator("body")).not.toHaveAttribute("data-stale-clicks");
});
