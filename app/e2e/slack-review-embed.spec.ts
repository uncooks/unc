import { dmCanvasPublicationJourney } from "./helpers/slack-private-canvas";
import {
  SlackCanvasPublicationHarness,
  selectPublication,
  expectPublicationFitsMobile,
} from "./helpers/slack-canvas-publication";
import { randomBytes } from "node:crypto";
import { signInThroughForm } from "./helpers/login";
import { cspViolations, inlineNonces, recordCspViolations } from "./helpers/embed-csp";
import { expect, test, type APIResponse, type Page, type Response } from "@playwright/test";
import { isTRPCClientError } from "@trpc/client";
import {
  SLACK_EMBED_NOT_FOUND_COPY,
  SLACK_REVIEW_EXPIRED_COPY,
} from "@/components/slack-review-embed-message";
import { GENERAL_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import {
  e2eOrigin as origin,
  screenshotPath,
  SLACK_RESULT_UI_TIMEOUT as UI_TIMEOUT,
  SlackResultTaskHarness,
  type SendInputCommand,
} from "./helpers/slack-result-task";
import { routeOnce, unroute } from "./helpers/routes";

const HUMAN = "U0EMBEDREVIEWMEMBER";
const HOSTILE_BODY = [
  "# Slack Result",
  "",
  "The coordinator wrote a plan.",
  "",
  '<script>window.__embedPwned = "script"</script>',
  "",
  '<img src="x" onerror="window.__embedPwned = \'img\'">',
  "",
  ...Array.from({ length: 60 }, (_, index) => `Step ${String(index + 1)}: page the on-call.`),
].join("\n");
const FEEDBACK = "Tighten the plan before it goes out.";
const TWO_DOCS = ["Deploy runbook", "Rollback runbook"] as const;

declare global {
  interface Window {
    __embedPwned?: string;
    __embedInjected?: number;
  }
}

type Headers = Record<string, string>;

function headersOf(response: Response | APIResponse | null): Headers {
  if (!response) throw new Error("Navigation returned no response");
  return response.headers();
}

/** The embed's hardening headers; returns the CSP nonce. */
function expectEmbedHeaders(headers: Headers): string {
  const csp = headers["content-security-policy"] ?? "";
  const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
  expect(nonce, csp).toBeTruthy();
  const directives = new Map(
    csp.split(";").map((directive) => {
      const [name = "", ...values] = directive.trim().split(/\s+/);
      return [name, values] as const;
    }),
  );
  expect(directives.get("default-src")).toEqual(["'none'"]);
  expect(directives.get("script-src")).toEqual([`'nonce-${nonce ?? ""}'`, "'strict-dynamic'"]);
  expect(directives.get("style-src")).toEqual(["'self'", `'nonce-${nonce ?? ""}'`]);
  expect(directives.get("connect-src")).toEqual(["'self'"]);
  expect(directives.get("frame-ancestors")).toEqual([
    "https://*.slack.com",
    "https://*.slack-gov.com",
    "https://*.slack-mcps.com",
    "https://slack-mcps-host.com",
  ]);
  expect(csp).not.toContain("unsafe-eval");
  expect(headers["cache-control"]).toContain("no-store");
  expect(headers["referrer-policy"]).toBe("no-referrer");
  expect(headers["x-content-type-options"]).toBe("nosniff");
  expect(headers["x-robots-tag"]).toBe("noindex");
  return nonce ?? "";
}

/** The embed 404: status, embed headers, the bare message, no app shell, no redirect. */
async function expectBareNotFound(page: Page, path: string, response: Response | null) {
  expect(response?.status(), path).toBe(404);
  expectEmbedHeaders(headersOf(response));
  expect(new URL(page.url()).pathname, path).toMatch(/^\/embed(?:\/|$)/);
  await expect(page.getByTestId("slack-review-message")).toHaveText(SLACK_EMBED_NOT_FOUND_COPY);
  await expect(page.locator("[data-chat-verbose]")).toHaveCount(0);
}

test.describe("Slack review embed", () => {
  test.describe.configure({ mode: "serial", timeout: 180_000 });

  const harness = new SlackResultTaskHarness({
    slug: "slack-embed",
    signingSecret: "e2e-slack-review-embed-signing-secret",
    team: "T0EMBEDREVIEW",
    channel: "C0EMBEDREVIEW",
    bot: "U0EMBEDREVIEWBOT",
    human: HUMAN,
    appId: "A0EMBEDREVIEW",
    pidBase: 5850,
  });
  const canvas = new SlackCanvasPublicationHarness(harness);
  let taskId = "";
  let coordinatorAgentId = "";
  let publishedPath = "";
  let publishedDocumentId = "";
  let publishedDocumentTitle = "";
  let publishedRequestId = "";

  test.afterAll(async () => {
    await harness.close();
  });

  async function mint(forTask = taskId): Promise<string> {
    const minted = await harness.client.e2e.mintSlackReviewCapability.mutate({
      projectId: harness.projectId,
      integrationId: harness.projectIntegrationId,
      taskId: forTask,
      slackUserId: HUMAN,
    });
    if (minted.kind !== "minted") throw new Error(`Capability not minted: ${minted.kind}`);
    expect(minted.path).toMatch(/^\/embed\/slack\/result\/[^/]+$/);
    return minted.path;
  }

  test("setup connects a Slack workspace with a mapped member", async ({ page, request }) => {
    await harness.setup(page, request);
  });

  test("A document line expands to its body, and Request changes sends the note to the coordinator", async ({
    page,
    request,
  }) => {
    const threadTs = "1920000000.000100";
    taskId = await harness.postSignedTask(request, {
      eventId: "Ev-review-embed",
      threadTs,
      eventTs: "1920000000.000200",
      text: "Write the on-call plan.",
    });
    const task = await harness.createAndSubmitDocument(
      taskId,
      "The on-call plan is ready for review.",
      threadTs,
      { body: HOSTILE_BODY },
    );
    coordinatorAgentId = task.coordinatorAgentId;
    const path = await mint();

    // The page has no session: this browser context never logged in.
    expect(await page.context().cookies()).toEqual([]);
    await recordCspViolations(page);
    await page.setViewportSize({ width: 600, height: 900 });
    const response = await page.goto(`${origin()}${path}`);
    expect(response?.status()).toBe(200);
    const nonce = expectEmbedHeaders(headersOf(response));
    const expectNonced = async () => {
      const tagged = await inlineNonces(page);
      expect(tagged.length).toBeGreaterThan(0);
      for (const element of tagged) expect(element).toEqual({ tag: element.tag, nonce });
    };

    const status = page.getByTestId("slack-review-status");
    await expect(status).toHaveAttribute("data-status", /^(submitted|ready_for_review)$/, {
      timeout: UI_TIMEOUT,
    });
    // The document is a Result line, collapsed, like the web card's.
    const item = page.getByTestId("slack-review-item");
    await expect(item).toHaveCount(1);
    await expect(item).toContainText(`Slack Result document ${String(task.number)}`);
    const toggle = item.getByTestId("slack-review-item-toggle");
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(item.getByTestId("slack-review-document-changes")).toHaveCount(0);
    await expectNonced();
    await page.screenshot({
      path: screenshotPath("e2465-review-embed-collapsed-600.png"),
      animations: "disabled",
    });

    // A new document expands to its whole body, rendered.
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "true");
    const body = item.getByTestId("slack-review-document-body");
    await expect(body.getByRole("heading", { name: "Slack Result" })).toBeVisible();
    await expect(body).toContainText("The coordinator wrote a plan.");
    await expect(body).toContainText("Step 60: page the on-call.");
    // Document markup is text: it shows as written and never runs.
    await expect(body).toContainText('<script>window.__embedPwned = "script"</script>');
    await expect(body).toContainText("onerror=");
    await expect(item.locator("img")).toHaveCount(0);
    expect(await page.evaluate(() => window.__embedPwned)).toBeUndefined();
    await expect(item).not.toContainText("Comment on");
    await expectNonced();
    await expect
      .poll(() => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
      .toBe(true);
    await page.screenshot({
      path: screenshotPath("e2465-review-embed-new-document-600.png"),
      animations: "disabled",
    });

    await expect(page.getByTestId("slack-review-publish-primary")).toHaveText("Publish");
    await page.getByTestId("slack-review-publish-chevron").click();
    await expect(page.getByTestId("slack-review-accept-library")).toHaveText(
      "Accept (library only)",
    );
    await page.keyboard.press("Escape");

    // Request changes takes a note, and nothing without one.
    await page.getByTestId("slack-review-reject").click();
    const rejectPanel = page.getByTestId("slack-review-reject-panel");
    const send = page.getByTestId("slack-review-reject-send");
    await expect(send).toBeDisabled();
    await rejectPanel.getByLabel("What needs to change").fill("   ");
    await expect(send).toBeDisabled();
    await rejectPanel.getByLabel("What needs to change").fill(FEEDBACK);
    await expect(send).toBeEnabled();

    // The view GET right after the decision fails once. The page shows the
    // decided state anyway, says the refresh failed, and retries on its own.
    let failViewOnce = true;
    await page.route(
      (url) => url.pathname === "/api/embed/slack/result",
      async (route) => {
        if (failViewOnce && route.request().method() === "GET") {
          failViewOnce = false;
          await route.abort("failed");
          return;
        }
        await route.continue();
      },
    );
    const baseline = harness.runtime.commands().length;
    await page.getByTestId("slack-review-reject-send").click();
    await expect(status).toHaveAttribute("data-status", "changes_requested", {
      timeout: UI_TIMEOUT,
    });
    await expect(status).toHaveText("Changes requested");
    await expect(page.getByTestId("slack-review-actions")).toHaveCount(0);
    await expect(page.getByTestId("slack-review-refresh-failed")).toBeVisible();
    await expect(page.getByTestId("slack-review-refresh-retry")).toHaveText("Retry");
    await expect(page.getByTestId("slack-review-outcome")).toHaveText(
      /^Rejected by .+, feedback sent$/,
      { timeout: UI_TIMEOUT },
    );
    await expect(page.getByTestId("slack-review-refresh-failed")).toHaveCount(0);
    expect(failViewOnce).toBe(false);
    await expect(page.getByTestId("slack-review-actions")).toHaveCount(0);

    const feedback = await harness.runtime.waitForCommand(
      (command): command is SendInputCommand =>
        command.type === "SendInput" && command.agentId === coordinatorAgentId,
      { after: baseline, timeoutMs: UI_TIMEOUT },
    );
    expect(feedback.text).toContain(`Additional feedback:\n\n${FEEDBACK}`);
    await harness.deliver(feedback);

    // Every inline script and style the page loaded carries the request nonce,
    // and nothing tripped the policy during the whole review.
    await expectNonced();
    expect(await cspViolations(page)).toEqual([]);
    expect(await page.evaluate(() => window.__embedPwned)).toBeUndefined();
  });

  test("Publish on the next attempt puts the document in the Library", async ({ page }) => {
    const task = await harness.createAndSubmitDocument(
      taskId,
      "The on-call plan names the rotation now.",
      "1920000000.000100",
      { attempt: 2, body: "# Slack Result\n\nThe primary rotation pages first.\n" },
    );
    const submitted = await harness.cardState(taskId);
    const documentId = submitted.items.find(
      (item) => item.attemptId === task.attemptId && item.role === "primary",
    )?.documentId;
    if (!documentId) throw new Error(`Proposal item has no document: ${JSON.stringify(submitted)}`);
    publishedDocumentId = documentId;
    publishedDocumentTitle = `Slack Result document ${String(task.number)}, attempt 2`;
    publishedPath = await mint();

    await recordCspViolations(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    const response = await page.goto(`${origin()}${publishedPath}`);
    expectEmbedHeaders(headersOf(response));
    const status = page.getByTestId("slack-review-status");
    await expect(status).toHaveAttribute("data-status", /^(submitted|ready_for_review)$/, {
      timeout: UI_TIMEOUT,
    });
    // The resubmission carries attempt 1's still-pending proposal, so the
    // attempt lists both documents and the assertions target the new one.
    const items = page.getByTestId("slack-review-item");
    const itemTitled = (title: string) =>
      items.filter({ has: page.getByText(title, { exact: true }) });
    const latest = itemTitled(`Slack Result document ${String(task.number)}, attempt 2`);
    await expect(items).toHaveCount(2);
    await expect(itemTitled(`Slack Result document ${String(task.number)}`)).toBeVisible();
    await latest.getByTestId("slack-review-item-toggle").click();
    await expect(latest.getByTestId("slack-review-document-body")).toContainText(
      "The primary rotation pages first.",
    );
    await page.screenshot({
      path: screenshotPath("e956-review-embed-1280.png"),
      animations: "disabled",
    });

    await page.setViewportSize({ width: 390, height: 844 });
    await routeOnce(page, "**/api/embed/slack/result/publication", (route) =>
      route.abort("failed"),
    );
    await page.getByTestId("slack-review-publish-primary").click();
    const confirmation = page.getByTestId("result-publication-confirmation");
    await expect(confirmation.getByRole("alert")).toHaveCount(1);
    await expect(confirmation.getByRole("alert")).toContainText("Couldn't load destinations: ");
    await expect(confirmation.getByTestId("result-publication-prepare-retry")).toHaveText("Retry");
    await page.screenshot({
      path: screenshotPath("canvas-embed-retry-390.png"),
      animations: "disabled",
    });
    await confirmation.getByTestId("result-publication-prepare-retry").click();
    const choice = await selectPublication(
      page.locator("body"),
      publishedDocumentTitle,
      harness.workspace.channel,
    );
    await expectPublicationFitsMobile(page, choice.form);
    await page.screenshot({
      path: screenshotPath("canvas-embed-confirm-390.png"),
      animations: "disabled",
    });
    publishedRequestId = choice.requestId;
    expect(
      (await harness.cardState(taskId)).attempts.find((row) => row.id === task.attemptId)?.state,
    ).toBe("submitted");
    expect((await canvas.mirror(taskId, documentId)).fakeSlack.canvasGrantCount).toBe(0);
    await choice.form.getByTestId("result-publication-confirm").click();
    await expect(status).toHaveAttribute("data-status", "accepted", { timeout: UI_TIMEOUT });
    await expect(status).toHaveText("Accepted");
    await expect(page.getByTestId("slack-review-actions")).toHaveCount(0);
    await harness.runtime.sendSignal({
      type: "AgentExited",
      agentId: task.coordinatorAgentId,
      exitCode: 0,
      signal: null,
      exitReason: "stopped",
    });

    const library = await harness.client.document.list.query({
      projectId: harness.projectId,
      placement: "library",
    });
    expect(library.items.find((item) => item.id === documentId)).toMatchObject({
      placement: "library",
    });

    expect(await cspViolations(page)).toEqual([]);
  });

  test("Two documents expand on their own, and the decided header stays one line", async ({
    page,
    request,
  }) => {
    // Accepted checkpoints retain their queue slot until the member finishes the conversation.
    await harness.closeConversation(page, taskId);
    const threadTs = "1920000300.000100";
    const ownTask = await harness.postSignedTask(request, {
      eventId: "Ev-review-embed-two-docs",
      threadTs,
      eventTs: "1920000300.000200",
      text: "Write the deploy and rollback runbooks.",
    });
    const { mcp, coordinatorAgentId: coordinator } = await harness.coordinatorMcp(ownTask);
    const runbook = (name: string) =>
      [
        `# ${name}`,
        "",
        ...Array.from({ length: 40 }, (_, index) => `${name} step ${String(index + 1)}.`),
      ].join("\n");
    const refs: string[] = [];
    for (const title of TWO_DOCS) {
      const created = await mcp.callToolJson<{ result_ref: string }>("create_document", {
        title,
        kind: GENERAL_DOCUMENT_KIND_NAME,
        body: runbook(title),
        rationale: "Two documents for the embed's per-document lines",
      });
      refs.push(created.result_ref);
    }
    // A task artifact joins the Result on its own, without an include ref.
    await harness.client.e2e.injectSeqArtifact.mutate({
      projectId: harness.projectId,
      taskId: ownTask,
      title: "Runbook report",
      markdown: "# Runbook report\n\nBoth runbooks reviewed.",
    });
    await mcp.callToolText("submit_result", {
      command_id: `slack-review-embed-two-docs-${ownTask}`,
      summary: [
        "## Both runbooks are ready",
        "",
        "See **the guide** at [ops docs](https://docs.example.test/ops), tracked in [the task](unc://slack-embed/task/1).",
        "",
        "![deploy diagram](https://docs.example.test/diagram.png)",
      ].join("\n"),
      include: refs,
    });
    await harness.agentIdle(coordinator);
    const path = await mint(ownTask);

    await recordCspViolations(page);
    await page.setViewportSize({ width: 600, height: 900 });
    await page.goto(`${origin()}${path}`);
    const status = page.getByTestId("slack-review-status");
    await expect(status).toHaveAttribute("data-status", /^(submitted|ready_for_review)$/, {
      timeout: UI_TIMEOUT,
    });
    const items = page.getByTestId("slack-review-item");
    await expect(items).toHaveCount(2);

    // The summary is the web card's Markdown: a web link opens a new tab and an
    // image is its alt text, so the framed page fetches nothing.
    const summary = page.getByTestId("slack-review-summary");
    await expect(summary.getByRole("heading", { name: "Both runbooks are ready" })).toBeVisible();
    await expect(summary.locator("strong")).toHaveText("the guide");
    const opsLink = summary.getByRole("link", { name: "ops docs" });
    await expect(opsLink).toHaveAttribute("target", "_blank");
    await expect(opsLink).toHaveAttribute("rel", "noopener noreferrer");
    await expect(summary.locator("img")).toHaveCount(0);
    await expect(summary.locator(".md-image-alt")).toHaveText("deploy diagram");
    // A ref has no app to open it in the panel: it reads as a pill and goes nowhere.
    const refPill = summary.locator("a.md-ref");
    await expect(refPill).toHaveCount(1);
    expect(await refPill.getAttribute("href")).toBeNull();
    expect(await cspViolations(page)).toEqual([]);
    // The report is a Result line leading to its exact item in unc.
    await page.getByTestId("result-items-more").click();
    const reportLine = page
      .getByTestId("slack-review-item-line")
      .filter({ hasText: "Runbook report" });
    await expect(reportLine).toHaveAttribute("target", "_blank");
    const reportHref = await reportLine.getAttribute("href");
    if (!reportHref) throw new Error("report line has no destination");
    const reportUrl = new URL(reportHref);
    const reportRef = reportUrl.searchParams.get("ref") ?? "";
    expect(reportRef).toMatch(/^unc:\/\/[^/]+\/result\/\d+-1\/\d+$/);
    const docs = [
      items.filter({ hasText: TWO_DOCS[0] }).first(),
      items.filter({ hasText: TWO_DOCS[1] }).first(),
    ] as const;

    // Each line expands to its own document, and folds back on its own.
    await docs[1].getByTestId("slack-review-item-toggle").click();
    await expect(docs[1].getByTestId("slack-review-document-body")).toContainText(
      `${TWO_DOCS[1]} step 40.`,
    );
    await expect(docs[0].getByTestId("slack-review-document-changes")).toHaveCount(0);
    await docs[0].getByTestId("slack-review-item-toggle").click();
    await expect(docs[0].getByTestId("slack-review-document-body")).toContainText(
      `${TWO_DOCS[0]} step 1.`,
    );
    await docs[1].getByTestId("slack-review-item-toggle").click();
    await expect(docs[1].getByTestId("slack-review-document-changes")).toHaveCount(0);
    await page.screenshot({
      path: screenshotPath("e962-review-embed-two-docs-600.png"),
      animations: "disabled",
    });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.screenshot({
      path: screenshotPath("e962-review-embed-two-docs-1280.png"),
      animations: "disabled",
    });

    // After Reject the header is the title and the status chip, with one
    // outcome line under it, and the page shows no ref anywhere.
    await page.setViewportSize({ width: 600, height: 900 });
    await page.getByTestId("slack-review-reject").click();
    await page
      .getByTestId("slack-review-reject-panel")
      .getByLabel("What needs to change")
      .fill("Link the two runbooks.");
    const baseline = harness.runtime.commands().length;
    await page.getByTestId("slack-review-reject-send").click();
    await expect(status).toHaveAttribute("data-status", "changes_requested", {
      timeout: UI_TIMEOUT,
    });
    await harness.deliver(
      await harness.runtime.waitForCommand(
        (command): command is SendInputCommand =>
          command.type === "SendInput" && command.agentId === coordinator,
        { after: baseline, timeoutMs: UI_TIMEOUT },
      ),
    );
    const outcome = page.getByTestId("slack-review-outcome");
    await expect(outcome).toHaveText(/^Rejected by .+, feedback sent$/, {
      timeout: UI_TIMEOUT,
    });
    const header = page.locator("header").first();
    await expect(header).toHaveText(/^#\d+ .+Changes requested$/);
    for (const width of [600, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      const headerBox = await header.boundingBox();
      const outcomeBox = await outcome.boundingBox();
      expect(headerBox && headerBox.height <= 56).toBe(true);
      expect(outcomeBox && outcomeBox.height <= 24).toBe(true);
      expect(await page.evaluate(() => document.body.innerText)).not.toContain("unc://");
      await page.screenshot({
        path: screenshotPath(`e962-review-embed-rejected-${String(width)}.png`),
        animations: "disabled",
      });
    }

    // Followed from Slack in a browser with no unc session, the line asks for
    // sign-in and keeps the exact item as `next`; signed in, it opens that one
    // item's Result drawer, and closing it drops `ref` from the URL.
    const browser = page.context().browser();
    if (!browser) throw new Error("Deep link check requires a browser context");
    const member = await (await browser.newContext()).newPage();
    try {
      const itemPath = `${reportUrl.pathname}${reportUrl.search}`;
      await member.goto(`${origin()}${itemPath}`);
      await expect.poll(() => new URL(member.url()).pathname).toBe("/login");
      expect(new URL(member.url()).searchParams.get("next")).toBe(itemPath);
      await signInThroughForm(member, harness.seed);
      await expect
        .poll(() => `${new URL(member.url()).pathname}${new URL(member.url()).search}`)
        .toBe(itemPath);
      const panel = member.getByTestId("result-panel");
      await expect(panel).toBeVisible({ timeout: UI_TIMEOUT });
      await expect(panel).toContainText("Runbook report");
      // The ref opened the supporting fold once; the reader can close it.
      const listed = panel.getByTestId("result-items").getByText("Runbook report");
      await expect(listed).toBeVisible();
      await panel.getByTestId("result-items-more").click();
      await expect(listed).toHaveCount(0);
      await member.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect.poll(() => new URL(member.url()).searchParams.has("ref")).toBe(false);
    } finally {
      await member.context().close();
    }
  });

  test("Expired and foreign links show the expired page with the same headers", async ({
    page,
  }) => {
    const foreign = `/embed/slack/result/${randomBytes(32).toString("base64url")}`;
    // Scripts without the nonce, as markup injection would place them, are
    // refused: an inline one, and a same-origin `<script src>` ('strict-dynamic'
    // drops 'self'). 'strict-dynamic' trusts only scripts a nonced script adds.
    await recordCspViolations(page);
    await page.route(`${origin()}${foreign}`, async (route) => {
      const original = await route.fetch();
      const html = (await original.text()).replace(
        "<head>",
        '<head><script>window.__embedInjected = 1;</script><script src="/embed-probe.js"></script>',
      );
      await route.fulfill({ response: original, body: html });
    });
    const foreignResponse = await page.goto(`${origin()}${foreign}`);
    await expect
      .poll(() => cspViolations(page))
      .toContainEqual(expect.stringMatching(/^script-src-elem .*\/embed-probe\.js$/));
    expect(await cspViolations(page)).toContainEqual("script-src-elem inline");
    expect(await page.evaluate(() => window.__embedInjected)).toBeUndefined();
    await unroute(page, `${origin()}${foreign}`);
    expect(foreignResponse?.status()).toBe(200);
    expectEmbedHeaders(headersOf(foreignResponse));
    await expect(page.getByTestId("slack-review-message")).toHaveText(SLACK_REVIEW_EXPIRED_COPY);

    const { expired } = await harness.client.e2e.expireSlackReviewCapabilities.mutate({
      projectId: harness.projectId,
      taskId,
    });
    expect(expired).toBeGreaterThanOrEqual(2);
    const expiredResponse = await page.goto(`${origin()}${publishedPath}`);
    expectEmbedHeaders(headersOf(expiredResponse));
    await expect(page.getByTestId("slack-review-message")).toHaveText(SLACK_REVIEW_EXPIRED_COPY);
    await expect(page.getByTestId("slack-review-status")).toHaveCount(0);
    await page.setViewportSize({ width: 600, height: 600 });
    await page.screenshot({
      path: screenshotPath("e956-review-embed-expired-600.png"),
      animations: "disabled",
    });
  });

  test("A forged nonce header on an app page is dropped", async ({ request }) => {
    const response = await request.get("/login", {
      headers: { "x-unc-embed-nonce": "forged" },
    });
    expect(response.status()).toBe(200);
    expect(response.headers()["content-security-policy"] ?? "").not.toContain("nonce-forged");
    const html = await response.text();
    expect(html).toContain("data-chat-verbose");
    expect(html).not.toContain("forged");
  });

  test("Paths under /embed that are not a review link return a bare 404 with the embed headers", async ({
    page,
  }) => {
    // A signed-in browser must still get the bare page, never the app shell.
    await harness.login(page);
    const other = await page.goto(`${origin()}/embed/other`);
    expect(other?.status()).toBe(404);
    await expectBareNotFound(page, "/embed/other", other);
    for (const path of [
      "/embed/slack/result/",
      `/embed/slack/result/${randomBytes(32).toString("base64url")}/extra`,
    ]) {
      await expectBareNotFound(page, path, await page.goto(`${origin()}${path}`));
    }
    await page.setViewportSize({ width: 600, height: 600 });
    await page.screenshot({
      path: screenshotPath("e956-review-embed-not-found-600.png"),
      animations: "disabled",
    });
  });

  test("App pages may be framed only by the app itself", async ({ request }) => {
    const login = await request.get("/login");
    expect(login.headers()["content-security-policy"]).toBe("frame-ancestors 'self'");
    expect(login.headers()["x-frame-options"]).toBe("SAMEORIGIN");
    // The wireframe capture keeps its own, stricter policy.
    const capture = await request.get("/internal/wireframe-capture/not-a-token");
    expect(capture.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(capture.headers()["content-security-policy"]).toContain("default-src 'none'");
  });
  test("Published Library document shows its Canvas status", async ({ page }) => {
    await recordCspViolations(page);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${origin()}${await mint()}`);
    const latest = page
      .getByTestId("slack-review-item")
      .filter({ has: page.getByText(publishedDocumentTitle, { exact: true }) });
    const publishStatus = latest.getByTestId("result-item-publish-status");
    await expect(publishStatus).toContainText("Canvas", { timeout: UI_TIMEOUT });
    // The page polls while the Canvas copy publishes, so the label settles in place.
    await expect
      .poll(
        async () => {
          const text = (await publishStatus.textContent()) ?? "";
          if (text === "Published to Canvas") return text;
          try {
            await harness.client.e2e.runCanvasMirrorSweep.mutate({
              projectId: harness.projectId,
              documentId: publishedDocumentId,
              now: new Date(Date.now() + 30_000).toISOString(),
            });
          } catch (error) {
            const code = isTRPCClientError(error) ? error.data?.code : undefined;
            if (code !== "PRECONDITION_FAILED" && code !== "CONFLICT") throw error;
          }
          return text;
        },
        { timeout: 90_000, intervals: [1_000] },
      )
      .toBe("Published to Canvas");
    await page.screenshot({
      path: screenshotPath("e956-review-embed-1280-published.png"),
      animations: "disabled",
    });
    await canvas.published(
      taskId,
      publishedDocumentId,
      publishedRequestId,
      harness.workspace.channel,
    );
    await page.reload();
    await expect(publishStatus).toHaveText("Published to Canvas", { timeout: UI_TIMEOUT });
    await page.setViewportSize({ width: 390, height: 844 });
    await latest.getByTestId("slack-review-item-toggle").click();
    await expect(latest.getByTestId("slack-review-open-canvas")).toHaveAttribute(
      "href",
      /^https:\/\//,
    );
    const title = await latest.getByText(publishedDocumentTitle, { exact: true }).boundingBox();
    const statusBounds = await publishStatus.boundingBox();
    if (!title || !statusBounds) throw new Error("Published Canvas header is not visible");
    expect(statusBounds.y).toBeGreaterThanOrEqual(title.y + title.height);
    await page.screenshot({
      path: screenshotPath("canvas-embed-published-390.png"),
      animations: "disabled",
    });
    expect(await cspViolations(page)).toEqual([]);
  });
});

test("DM embed Publish names its audience and preserves independent user access on channel loss", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  await dmCanvasPublicationJourney(page, request, "embed");
});
