import { postSignedSlack, slackMentionEventBody } from "./helpers/slack-signed";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
/**
 * Keeps the `UNC_SLACK_FAKE` seam honest.
 *
 * `createEnvGatedSlackClient` (src/server/integrations/slack/client.ts) lives in
 * a production module because the Playwright webServer is a SEPARATE, built
 * process that `vi.mock` cannot reach. Its second gate is `e2eFixturesEnabled()`
 * (`E2E_DB=pglite|postgres`), which only a real Playwright run satisfies — so a
 * vitest gate test can prove the function behaves but never that the seam is
 * actually wired. This spec is that proof: it drives a procedure whose only route to Slack is
 * `defaultSlackClientFactory`, and passes only because the fake answered.
 *
 * `playwright.config.ts`'s `webServerEnv()` sets `UNC_SLACK_FAKE=1` in both
 * database modes. A manually started server must
 * carry that variable itself, or the fake assertion below fails with a Slack API
 * error.
 * Negative control: restart the server with `UNC_SLACK_FAKE=0` and watch the
 * "reaches the in-module fake" test fail — the placeholder bot token does not
 * prevent an outbound request to slack.com, it is merely not a real credential,
 * so the 120s timeout below is what covers the real client's retry ladder.
 */
import { appSecretsHarnessKid, expectAppSecretEnvelope } from "./helpers/app-secrets";
import { createHmac } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { test, expect, type Locator, type Page } from "@playwright/test";
import type { JsonValue } from "@/lib/json-value";
import { createSlackManifest, createSlackSettingsArtifacts } from "@/lib/slack-manifest";
import { readInvitationToken, seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { openAccountSettings, openOrgSettings, openProjectSettings } from "./helpers/sidebar";
import { captureBackgroundErrors } from "./helpers/background-errors";

function projectBaseURL(): string {
  const base = test.info().project.use.baseURL;
  if (!base) throw new Error("Playwright baseURL is not set");
  return base;
}

const SIGNING_SECRET = "e2e-slack-signing-secret";
const ACTIVE_BOT_TOKEN = "xoxb-e2e-placeholder-not-a-credential";
const DISABLED_BOT_TOKEN = "xoxb-e2e-disabled-placeholder";
const originScenario = process.env.E2E_SLACK_ORIGIN_SCENARIO ?? "unhealthy";
const testRunDir = process.env.UNC_TEST_RUN_DIR;
if (!testRunDir) throw new Error("UNC_TEST_RUN_DIR is not set by the Playwright harness");
const artifactsDir = path.join(testRunDir, "artifacts");
const FIXED_HEALTH_AT = "2026-01-02T03:04:05.000Z";
const FIXED_RATE_LIMIT_AT = "2026-01-02T03:03:05.000Z";
const FIXED_EVENT_AT = "2026-01-02T03:05:05.000Z";

function slackSignature(body: string, timestamp: string, secret: string): string {
  return `v0=${createHmac("sha256", secret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
}

function replaceFirstTrpcResult(body: string, result: Readonly<Record<string, string>>): string {
  const payload = JSON.parse(body) as {
    result?: { data?: { json?: JsonValue } };
  }[];
  const first = payload[0];
  if (!first?.result?.data || !("json" in first.result.data)) {
    throw new Error("Unexpected tRPC batch response shape");
  }
  first.result.data.json = result;
  return JSON.stringify(payload);
}

async function expectDialogInsideViewport(page: Page, dialog: Locator): Promise<void> {
  const viewport = page.viewportSize();
  const box = await dialog.boundingBox();
  expect(viewport).not.toBeNull();
  expect(box).not.toBeNull();
  if (!viewport || !box) return;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.y).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(viewport.width);
  expect(box.y + box.height).toBeLessThanOrEqual(viewport.height);
}

test.describe("Slack transport (ingress route + in-module fake)", () => {
  test.describe.configure({ mode: "serial", timeout: 120_000 });
  test.use({ timezoneId: "UTC", locale: "en-US" });

  let seed: Awaited<ReturnType<typeof seedAuthUserAndOrg>>;
  let projectId = "";
  let projectSlug = "";
  let workflowId = "";
  let integrationId = "";
  let accountIntegrationId = "";
  let workspaceId = "";
  let disabledWorkspaceId = "";
  let receivedWorkspaceId = "";
  let neverWorkspaceId = "";
  let neverIntegrationId = "";
  let runtime: FakeRuntime;
  let recentWorkspaceId = "";
  const lookupRefusal = "The test directory refused this member ID";
  let backgroundErrors: ReturnType<typeof captureBackgroundErrors>;
  let backgroundErrorsChecked = false;

  test.beforeEach(({ page }) => {
    backgroundErrors = captureBackgroundErrors(page);
    backgroundErrorsChecked = false;
  });

  test.afterEach(async () => {
    if (!backgroundErrorsChecked) await backgroundErrors.expectNone();
    backgroundErrors.dispose();
  });

  test("setup: project, workflow, runtime and a seeded Slack binding", async ({ page }) => {
    const origin = projectBaseURL();
    const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().replaceAll("-", "").slice(0, 6)}`;
    seed = await seedAuthUserAndOrg(page.request, {
      email: `pw-slack-${unique}@example.com`,
      password: "password12345",
      handle: `pwslack-${unique}`,
      organizationHandle: `slack-e2e-org-${unique}`,
    });
    await loginViaApi(page, { email: seed.email, password: seed.password });

    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(origin, cookieHeader);

    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `slack-${unique}`,
    });
    projectId = project.id;
    projectSlug = project.slug;

    const role = await client.role.create.mutate({
      projectId,
      name: "Coordinator",
      description: "Task coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("failed to create role");

    const workflow = await client.workflow.create.mutate({
      projectId,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("failed to create workflow");
    workflowId = workflow.id;

    runtime = await connectFakeRuntime(client, origin, {
      name: "Slack runtime",
      ackCommands: true,
    });

    // Per-run-unique so the `(projectId, provider, externalWorkspaceId)` unique
    // index cannot trip when this spec is re-run against a reused server.
    // A workspace Slack has never reached is UNFINISHED, and opening it lands
    // in the install wizard rather than on a management screen. This is the
    // spec's workhorse connection, so it carries an inbound event: every test
    // below manages a connection that is actually set up. The never-reached
    // case has its own fixture further down.
    workspaceId = "T-E2E-MANAGED";
    const integration = await client.e2e.seedSlackIntegration.mutate({
      projectId,
      runtimeId: runtime.runtimeId,
      workflowId: workflow.id,
      externalWorkspaceId: workspaceId,
      botToken: ACTIVE_BOT_TOKEN,
      signingSecret: SIGNING_SECRET,
      botUserId: "U_E2E_BOT",
      visualFixture: {
        healthStatus: "healthy",
        healthCheckedAt: FIXED_HEALTH_AT,
        rateLimitedAt: FIXED_RATE_LIMIT_AT,
        rateLimitedMinute: 42,
        lastInboundEvent: {
          at: FIXED_EVENT_AT,
          type: "app_mention",
          channelId: "C_E2E_SETUP",
        },
      },
    });
    integrationId = integration.id;
    accountIntegrationId = integration.accountIntegrationId;
    expect(integrationId).not.toEqual("");
    expect(accountIntegrationId).not.toEqual("");

    recentWorkspaceId = "T-E2E-RECENT";
    await client.e2e.seedSlackIntegration.mutate({
      projectId,
      runtimeId: runtime.runtimeId,
      workflowId: workflow.id,
      externalWorkspaceId: recentWorkspaceId,
      botToken: "xoxb-e2e-recent-placeholder",
      signingSecret: SIGNING_SECRET,
      botUserId: "U_E2E_RECENT_BOT",
      visualFixture: {
        healthStatus: "healthy",
        healthCheckedMinutesAgo: 2,
        rateLimitedMinutesAgo: 3,
        rateLimitedMinute: 42,
        // Rate limiting and collisions are read on the management screen, which
        // a connection only reaches once Slack has actually delivered to it.
        lastInboundEvent: {
          at: FIXED_EVENT_AT,
          type: "app_mention",
          channelId: "C_E2E_SETUP",
        },
        collisionScan: {
          completedMinutesAgo: 1,
          truncated: true,
          warningsOverflow: 7,
          warnings: [
            {
              roleName: "release-manager",
              workspaceName: "release-manager-team",
              kind: "usergroup",
              match: "prefix",
            },
          ],
        },
      },
    });
    receivedWorkspaceId = "T-E2E-RECEIVED";
    await client.e2e.seedSlackIntegration.mutate({
      projectId,
      runtimeId: runtime.runtimeId,
      workflowId: workflow.id,
      externalWorkspaceId: receivedWorkspaceId,
      botToken: "xoxb-e2e-received-placeholder",
      signingSecret: SIGNING_SECRET,
      botUserId: "U_E2E_RECEIVED_BOT",
      visualFixture: {
        healthStatus: "healthy",
        healthCheckedAt: FIXED_HEALTH_AT,
        lastInboundEvent: {
          at: FIXED_EVENT_AT,
          type: "app_mention",
          channelId: "C_E2E_SETUP",
        },
      },
    });

    // Credentials are fine and Slack has still never reached us — the one
    // state that makes a connection unfinished, and the only signal there is.
    neverWorkspaceId = "T-E2E-NEVER";
    const neverIntegration = await client.e2e.seedSlackIntegration.mutate({
      projectId,
      runtimeId: runtime.runtimeId,
      workflowId: workflow.id,
      externalWorkspaceId: neverWorkspaceId,
      botToken: "xoxb-e2e-never-placeholder",
      signingSecret: SIGNING_SECRET,
      botUserId: "U_E2E_NEVER_BOT",
      visualFixture: {
        healthStatus: "healthy",
        healthCheckedAt: FIXED_HEALTH_AT,
        rateLimitedAt: FIXED_RATE_LIMIT_AT,
        rateLimitedMinute: 42,
      },
    });
    neverIntegrationId = neverIntegration.accountIntegrationId;

    disabledWorkspaceId = `T-DISABLED-${unique}`;
    await client.e2e.seedSlackIntegration.mutate({
      projectId,
      runtimeId: runtime.runtimeId,
      workflowId: workflow.id,
      externalWorkspaceId: disabledWorkspaceId,
      botToken: DISABLED_BOT_TOKEN,
      signingSecret: SIGNING_SECRET,
      botUserId: "U_E2E_DISABLED_BOT",
      disabledReason: "revoked",
    });
  });

  test.afterAll(async () => {
    await runtime.close();
  });

  test("a fresh organization explains that Slack binding requires a runtime", async ({ page }) => {
    const unique = crypto.randomUUID().slice(0, 8);
    const isolated = await seedAuthUserAndOrg(page.request, {
      email: `no-runtime-${unique}@example.com`,
      password: "password12345",
      handle: `no-runtime-${unique}`,
      organizationHandle: `no-runtime-${unique}`,
    });
    await loginViaApi(page, isolated);
    const client = createTrpcClient(
      projectBaseURL(),
      (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
    );
    const project = await client.projectRemotes.createForAccount.mutate({
      accountId: isolated.organizationId,
      slug: `no-runtime-${unique}`,
    });
    const target = await client.projectRemotes.createForAccount.mutate({
      accountId: isolated.organizationId,
      slug: `add-runtime-${unique}`,
    });
    const role = await client.role.create.mutate({
      projectId: project.id,
      name: "Coordinator",
      description: "Runtime-free binding",
      systemPrompt: "Coordinate",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("missing role");
    const workflow = await client.workflow.create.mutate({
      projectId: project.id,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("missing workflow");
    const installation = await client.e2e.seedSlackIntegration.mutate({
      projectId: project.id,
      runtimeId: null,
      workflowId: workflow.id,
      externalWorkspaceId: `T-NONE-${unique}`,
      botToken: ACTIVE_BOT_TOKEN,
      signingSecret: SIGNING_SECRET,
      botUserId: "U_NO_RUNTIME",
      visualFixture: {
        healthStatus: "healthy",
        healthCheckedAt: FIXED_HEALTH_AT,
        lastInboundEvent: { at: FIXED_EVENT_AT, type: "app_mention", channelId: "C_NONE" },
      },
    });
    await page.goto("/home");
    await openOrgSettings(page, isolated.organizationHandle, "integrations");
    await page.getByTestId(`settings-integration-row-${installation.accountIntegrationId}`).click();
    const detail = page.getByTestId("settings-slack-detail");
    await detail.getByRole("button", { name: "Add project" }).click();
    const form = page.getByTestId("settings-slack-add-project");
    await expect(
      form.getByRole("combobox").first().locator('[data-slot="select-value"]'),
    ).toHaveText("Select a project");
    await expect(
      form.getByTestId("settings-slack-runtime").locator('[data-slot="select-value"]'),
    ).toHaveText("Select a runtime");
    await expect(form.getByTestId("settings-slack-runtime")).toBeDisabled();
    await expect(
      form.getByRole("combobox").last().locator('[data-slot="select-value"]'),
    ).toHaveText("Select a workflow");
    await expect(form.getByRole("combobox").last()).toBeDisabled();
    await form.getByRole("combobox").first().click();
    await page.getByRole("option", { name: target.slug }).click();
    await expect(form.getByTestId("settings-slack-no-runtime")).toHaveText("No runtime available");
    const empty = form.getByRole("group", { name: "No runtime available", exact: true });
    await expect(empty).toHaveAccessibleDescription(
      "Ask an admin to add a Shared runtime or dedicate one to you in this organization.",
    );
    await expect(form.getByRole("button", { name: "Add project" })).toBeDisabled();
  });

  test("saved Slack credentials stay encrypted while auth.test and signed ingress use them", async ({
    page,
  }) => {
    test.skip(originScenario !== "healthy", "connect flow runs on the healthy-origin server");
    const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const savedSeed = await seedAuthUserAndOrg(page.request, {
      email: `pw-kms-slack-${unique}@example.com`,
      password: "password12345",
      handle: `kmsslack-${unique}`,
      organizationHandle: `kms-slack-${unique}`,
    });
    await loginViaApi(page, savedSeed);
    const cookies = await page.context().cookies();
    const client = createTrpcClient(
      projectBaseURL(),
      cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    await client.projectRemotes.createForAccount.mutate({
      accountId: savedSeed.organizationId,
      slug: `kms-slack-${unique}`,
    });
    await page.goto("/home");
    await openOrgSettings(page, savedSeed.organizationHandle, "integrations");
    await page.getByTestId("settings-add-integration").click();
    await page.getByTestId("settings-connect-slack").click();
    const wizard = page.getByTestId("settings-slack-wizard");
    await wizard.getByRole("button", { name: "Next" }).click();
    await wizard.getByRole("button", { name: "Next" }).click();
    const form = page.getByTestId("settings-slack-form");
    const botToken = `xoxb-kms-${unique}`;
    const signingSecret = `kms-signing-${unique}`;
    await form.getByLabel("Slack workspace ID").fill("T_E2E_KMS");
    await form.getByLabel("Slack bot token").fill(botToken);
    await form.getByLabel("Slack signing secret").fill(signingSecret);
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" && response.url().includes("directory.connectSlack"),
    );
    await form.getByTestId("settings-slack-submit").click();
    expect((await saved).status()).toBe(200);
    await expect(wizard.getByTestId("settings-slack-artifacts")).toBeVisible();

    const stored = await client.e2e.inspectAppSecrets.query({
      accountId: savedSeed.organizationId,
    });
    expect(stored.slack).toHaveLength(1);
    const row = stored.slack[0];
    if (!row) throw new Error("Saved Slack installation missing");
    expectAppSecretEnvelope(row.botToken, botToken);
    expectAppSecretEnvelope(row.signingSecret, signingSecret);
    expect(row.botTokenFingerprint.startsWith(`${appSecretsHarnessKid()}.`)).toBe(true);
    expect(row.botTokenFingerprint).toMatch(/^[a-z0-9-]+\.[0-9a-f]{64}$/);
    const health = await client.directory.checkIntegrationHealth.mutate({
      accountIntegrationId: row.accountIntegrationId,
    });
    expect(health.status).toBe("healthy");
    const body = JSON.stringify({
      type: "url_verification",
      challenge: "kms-saved-slack-challenge",
    });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const ingress = await page.request.post(
      `/api/integrations/slack/${row.accountIntegrationId}/events`,
      {
        headers: {
          "Content-Type": "application/json",
          "x-slack-request-timestamp": timestamp,
          "x-slack-signature": slackSignature(body, timestamp, signingSecret),
        },
        data: body,
      },
    );
    expect(ingress.status()).toBe(200);
    expect(await ingress.text()).toBe("kms-saved-slack-challenge");
  });

  test("unhealthy origin disables wizard setup artifacts without exposing a browser URL", async ({
    page,
  }) => {
    test.skip(originScenario !== "unhealthy", "requires the isolated unhealthy-origin server");
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await page.goto("/home");
    // The project panel is a read-only inventory and carries no setup artifacts.
    await openOrgSettings(page, seed.organizationHandle, "integrations");

    const slack = page.getByTestId("settings-account-integrations");
    const row = slack.getByTestId(`settings-integration-row-${neverIntegrationId}`);
    // The resting row must not carry the artifacts at all.
    for (const testId of [
      "settings-slack-copy-events",
      "settings-slack-copy-interactivity",
      "settings-slack-copy-manifest",
      "settings-slack-download-manifest",
    ]) {
      await expect(row.getByTestId(testId)).toHaveCount(0);
    }

    await row.click();
    const wizard = page.getByTestId("settings-slack-wizard");
    const artifacts = wizard.getByTestId("settings-slack-artifacts");
    // The wizard's section states the reason itself rather than showing four
    // dead buttons and no cause.
    await expect(artifacts).toContainText("usable UNC_PUBLIC_URL");
    const eventsCopy = artifacts.getByTestId("settings-slack-copy-events");
    const interactivityCopy = artifacts.getByTestId("settings-slack-copy-interactivity");
    const artifactControls = [
      eventsCopy,
      interactivityCopy,
      artifacts.getByTestId("settings-slack-copy-manifest"),
      artifacts.getByTestId("settings-slack-download-manifest"),
    ];
    // All four state the same reason. A disabled control with no title is the
    // regression this guards: the section Alert is not on screen from in here.
    for (const control of artifactControls) {
      await expect(control).toBeVisible();
      await expect(control).toBeDisabled();
      await expect(control).toHaveAttribute("title", "Public app origin is unavailable");
    }

    const browserOrigin = new URL(projectBaseURL()).origin;
    for (const scope of [slack, wizard]) {
      await expect(scope).not.toContainText(browserOrigin);
      await expect(scope).not.toContainText("localhost");
      await expect(scope).not.toContainText("127.0.0.1");
      await expect(scope).not.toContainText(SIGNING_SECRET);
      await expect(scope).not.toContainText(ACTIVE_BOT_TOKEN);
    }

    // Disabled controls must remain inert even when invoked programmatically:
    // neither clipboard output nor a manifest Blob may be produced from a
    // browser-local fallback that a pointer click could never reach.
    await page.evaluate(async () => {
      await navigator.clipboard.writeText("unchanged-disabled-control-sentinel");
      (window as typeof window & { __slackObjectUrls?: number }).__slackObjectUrls = 0;
      const originalCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (object: Blob | MediaSource): string => {
        const state = window as typeof window & { __slackObjectUrls?: number };
        state.__slackObjectUrls = (state.__slackObjectUrls ?? 0) + 1;
        return originalCreateObjectURL(object);
      };
      for (const testId of [
        "settings-slack-copy-events",
        "settings-slack-copy-interactivity",
        "settings-slack-copy-manifest",
        "settings-slack-download-manifest",
      ]) {
        document.querySelector<HTMLElement>(`[data-testid="${testId}"]:not([hidden])`)?.click();
      }
    });
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe("unchanged-disabled-control-sentinel");
    expect(
      await page.evaluate(
        () => (window as typeof window & { __slackObjectUrls?: number }).__slackObjectUrls,
      ),
    ).toBe(0);

    await mkdir(artifactsDir, { recursive: true });
    await slack.screenshot({ path: path.join(artifactsDir, "slack-origin-unhealthy.png") });
  });

  test("healthy public origin keeps wizard setup artifacts available", async ({ page }) => {
    test.skip(originScenario !== "healthy", "requires the isolated healthy-origin server");
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/home");
    await openOrgSettings(page, seed.organizationHandle, "integrations");

    const slack = page.getByTestId("settings-account-integrations");
    const row = slack.getByTestId(`settings-integration-row-${neverIntegrationId}`);
    // An incomplete workspace resumes its setup instead of opening Manage.
    await expect(row).toHaveAttribute("tabindex", "0");
    await expect(row).toHaveAttribute("aria-label", /^Continue setting up Slack /);
    await expect(slack).not.toContainText(SIGNING_SECRET);
    await expect(slack).not.toContainText(ACTIVE_BOT_TOKEN);

    await mkdir(artifactsDir, { recursive: true });
    await slack.screenshot({
      path: path.join(artifactsDir, "slack-origin-healthy-controls.png"),
    });

    await row.click();
    const wizard = page.getByTestId("settings-slack-wizard");
    const artifacts = wizard.getByTestId("settings-slack-artifacts");
    for (const testId of [
      "settings-slack-copy-events",
      "settings-slack-copy-interactivity",
      "settings-slack-copy-manifest",
      "settings-slack-download-manifest",
    ]) {
      await expect(artifacts.getByTestId(testId)).toBeEnabled();
    }
    await expect(artifacts).not.toContainText("UNC_PUBLIC_URL");
  });

  test("Slack install sequence and independent health axes have durable visual coverage", async ({
    page,
  }) => {
    test.skip(originScenario !== "healthy", "visual baselines use the healthy-origin server");
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 1440, height: 1000 });
    await page.goto("/home");
    // A workspace is connected once for the organization, so steps 1-3 are read
    // in organization settings rather than in any one project.
    await openOrgSettings(page, seed.organizationHandle, "integrations");
    await page.getByTestId("settings-add-integration").click();
    await page.getByTestId("settings-connect-slack").click();

    // One subview advancing in place, not one form carrying every step: only
    // step 3 writes anything, and steps 1 and 2 happen inside Slack, so each is
    // its own pane with its own Next.
    const wizard = page.getByTestId("settings-slack-wizard");
    await expect(wizard.getByTestId("settings-slack-step-1")).toContainText(
      "Step 1 — Create the Slack app",
    );
    // The placeholder manifest never depends on a server origin or an
    // integration id, so it is live before any connection exists.
    await expect(wizard.getByTestId("settings-slack-copy-placeholder-manifest")).toBeEnabled();
    await expect(wizard.getByTestId("settings-slack-download-placeholder-manifest")).toBeEnabled();
    await expect(wizard).toHaveScreenshot("slack-wizard-step-1.png", {
      animations: "disabled",
      caret: "hide",
    });

    await wizard.getByRole("button", { name: "Next" }).click();
    await expect(wizard.getByTestId("settings-slack-step-2")).toContainText(
      "Step 2 — Install the app",
    );
    await wizard.getByRole("button", { name: "Next" }).click();

    const form = page.getByTestId("settings-slack-form");
    await expect(form).toContainText("Step 3 — Connect in unc");
    // The workspace names itself through `auth.test`, so nothing here asks for
    // a second name for it.
    await expect(form).not.toContainText("Connection name");
    // Every field names the page it is copied from — none of the three is
    // derivable from anything unc already holds.
    await expect(form).toContainText("app.slack.com/client/");
    await expect(form).toContainText("Bot User OAuth Token");
    await expect(form).toContainText("Signing Secret");
    await expect(form.getByLabel("Slack bot token")).toHaveAttribute("type", "password");
    await expect(form.getByLabel("Slack signing secret")).toHaveAttribute("type", "password");
    await expect(form).not.toContainText(ACTIVE_BOT_TOKEN);
    await expect(form).not.toContainText(SIGNING_SECRET);
    await expect(form).toHaveScreenshot("slack-wizard-step-3.png", {
      animations: "disabled",
      caret: "hide",
    });
    // Back stops being offered only after step 3 — before it, nothing exists.
    await expect(form.getByRole("button", { name: "Back" })).toBeEnabled();

    // Scoped to the pane: the settings modal's own back arrow is also named
    // "Back", and an unscoped role query matches both.
    await form.getByRole("button", { name: "Back" }).click();
    await wizard.getByRole("button", { name: "Back" }).click();
    await wizard.getByRole("button", { name: "Cancel" }).click();
    await expect(wizard).toHaveCount(0);

    // Credential health and inbound reachability are independent axes, and the
    // never-reached one is now read from the LIST: a connection Slack has never
    // delivered to is unfinished, so opening it resumes the wizard instead of
    // showing a management screen it cannot yet justify.
    const accountIntegrations = page.getByTestId("settings-account-integrations");
    const neverRow = accountIntegrations.getByTestId(
      `settings-integration-row-${neverIntegrationId}`,
    );
    await expect(neverRow).toContainText(neverWorkspaceId);
    await expect(neverRow).toContainText("Incomplete");
    await expect(neverRow).not.toContainText("Connected");
    await expect(neverRow).toHaveAttribute("aria-label", /^Continue setting up Slack /);
    await neverRow.click();
    const resumed = page.getByTestId("settings-slack-wizard");
    await expect(resumed.getByTestId("settings-slack-artifacts")).toContainText(
      "Step 4 — Apply the manifest and verify the URLs",
    );
    // The errand the manifest cannot carry, as a warning rather than a row with
    // a switch it does not have.
    await expect(resumed.getByTestId("settings-slack-delayed-events")).toContainText(
      "Delayed Events",
    );
    await expect(page.getByTestId("settings-slack-detail")).toHaveCount(0);
    await expect(resumed).not.toContainText(ACTIVE_BOT_TOKEN);
    await expect(resumed).not.toContainText(SIGNING_SECRET);
    await expect(resumed).toHaveScreenshot("slack-wizard-resume-step-4.png", {
      animations: "disabled",
      caret: "hide",
    });

    // Leaving the wizard returns to the list. The subview is an in-place pane
    // over it, not a dialog, so it has to be closed rather than escaped — its
    // overlay swallows every click aimed at the list underneath.
    await resumed.getByRole("button", { name: "Finish later" }).click();
    await expect(resumed).toHaveCount(0);

    // The other axis: a connection Slack HAS reached opens the management
    // screen, and reports both axes there.
    const receivedRow = accountIntegrations
      .locator('[data-testid^="settings-integration-row-"]')
      .filter({ hasText: receivedWorkspaceId });
    await expect(receivedRow).toContainText("Connected");
    await receivedRow.click();
    const manager = page.getByTestId("settings-slack-detail");
    await expect(manager.getByTestId("settings-slack-credentials-row")).toContainText("Connected");
    await expect(manager.getByText(/^Last checked /)).toHaveText(
      /^Last checked Jan 2, 2026, 03:04\s?AM$/,
    );
    await expect(manager.getByTestId("settings-slack-events-row")).toContainText(
      "Receiving events",
    );
    await expect(manager.getByTestId("settings-slack-events-row")).toContainText("app_mention");
    await expect(manager.getByTestId("settings-slack-events-row")).toContainText("C_E2E_SETUP");
    await expect(manager.getByText(/^Last event /)).toHaveText(
      /^Last event Jan 2, 2026, 03:05\s?AM — app_mention in C_E2E_SETUP$/,
    );
    // Manage is not the tutorial: the request URLs stay reachable for as long
    // as the connection lives, but unnumbered.
    await expect(manager.getByTestId("settings-slack-artifacts")).toContainText(
      "Request URLs & manifest",
    );
    await expect(manager.getByTestId("settings-slack-artifacts")).not.toContainText("Step 4");
    await expect(manager).not.toContainText("xoxb-e2e-received-placeholder");
    await expect(manager).not.toContainText(SIGNING_SECRET);
    const receivedHealth = manager
      .getByTestId("settings-slack-credentials-row")
      .locator("xpath=ancestor::section[1]");
    await expect(receivedHealth).toHaveScreenshot("slack-health-valid-events-received.png", {
      animations: "disabled",
      caret: "hide",
    });
  });

  test("project deletion confirmation keeps the account-owned Slack installation connected", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(projectBaseURL(), cookieHeader);
    const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 10);
    const disposableProject = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `slack-delete-${suffix}`,
    });
    const role = await client.role.create.mutate({
      projectId: disposableProject.id,
      name: "Coordinator",
      description: "Deletion fixture coordinator",
      systemPrompt: "You coordinate tasks",
      agent: { type: "claude", model: "claude" },
    });
    if (!role) throw new Error("failed to create disposable deletion role");
    const workflow = await client.workflow.create.mutate({
      projectId: disposableProject.id,
      name: "Default",
      coordinatorRoleId: role.id,
      roleIds: [],
    });
    if (!workflow) throw new Error("failed to create disposable deletion workflow");
    await client.e2e.seedSlackIntegration.mutate({
      projectId: disposableProject.id,
      runtimeId: null,
      workflowId: workflow.id,
      externalWorkspaceId: `T-DELETE-${suffix}`,
      botToken: "xoxb-e2e-delete-placeholder",
      signingSecret: SIGNING_SECRET,
      botUserId: "U_E2E_DELETE_BOT",
    });

    await page.goto("/home");
    await openOrgSettings(page, seed.organizationHandle, "projects");
    await page.getByTestId(`org-project-delete-${disposableProject.id}`).click();
    const dialog = page.getByRole("alertdialog");
    await expect(dialog).toContainText("Slack conversations");
    await expect(dialog).toContainText(
      "Slack installation stays connected, even if this is its only project",
    );
    await expect(dialog).not.toContainText("revoke it yourself");
    await page.getByTestId("org-project-delete-confirm").click();
    await expect(page.getByTestId(`org-project-delete-${disposableProject.id}`)).toHaveCount(0);
  });

  test("recent rate limit and truncated collision warnings stay distinct at desktop and narrow widths", async ({
    page,
  }) => {
    test.skip(originScenario !== "healthy", "visual fixture is captured on the healthy-origin run");
    await loginViaApi(page, { email: seed.email, password: seed.password });

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/home");
      // Rate limiting and the roster scan belong to the CONNECTION, which the
      // organization owns — the project panel is a read-only inventory.
      if (width < 640) {
        await page.getByRole("button", { name: "Open navigation" }).click();
        await page.getByTestId(`sidebar-org-settings-${seed.organizationHandle}`).click();
        // The modal opens on its default tab, General. Below `sm` the side rail
        // is replaced by a Select, so there is no `settings-modal-tab-*` to
        // click — the picker is the only way to Integrations here.
        await page.getByRole("combobox", { name: "Settings section" }).click();
        await page.getByRole("option", { name: "Integrations" }).click();
      } else {
        await openOrgSettings(page, seed.organizationHandle, "integrations");
      }

      const slack = page.getByTestId("settings-account-integrations");
      const row = slack
        .locator('[data-testid^="settings-integration-row-"]')
        .filter({ hasText: recentWorkspaceId });
      // Rate-limit state is installation-wide and lives on the connection, not
      // in the inventory row: the row carries identity, health and access.
      await expect(row).toContainText("Connected");
      await expect(slack).not.toContainText(SIGNING_SECRET);
      await expect(slack).not.toContainText(ACTIVE_BOT_TOKEN);
      await expect(slack).not.toContainText("xoxb-e2e-recent-placeholder");

      await mkdir(artifactsDir, { recursive: true });
      await row.screenshot({
        path: path.join(artifactsDir, `slack-rate-limit-inventory-${String(width)}.png`),
      });

      await row.click();
      const manager = page.getByTestId("settings-slack-detail");
      await expect(manager.getByTestId("settings-slack-credentials-row")).toContainText(
        "Connected",
      );
      await expect(manager.getByTestId("settings-slack-rate-limit-row")).toContainText(
        "Recently rate-limited",
      );
      // One verdict per binding, stating what the scan FOUND rather than which
      // enum the row holds. Every detail — the colliding names, the overflow
      // count, the truncation — is in its tooltip, so the table keeps one line.
      const collision = manager.getByTestId("settings-slack-collision-status");
      await expect(collision).toContainText(/name collision/);
      await collision.hover();
      // `data-slot`, not `role=tooltip`: Base UI's popup does not carry that
      // role, and querying for it waits out the timeout on an element that
      // exists.
      const collisionDetail = page.locator('[data-slot="tooltip-content"]');
      await expect(collisionDetail).toContainText("release-manager-team");
      await expect(collisionDetail).toContainText("scan truncated");
      await expect(manager).not.toContainText(SIGNING_SECRET);
      await expect(manager).not.toContainText(ACTIVE_BOT_TOKEN);

      const managerBox = await manager.boundingBox();
      expect(managerBox).not.toBeNull();
      expect(managerBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((managerBox?.x ?? width + 1) + (managerBox?.width ?? 0)).toBeLessThanOrEqual(width);
      const collisionSection = manager
        .getByTestId("settings-slack-collision-status")
        .locator("xpath=ancestor::section[1]");
      await collisionSection.screenshot({
        path: path.join(artifactsDir, `slack-collision-manager-${String(width)}.png`),
      });
    }
  });

  test("manifest copy and download are exact, credential-free, and integration-specific", async ({
    page,
  }) => {
    test.skip(
      originScenario !== "healthy",
      "healthy controls are captured on the public-origin run",
    );
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/home");
    await openOrgSettings(page, seed.organizationHandle, "integrations");

    const row = page
      .getByTestId("settings-account-integrations")
      .getByTestId(`settings-integration-row-${neverIntegrationId}`);
    const browserOrigin = new URL(projectBaseURL()).origin;
    const healthyPublicOrigin = browserOrigin;
    const expectedManifest = createSlackManifest(healthyPublicOrigin, neverIntegrationId);
    const expectedArtifacts = createSlackSettingsArtifacts(healthyPublicOrigin, neverIntegrationId);
    if (!expectedArtifacts)
      throw new Error("Missing Slack settings artifacts for the healthy origin");
    const expectedJson = expectedArtifacts.manifestJson;
    const eventsUrl = `${healthyPublicOrigin}/api/integrations/slack/${neverIntegrationId}/events`;
    const interactivityUrl = `${healthyPublicOrigin}/api/integrations/slack/${neverIntegrationId}/interactivity`;

    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    // Setup artifacts live on the resumed wizard, not on the resting inventory
    // row or the connection's Manage screen.
    await row.click();
    const artifacts = page
      .getByTestId("settings-slack-wizard")
      .getByTestId("settings-slack-artifacts");
    const eventsCopy = artifacts.getByTestId("settings-slack-copy-events");
    await expect(eventsCopy).toHaveAttribute("title", eventsUrl);
    await expect(eventsCopy).toHaveAccessibleName(new RegExp(healthyPublicOrigin));
    await eventsCopy.click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(eventsUrl);

    const interactivityCopy = artifacts.getByTestId("settings-slack-copy-interactivity");
    await expect(interactivityCopy).toHaveAttribute("title", interactivityUrl);
    await expect(interactivityCopy).toHaveAccessibleName(new RegExp(healthyPublicOrigin));
    await interactivityCopy.click();
    await expect
      .poll(() => page.evaluate(() => navigator.clipboard.readText()))
      .toBe(interactivityUrl);

    await artifacts.getByTestId("settings-slack-copy-manifest").click();
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expectedJson);
    const clipboardJson = await page.evaluate(() => navigator.clipboard.readText());
    expect(JSON.parse(clipboardJson)).toEqual(expectedManifest);
    expect(clipboardJson).toContain(eventsUrl);
    expect(clipboardJson).toContain(interactivityUrl);

    for (const forbidden of [
      "botToken",
      "bot_token",
      "signingSecret",
      "signing_secret",
      ACTIVE_BOT_TOKEN,
      DISABLED_BOT_TOKEN,
      SIGNING_SECRET,
    ]) {
      expect(clipboardJson).not.toContain(forbidden);
    }

    await page.evaluate(() => {
      const originalCreateObjectURL = URL.createObjectURL.bind(URL);
      URL.createObjectURL = (object: Blob | MediaSource): string => {
        if (object instanceof Blob) {
          (window as typeof window & { __slackManifestBlob?: Blob }).__slackManifestBlob = object;
        }
        return originalCreateObjectURL(object);
      };
    });
    const downloadPromise = page.waitForEvent("download");
    await artifacts.getByTestId("settings-slack-download-manifest").click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe(`unc-slack-manifest-${neverIntegrationId}.json`);

    const blob = await page.evaluate(async () => {
      const value = (window as typeof window & { __slackManifestBlob?: Blob }).__slackManifestBlob;
      if (!value) return null;
      return {
        type: value.type,
        bytes: Array.from(new Uint8Array(await value.arrayBuffer())),
      };
    });
    expect(blob?.type).toBe("application/json");
    expect(Buffer.from(blob?.bytes ?? [])).toEqual(Buffer.from(expectedJson));

    const stream = await download.createReadStream();
    const chunks: Buffer[] = [];
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(expectedJson));
  });

  test("disabled binding status and re-bind action stay visible without horizontal scrolling", async ({
    page,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    for (const width of [390, 1024, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      await page.goto("/home");
      // Connections are the ORGANIZATION's, so this is read in org settings.
      if (width < 640) {
        await page.getByRole("button", { name: "Open navigation" }).click();
        await page.getByTestId(`sidebar-org-settings-${seed.organizationHandle}`).click();
        // Below `sm` the side rail becomes a Select, and the modal opens on its
        // default tab — so the picker is the only route to Integrations.
        await page.getByRole("combobox", { name: "Settings section" }).click();
        await page.getByRole("option", { name: "Integrations" }).click();
      } else {
        await openOrgSettings(page, seed.organizationHandle, "integrations");
      }
      const row = page
        .locator('[data-testid^="settings-integration-row-"]')
        .filter({ hasText: disabledWorkspaceId });
      await expect(row).toBeVisible();

      // At every width the whole row must sit inside the viewport. The row IS
      // the control now, so a row that overflows takes its action with it —
      // which is exactly how the trailing button column used to get cut off.
      const rowBox = await row.boundingBox();
      expect(rowBox).not.toBeNull();
      expect(rowBox?.x ?? -1).toBeGreaterThanOrEqual(0);
      expect((rowBox?.x ?? width + 1) + (rowBox?.width ?? 0)).toBeLessThanOrEqual(width);

      if (width === 390 || width === 1440) {
        await mkdir(artifactsDir, { recursive: true });
        await page.getByTestId("settings-account-integrations").screenshot({
          path: path.join(artifactsDir, `slack-admin-section-${String(width)}.png`),
        });
      }

      // No horizontal scroll at any width: every column here has to earn its
      // place, and one that does not is what pushes the row out of reach.
      const tableFits = await page
        .getByTestId("settings-account-integrations-table")
        .evaluate((table) => table.scrollWidth <= table.clientWidth);
      expect(tableFits).toBe(true);
    }

    const row = page
      .locator('[data-testid^="settings-integration-row-"]')
      .filter({ hasText: disabledWorkspaceId });
    // A revoked workspace has never received an event either, but it must NOT
    // be sent to the install wizard: Reconnect and Disconnect are the only two
    // things its admin can act on, and both live here.
    await row.click();
    const disabledManager = page.getByTestId("settings-slack-detail");
    await expect(disabledManager.getByTestId("settings-slack-credentials-row")).toContainText(
      "Credentials revoked",
    );
    await expect(disabledManager.getByTestId("settings-slack-reconnect")).toBeVisible();
  });

  test("reaches the in-module fake instead of slack.com", async ({ page }) => {
    // `directory.lookupExternalUser` talks to Slack ONLY through
    // `defaultSlackClientFactory`, so this resolving at all is the assertion:
    // with `UNC_SLACK_FAKE` unset the real client would send the placeholder
    // token to slack.com and the procedure would throw BAD_REQUEST. The fake
    // echoes the requested id with `team_id` = the binding's workspace, which is
    // also what makes `autoBindingEligible` true (single-workspace install →
    // `user.team_id === integration.externalWorkspaceId`).
    await loginViaApi(page, { email: seed.email, password: seed.password });
    const cookies = await page.context().cookies();
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join("; ");
    const client = createTrpcClient(projectBaseURL(), cookieHeader);

    const looked = await client.directory.lookupExternalUser.query({
      accountIntegrationId,
      externalUserId: "U_FAKE_MEMBER",
    });
    expect(looked.externalUserId).toEqual("U_FAKE_MEMBER");
    expect(looked.autoBindingEligible).toBe(true);
  });

  test("saved member lookup sends and resends claims while conflicting actions are disabled", async ({
    page,
  }) => {
    test.skip(
      originScenario !== "healthy",
      "claim delivery controls require the public-origin run",
    );
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/home");
    // Identities are keyed by WORKSPACE, not by project, so they are managed on
    // the organization's connection.
    await openOrgSettings(page, seed.organizationHandle, "integrations");

    const workspaceRow = page
      .locator('[data-testid^="settings-integration-row-"]')
      .filter({ hasText: workspaceId });
    await workspaceRow.click();
    // User connections is a section of the connection now, not a view behind a
    // button.
    await page.getByTestId("settings-slack-identity-add").click();
    const form = page.getByTestId("settings-slack-identity-form");
    await form.getByTestId("settings-slack-member-id").fill("U_CLAIM_MEMBER");
    await form.getByTestId("settings-slack-member-lookup").click();
    await expect(form.getByTestId("settings-slack-lookup-result")).toContainText("U_CLAIM_MEMBER");
    const sendClaim = form.getByTestId("settings-slack-send-claim");
    await expect(sendClaim).toHaveText("Send sign-up link");
    await expect(form).toContainText(
      "Manual Connect below remains available for an intentional override.",
    );

    await form.getByTestId("settings-slack-unc-member").click();
    await page.getByRole("option", { name: new RegExp(seed.email) }).click();
    const connect = form.getByTestId("settings-slack-identity-submit");
    await expect(connect).toBeEnabled();

    const results = [
      { status: "sent", mode: "new" },
      { status: "sent", mode: "resent" },
      { status: "pending" },
      { status: "unavailable", reason: "dm_failed" },
      { status: "unavailable", reason: "no_email" },
    ] as const;
    const sendBodies: string[] = [];
    let sendIndex = 0;
    let forcePendingLookup = false;
    const { promise: firstSendHeld, resolve: releaseFirstSend } =
      Promise.withResolvers<undefined>();
    await page.route("**/api/trpc/**", async (route) => {
      const request = route.request();
      const url = request.url();
      if (url.includes("directory.sendIdentityClaim")) {
        sendBodies.push(request.postData() ?? "");
        const upstream = await route.fetch();
        const body = await upstream.text();
        const next = results[sendIndex];
        sendIndex += 1;
        if (!next) throw new Error("Unexpected extra directory.sendIdentityClaim call");
        if (sendIndex === 1) await firstSendHeld;
        await route.fulfill({ response: upstream, body: replaceFirstTrpcResult(body, next) });
        return;
      }
      if (forcePendingLookup && url.includes("directory.lookupExternalUser")) {
        const upstream = await route.fetch();
        const body = await upstream.text();
        const payload = JSON.parse(body) as {
          result?: { data?: { json?: Record<string, JsonValue> } };
        }[];
        const lookupResult = payload[0]?.result?.data?.json;
        if (!lookupResult) throw new Error("Unexpected lookup tRPC batch response shape");
        lookupResult.claimPending = true;
        await route.fulfill({ response: upstream, body: JSON.stringify(payload) });
        return;
      }
      await route.continue();
    });

    await sendClaim.click();
    await expect(sendClaim).toBeDisabled();
    await expect(form.getByTestId("settings-slack-member-lookup")).toBeDisabled();
    await expect(connect).toBeDisabled();
    // The draft stays editable while the link sends; only the actions wait.
    await expect(form.getByTestId("settings-slack-member-id")).toBeEditable();
    await expect(form.getByTestId("settings-slack-unc-member")).toBeEnabled();
    await expect(sendClaim).toBeDisabled();
    releaseFirstSend(undefined);
    await expect(page.getByText("Sign-up link sent in Slack", { exact: true })).toBeVisible();
    await expect(connect).toBeEnabled();

    forcePendingLookup = true;
    await form.getByTestId("settings-slack-member-id").fill("U_CLAIM_PENDING");
    await form.getByTestId("settings-slack-member-lookup").click();
    await expect(form.getByTestId("settings-slack-lookup-result")).toContainText("U_CLAIM_PENDING");
    await expect(sendClaim).toHaveText("Resend sign-up link");
    await expect(connect).toBeEnabled();

    await sendClaim.click();
    await expect(page.getByText("Sign-up link resent in Slack", { exact: true })).toBeVisible();
    await sendClaim.click();
    await expect(
      page.getByText("Another sign-up link operation is already in progress. Try again shortly.", {
        exact: true,
      }),
    ).toBeVisible();
    await sendClaim.click();
    const ambiguousDeliveryMessage = page.getByText(
      "Slack delivery could not be confirmed. The member may or may not have received the sign-up link.",
      { exact: true },
    );
    await expect(ambiguousDeliveryMessage).toBeVisible();
    // Let the earlier operational-result toast stack clear so the no-email
    // evidence is fully visible rather than clipped above the viewport.
    await expect(ambiguousDeliveryMessage).toBeHidden({ timeout: 10_000 });
    await sendClaim.click();
    const noEmailMessage = page.getByText(
      "Slack did not provide an email address for this member.",
      { exact: true },
    );
    await expect(noEmailMessage).toBeVisible();
    await expect(page.getByText("no_email", { exact: true })).toHaveCount(0);

    await mkdir(artifactsDir, { recursive: true });
    await page.screenshot({
      path: path.join(artifactsDir, "slack-claim-no-email.png"),
      fullPage: true,
    });

    expect(sendBodies).toHaveLength(5);
    for (const [index, body] of sendBodies.entries()) {
      // An identity is keyed by WORKSPACE, not by project — one mapping covers
      // every project the connection reaches — so the claim names the account
      // integration and carries no project at all.
      expect(body).toContain(accountIntegrationId);
      expect(body).not.toContain(projectId);
      expect(body).toContain(index === 0 ? "U_CLAIM_MEMBER" : "U_CLAIM_PENDING");
    }
    await expect(connect).toBeEnabled();
    await page.unroute("**/api/trpc/**");
  });

  test("an admin manages one workspace's user connections through its subview", async ({
    page,
    request,
  }) => {
    await loginViaApi(page, { email: seed.email, password: seed.password });
    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto("/home");
    await openOrgSettings(page, seed.organizationHandle, "integrations");

    const workspaceRow = page
      .locator('[data-testid^="settings-integration-row-"]')
      .filter({ hasText: workspaceId });
    await workspaceRow.click();

    const manager = page.getByTestId("settings-slack-detail");
    await expect(manager.getByTestId("settings-slack-health-check")).toBeVisible();
    await expect(manager.getByTestId("settings-slack-self-serve-switch")).toBeVisible();
    // Where a project's work lands is a property of its binding, so it is read
    // in the Projects table rather than in a routing section of its own.
    await expect(manager).toContainText("Which projects may use this workspace");
    // This fixture's scan has no error, no overflow and no truncation, so the
    // verdict is all the row states. Their populated forms are covered where
    // they are actually seeded, in the rate-limit/collision spec above.
    await expect(manager.getByTestId("settings-slack-collision-status")).toContainText(
      "Name scan queued",
    );

    // Rotation is a form, not a confirm dialog: the consequences are stated
    // beside the fields being filled in, where they can still change the mind
    // of whoever is filling them.
    await manager.getByTestId("settings-slack-reconnect").click();
    const rotationForm = page.getByTestId("settings-slack-rotation-form");
    await expect(rotationForm).toContainText("replaces both the bot token and signing secret");
    await expect(rotationForm).toContainText("entire previous collision result");
    await expect(rotationForm).toContainText("Runtime and workflow routing do not change");
    await rotationForm.getByTestId("settings-slack-rotation-bot-token").fill("replacement-token");
    await rotationForm
      .getByTestId("settings-slack-rotation-signing-secret")
      .fill("replacement-secret");
    await expect(rotationForm.getByTestId("settings-slack-rotation-bot-token")).toHaveAttribute(
      "type",
      "password",
    );
    await expect(
      rotationForm.getByTestId("settings-slack-rotation-signing-secret"),
    ).toHaveAttribute("type", "password");
    await rotationForm.screenshot({
      path: path.join(artifactsDir, "slack-rotation-confirmation.png"),
      animations: "disabled",
      caret: "hide",
    });
    await rotationForm.getByRole("button", { name: "Cancel" }).click();
    await manager.getByTestId("settings-slack-disconnect").click();
    const disconnect = page.getByRole("alertdialog");
    await expect(disconnect).toContainText("Live Slack conversations are completed");
    await expect(disconnect).toContainText("unc history is retained");
    await expect(disconnect).toContainText("Remote Slack canvases may remain");
    await expect(disconnect).not.toContainText(ACTIVE_BOT_TOKEN);
    await expect(disconnect).not.toContainText(SIGNING_SECRET);
    await expectDialogInsideViewport(page, disconnect);
    await disconnect.screenshot({
      path: path.join(artifactsDir, "slack-disconnect-confirmation.png"),
      animations: "disabled",
      caret: "hide",
    });
    await disconnect.getByRole("button", { name: "Cancel" }).click();
    const identities = manager.getByTestId("settings-slack-identities");
    await expect(identities.getByTestId("settings-slack-identities-empty")).toBeVisible();
    await identities.getByTestId("settings-slack-identity-add").click();

    const form = page.getByTestId("settings-slack-identity-form");
    await expect(form).toContainText("More");
    await expect(form).toContainText("Copy member ID");
    const memberId = form.getByTestId("settings-slack-member-id");
    const lookupButton = form.getByTestId("settings-slack-member-lookup");
    await page.route(
      /\/api\/trpc\/directory\.lookupExternalUser(?:\?|$)/,
      async (route) => {
        const error = {
          error: {
            json: {
              message: lookupRefusal,
              code: -32600,
              data: { code: "BAD_REQUEST", httpStatus: 400, path: "directory.lookupExternalUser" },
            },
          },
        };
        await route.fulfill({
          json: new URL(route.request().url()).searchParams.has("batch") ? [error] : error,
        });
      },
      { times: 1 },
    );
    await memberId.fill("U_REFUSED_MEMBER");
    await lookupButton.click();
    await expect(memberId).toHaveAttribute("aria-invalid", "true");
    const id = await memberId.getAttribute("aria-describedby");
    expect(id).toBeTruthy();
    await expect(form.locator(`[id="${id ?? "missing"}"]`)).toHaveText(
      `Could not look up that Slack member: ${lookupRefusal}`,
    );
    await expect(form.getByRole("alert").filter({ hasText: lookupRefusal })).toHaveCount(1);
    await expect(form.getByTestId("settings-slack-lookup-error")).toHaveCount(0);
    await memberId.fill("U_FAKE_MEMBER");
    await expect(memberId).not.toHaveAttribute("aria-invalid", "true");
    await expect(form.getByText(lookupRefusal, { exact: false })).toHaveCount(0);
    await form.getByTestId("settings-slack-member-lookup").click();
    await expect(form.getByTestId("settings-slack-lookup-result")).toContainText("U_FAKE_MEMBER");

    await form.getByTestId("settings-slack-unc-member").click();
    await page.getByRole("option", { name: new RegExp(seed.email) }).click();
    await form.getByTestId("settings-slack-identity-submit").click();
    await expect(page.getByText("Slack identity connected", { exact: true })).toBeVisible();

    const identityRow = page
      .getByTestId("settings-slack-identity-row")
      .filter({ hasText: "U_FAKE_MEMBER" });
    await expect(identityRow).toBeVisible();
    await expect(identityRow).toContainText(seed.email);
    await expect(identityRow).toContainText("Admin mapping");
    await expect(page.getByRole("columnheader", { name: "Mapped by" })).toBeVisible();
    await expect(page.getByRole("columnheader", { name: "Created" })).toHaveCount(0);

    // A different Slack id still collides because one unc user can only hold
    // one identity per workspace. The UI should translate the backend's
    // `already_bound` token instead of surfacing it raw.
    await page.getByTestId("settings-slack-identity-add").click();
    const duplicateForm = page.getByTestId("settings-slack-identity-form");
    await duplicateForm.getByTestId("settings-slack-member-id").fill("U_FAKE_MEMBER_2");
    await duplicateForm.getByTestId("settings-slack-member-lookup").click();
    await expect(duplicateForm.getByTestId("settings-slack-lookup-result")).toContainText(
      "U_FAKE_MEMBER_2",
    );
    await duplicateForm.getByTestId("settings-slack-unc-member").click();
    await page.getByRole("option", { name: new RegExp(seed.email) }).click();
    await duplicateForm.getByTestId("settings-slack-identity-submit").click();
    await expect(
      page.getByText("This Slack member or unc user is already connected in this workspace.", {
        exact: true,
      }),
    ).toBeVisible();
    await duplicateForm.getByRole("button", { name: "Back", exact: true }).click();

    await identityRow.getByTestId("settings-slack-identity-remove").click();
    const confirm = page.getByRole("alertdialog");
    // "in any project" is the point: one mapping covers every project the
    // workspace reaches, so removing it is never a per-project change.
    await expect(confirm).toContainText(
      "Their Slack traffic will no longer carry this unc identity in any project.",
    );
    await confirm.getByTestId("settings-slack-identity-remove-confirm").click();
    await expect(page.getByText("Slack identity disconnected", { exact: true })).toBeVisible();
    await expect(page.getByTestId("settings-slack-identities-empty")).toBeVisible();

    // Back leaves the connection for the organization's integration list — the
    // roster is a PROJECT's people context, so it needs the project's own
    // settings rather than a tab of the modal this subview belongs to.
    await page.getByTestId("settings-modal-back").click();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await openProjectSettings(page, projectId, "general");
    const roster = page.getByTestId("settings-project-roster");
    await roster.getByTestId("settings-project-roster-add").click();
    const rosterForm = page.getByTestId("settings-project-roster-form");
    await rosterForm.getByTestId("settings-project-roster-member").click();
    await page.getByRole("option", { name: new RegExp(seed.email) }).click();
    await rosterForm
      .getByTestId("settings-project-roster-responsibility")
      .fill("Owns launch communication");
    await rosterForm.getByTestId("settings-project-roster-title").fill("Launch lead");
    await rosterForm.getByTestId("settings-project-roster-submit").click();
    const rosterRow = page.getByTestId("settings-project-roster-row");
    await expect(rosterRow).toContainText(seed.email);
    await expect(rosterRow).toContainText("Owns launch communication");
    await expect(rosterRow).toContainText("Launch lead");

    const memberKey = `${String(Date.now()).slice(-8)}${crypto.randomUUID().slice(0, 6)}`;
    const memberSeed = await seedAuthUserAndOrg(request, {
      email: `pw-slack-member-${memberKey}@example.com`,
      password: "password12345",
      handle: `pwslackmember-${memberKey}`,
      organizationHandle: `slack-member-org-${memberKey}`,
    });
    const ownerCookies = await page.context().cookies();
    const ownerClient = createTrpcClient(
      projectBaseURL(),
      ownerCookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
    );
    await ownerClient.invitation.create.mutate({
      accountId: seed.organizationId,
      identifier: memberSeed.email,
      role: "member",
    });
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await backgroundErrors.expectOnly([
      /^tRPC error BAD_REQUEST: The test directory refused this member ID: .*\/api\/trpc\/directory\.lookupExternalUser/,
      /^console: Failed to load resource: the server responded with a status of 409 \(Conflict\)$/,
      /^tRPC 409: .*\/api\/trpc\/directory\.mapIdentity/,
      /^tRPC error CONFLICT: already_bound: .*\/api\/trpc\/directory\.mapIdentity/,
    ]);
    backgroundErrorsChecked = true;
    backgroundErrors.dispose();

    // Cache clearing wakes whichever shell observers remain mounted during
    // the route transition. Their post-session 401 diagnostics depend on the
    // current query mix, so keep transport logging outside that transition and
    // assert the user-visible cache boundary below instead.
    await openAccountSettings(page);
    await page.getByTestId("account-signout").click();
    await page.waitForURL("**/login");
    // Cache teardown is the contract. Whether an active query loses the race
    // to refetch after the session cookie disappears is incidental. The
    // outgoing project directory must not remain painted on the logged-out
    // route either way.
    await expect(page.getByRole("link", { name: projectSlug, exact: true })).toHaveCount(0);
    backgroundErrors = captureBackgroundErrors(page);
    await page.goto(
      `/login?next=${encodeURIComponent(`/invitations/${await readInvitationToken(memberSeed.email)}`)}`,
    );
    await page.getByTestId("login-email").fill(memberSeed.email);
    await page.getByTestId("login-password").fill(memberSeed.password);
    await page.getByTestId("login-submit").click();
    await page.waitForURL("**/invitations/**");
    await page.waitForLoadState("load");
    await page.getByTestId("invitation-confirm-submit").click();
    await page.waitForURL("**/home");
    await page.goto("/home");
    await openProjectSettings(page, projectId, "integrations");

    const memberSlack = page.getByTestId("settings-project-integrations");
    const memberRow = memberSlack
      .locator('[data-testid^="settings-project-integration-row-"]')
      .filter({ hasText: workspaceId });
    // A plain member sees THAT the workspace reaches this project and nothing
    // else. The whole panel is a read-only inventory: credentials, the install
    // sequence, project access and the artifacts are all the organization's,
    // and absent here rather than disabled.
    await expect(memberRow).toBeVisible();
    await expect(memberSlack.getByTestId("settings-slack-copy-manifest")).toHaveCount(0);
    await expect(memberSlack.getByTestId("settings-slack-copy-events")).toHaveCount(0);

    // A plain member reads the roster and manages nothing in it. On General,
    // and checked before the responsive sweep below drops the viewport under
    // `sm`, where the rail testids give way to the mobile tab picker.
    await page.getByTestId("settings-modal-tab-general").click();
    const memberRoster = page.getByTestId("settings-project-roster");
    await expect(memberRoster).toContainText("Owns launch communication");
    await expect(memberRoster.getByTestId("settings-project-roster-add")).toHaveCount(0);
    await expect(memberRoster.getByTestId("settings-project-roster-edit")).toHaveCount(0);
    await expect(memberRoster.getByTestId("settings-project-roster-remove")).toHaveCount(0);
    await page.getByTestId("settings-modal-tab-integrations").click();

    if (originScenario === "healthy") {
      for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: 900 });
        await expect(memberSlack).toBeVisible();
        await expect(memberSlack).not.toContainText(SIGNING_SECRET);
        await expect(memberSlack).not.toContainText(ACTIVE_BOT_TOKEN);
        const tableFits = await memberSlack
          .getByTestId("settings-project-integrations-table")
          .evaluate((table) => table.scrollWidth <= table.clientWidth);
        expect(tableFits).toBe(true);
        await mkdir(artifactsDir, { recursive: true });
        await memberSlack.screenshot({
          path: path.join(artifactsDir, `slack-member-readonly-${String(width)}.png`),
        });
      }
    }
  });

  test("the events route verifies v0 signatures in the real server", async ({ page }) => {
    // Body must be a pre-serialized STRING with an explicit content-type:
    // Playwright sends `application/octet-stream` for string `data` (which
    // `readSlackBody` rejects with 415), and passing an object would re-serialize
    // and break the HMAC, which is computed over the exact raw bytes.
    const body = JSON.stringify({ type: "url_verification", challenge: "e2e-challenge-token" });
    // The route validates the timestamp against the real clock (±5 min).
    const timestamp = String(Math.floor(Date.now() / 1000));
    const url = `/api/integrations/slack/${accountIntegrationId}/events`;

    const accepted = await page.request.post(url, {
      headers: {
        "Content-Type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": slackSignature(body, timestamp, SIGNING_SECRET),
      },
      data: body,
    });
    expect(accepted.status()).toBe(200);
    expect(await accepted.text()).toBe("e2e-challenge-token");

    const rejected = await page.request.post(url, {
      headers: {
        "Content-Type": "application/json",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": slackSignature(body, timestamp, "wrong-secret"),
      },
      data: body,
    });
    expect(rejected.status()).toBe(401);
  });

  test("compiled claim and invitation ErrorPages navigate without a server error", async ({
    page,
  }) => {
    test.skip(originScenario !== "healthy", "compiled navigation smoke runs on the healthy build");

    const claim = await page.goto("/claim/not-a-valid-claim-token");
    expect(claim).not.toBeNull();
    expect(claim?.status() ?? 500).toBeLessThan(500);
    await expect(page.getByText("Link not valid", { exact: true })).toBeVisible();
    await expect(
      page.getByText(
        "This link is invalid or has been removed. Message the bot again to get a fresh one.",
        { exact: true },
      ),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Go home" })).toBeVisible();

    const invitation = await page.goto("/invitations/not-a-valid-invitation-token");
    expect(invitation).not.toBeNull();
    expect(invitation?.status() ?? 500).toBeLessThan(500);
    await expect(page.getByText("Invitation not found", { exact: true })).toBeVisible();
    await expect(
      page.getByText("This invitation link is invalid or has been removed.", { exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Go home" })).toBeVisible();
  });
  test("binding a runtime starts signed Slack work on that runtime without a queue", async ({
    page,
    request,
  }) => {
    await loginViaApi(page, seed);
    const client = createTrpcClient(
      projectBaseURL(),
      (await page.context().cookies()).map((c) => `${c.name}=${c.value}`).join("; "),
    );
    const workspace = {
      team: "T0RUNTIME01",
      bot: "U0RUNTIMEBOT",
      human: "U0RUNTIME01",
      channel: "C0RUNTIME01",
      appId: "A0RUNTIME01",
      signingSecret: SIGNING_SECRET,
    };
    const binding = await client.e2e.seedSlackIntegration.mutate({
      projectId,
      runtimeId: null,
      workflowId,
      externalWorkspaceId: workspace.team,
      botToken: ACTIVE_BOT_TOKEN,
      signingSecret: SIGNING_SECRET,
      botUserId: workspace.bot,
      visualFixture: {
        healthStatus: "healthy",
        healthCheckedAt: FIXED_HEALTH_AT,
        lastInboundEvent: { at: FIXED_EVENT_AT, type: "app_mention", channelId: workspace.channel },
      },
    });
    const suffix = crypto.randomUUID().slice(0, 8);
    const addedProject = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `runtime-binding-${suffix}`,
    });
    const resetProject = await client.projectRemotes.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `runtime-reset-${suffix}`,
    });
    const addedRole = await client.role.create.mutate({
      projectId: addedProject.id,
      name: "Coordinator",
      description: "Runtime binding",
      systemPrompt: "Coordinate",
      agent: { type: "claude", model: "claude" },
    });
    if (!addedRole) throw new Error("missing added role");
    const addedWorkflow = await client.workflow.create.mutate({
      projectId: addedProject.id,
      name: "Runtime-binding",
      coordinatorRoleId: addedRole.id,
      roleIds: [],
    });
    if (!addedWorkflow) throw new Error("missing added workflow");
    await page.goto("/home");
    await openOrgSettings(page, seed.organizationHandle, "integrations");
    await page.getByTestId(`settings-integration-row-${binding.accountIntegrationId}`).click();
    const detail = page.getByTestId("settings-slack-detail");
    const self = await client.user.getSelf.query();
    if (!self) throw new Error("Missing runtime assignee");
    await client.runtime.create.mutate({
      accountId: seed.organizationId,
      assigneeUserId: self.id,
      name: "Slack runtime",
    });
    await detail.getByRole("button", { name: "Add project", exact: true }).click();
    const addForm = page.getByTestId("settings-slack-add-project");
    await expect(
      addForm.getByRole("combobox").first().locator('[data-slot="select-value"]'),
    ).toHaveText("Select a project");
    await expect(
      addForm.getByTestId("settings-slack-runtime").locator('[data-slot="select-value"]'),
    ).toHaveText("Select a runtime");
    await expect(
      addForm.getByRole("combobox").last().locator('[data-slot="select-value"]'),
    ).toHaveText("Select a workflow");
    await addForm.getByRole("combobox").first().click();
    await page.getByRole("option", { name: addedProject.slug, exact: true }).click();
    await addForm.getByTestId("settings-slack-runtime").click();
    await expect(
      page.getByRole("option", { name: "Slack runtime (Dedicated)", exact: true }),
    ).toBeVisible();
    await page.getByRole("option", { name: "Slack runtime (Shared)", exact: true }).click();
    await addForm.getByRole("combobox").last().click();
    await page.getByRole("option", { name: addedWorkflow.name, exact: true }).click();
    await expect(
      addForm.getByRole("combobox").first().locator('[data-slot="select-value"]'),
    ).toHaveText(addedProject.slug);
    await expect(
      addForm.getByTestId("settings-slack-runtime").locator('[data-slot="select-value"]'),
    ).toHaveText("Slack runtime (Shared)");
    await expect(
      addForm.getByRole("combobox").last().locator('[data-slot="select-value"]'),
    ).toHaveText(addedWorkflow.name);
    // Changing the destination must not carry another project's binding choices.
    await addForm.getByRole("combobox").first().click();
    await page.getByRole("option", { name: resetProject.slug, exact: true }).click();
    await expect(
      addForm.getByTestId("settings-slack-runtime").locator('[data-slot="select-value"]'),
    ).toHaveText("Select a runtime");
    await expect(
      addForm.getByRole("combobox").last().locator('[data-slot="select-value"]'),
    ).toHaveText("Select a workflow");
    await expect(addForm.getByRole("button", { name: "Add project", exact: true })).toBeDisabled();
    await addForm.getByRole("combobox").first().click();
    await page.getByRole("option", { name: addedProject.slug, exact: true }).click();
    await addForm.getByTestId("settings-slack-runtime").click();
    await page.getByRole("option", { name: "Slack runtime (Shared)", exact: true }).click();
    await addForm.getByRole("combobox").last().click();
    await page.getByRole("option", { name: addedWorkflow.name, exact: true }).click();
    // Fixture names vary in width; give their masked controls stable edges.
    const maskStyle = await page.addStyleTag({
      content: `
        [data-testid="settings-slack-add-project"] > :first-child [role="combobox"] {
          width: 232px !important;
          flex-shrink: 0 !important;
        }
        [data-testid="settings-slack-runtime"] {
          width: 384px !important;
          flex-shrink: 0 !important;
        }
      `,
    });
    await expect(addForm).toHaveScreenshot("slack-bind-sequence.png", {
      animations: "disabled",
      caret: "hide",
      mask: [addForm.getByRole("combobox").first(), addForm.getByTestId("settings-slack-runtime")],
    });
    await maskStyle.evaluate((element) => element.parentNode?.removeChild(element));
    await addForm.getByRole("button", { name: "Add project", exact: true }).click();
    await expect(addForm).toHaveCount(0);
    await expect(
      detail
        .getByRole("row")
        .filter({ hasText: addedProject.slug })
        .getByTestId("settings-slack-binding-runtime"),
    ).toContainText("Slack runtime");
    const row = detail.getByRole("row").filter({ hasText: projectSlug });
    const picker = row.getByTestId("settings-slack-binding-runtime");
    await expect(picker).toContainText("Needs a runtime");
    await picker.click();
    await page.getByRole("option", { name: "Slack runtime (Shared)", exact: true }).click();
    await expect(picker).toHaveAttribute("data-async", "saved");
    await expect(picker).toContainText("Slack runtime");
    await expect(row.getByRole("button", { name: "Save", exact: true })).toHaveCount(0);
    await client.directory.mapIdentity.mutate({
      accountIntegrationId: binding.accountIntegrationId,
      externalUserId: workspace.human,
      userId: self.id,
    });
    // Start work on the newly bound default project. An existing loop retains
    // its published revision independently of edits to the binding defaults.
    const installation = await client.directory.getAccountIntegration.query({
      id: binding.accountIntegrationId,
    });
    expect(installation.bindings.find((item) => item.id === binding.id)).toMatchObject({
      runtimeId: runtime.runtimeId,
    });
    await client.directory.setDefaultProject.mutate({
      accountIntegrationId: binding.accountIntegrationId,
      accessRevision: installation.accessRevision,
      projectId: addedProject.id,
    });
    const addedBinding = installation.bindings.find((item) => item.projectId === addedProject.id);
    if (!addedBinding) throw new Error("Missing newly added Slack binding");
    const target = { projectId: addedProject.id, integrationId: addedBinding.id };
    await client.e2e.setSlackFakeChannelMembers.mutate({
      ...target,
      channel: workspace.channel,
      members: [workspace.bot, workspace.human],
    });
    const threadTs = "1931000100.000100";
    await client.e2e.setSlackFakeThread.mutate({
      ...target,
      channelId: workspace.channel,
      rootTs: threadTs,
      messages: [{ ts: threadTs, userId: workspace.human, text: "Start on the bound runtime" }],
    });
    const baseline = runtime.commands().length;
    await postSignedSlack(
      request,
      workspace,
      binding.accountIntegrationId,
      "events",
      slackMentionEventBody(workspace, {
        eventId: "Ev-runtime-binding",
        threadTs,
        eventTs: threadTs,
        text: "Start on the bound runtime",
      }),
    );
    const mention = (await client.loop.list.query({ projectId: target.projectId })).find(
      (loop) => loop.systemKey === `slack:${binding.accountIntegrationId}:mention`,
    );
    if (!mention) throw new Error("missing Slack runtime loop");
    expect(mention.revision).toMatchObject({ runtimeId: runtime.runtimeId });
    let taskId = "";
    await expect
      .poll(
        async () => {
          taskId =
            (await client.loop.listEvents.query({ loopId: mention.id })).events.find(
              (event) => event.decision === "created",
            )?.taskId ?? "";
          return taskId;
        },
        { timeout: 60000 },
      )
      .not.toBe("");
    await expect
      .poll(
        async () =>
          (await client.task.snapshot.query({ projectId: target.projectId, taskId }))?.taskState
            .phase,
        { timeout: 60000 },
      )
      .not.toBe("setup");
    expect(await client.task.get.query({ projectId: target.projectId, id: taskId })).toMatchObject({
      runtimeId: runtime.runtimeId,
    });
    const coordinator = (
      await client.e2e.agentRows.query({ projectId: target.projectId, taskId })
    ).agents.find((agent) => agent.wireName === "coordinator");
    expect(coordinator).toMatchObject({ runtimeId: runtime.runtimeId });
    await expect
      .poll(() =>
        runtime
          .commands()
          .slice(baseline)
          .some(
            ({ command }) =>
              command.type === "SpawnAgent" && Number(command.agentId) === coordinator?.id,
          ),
      )
      .toBe(true);
  });
});
