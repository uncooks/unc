import { expect, test } from "@playwright/test";

import { createTrpcClient } from "./helpers/trpc-client";
import { loginViaApi } from "./helpers/login";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { openProjectSettings } from "./helpers/sidebar";

test("edits a text model matcher and project harness settings without a runtime", async ({
  page,
  request,
}) => {
  const unique = `${String(Date.now()).slice(-8)}${crypto.randomUUID().slice(0, 6)}`;
  const password = "password12345";
  const user = await seedAuthUserAndOrg(request, {
    email: `models-${unique}@example.com`,
    password,
    handle: `models${unique.slice(0, 9)}`,
    organizationHandle: `models-org-${unique}`,
  });
  await loginViaApi(page, { email: user.email, password });
  const cookies = await page.context().cookies();
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const client = createTrpcClient(
    baseURL,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: user.organizationId,
    slug: `models-${unique}`,
  });
  if (!project) throw new Error("Project was not created");

  await page.goto("/home");
  await openProjectSettings(page, project.id, "models");
  await page.getByTestId("settings-add-project-model").click();
  await page.locator("#project-model-match").fill("sol, astra");
  await page.getByRole("button", { name: "See currently matching models" }).hover();
  await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
    "Eligible runtimes have no advertised models.",
  );
  await page.getByRole("button", { name: "Create" }).click();
  await expect(page.getByTestId("project-model-row")).toContainText("sol, astra");

  const harnesses = page.getByTestId("settings-harnesses-section");
  await expect(harnesses).toContainText("Auto memory");
  await expect(harnesses).toContainText("Remote Control");
  const agentView = harnesses.getByRole("switch", { name: "Agent view (always off)" });
  await expect(agentView).not.toBeChecked();
  await expect(agentView).toBeDisabled();
  await expect(harnesses.getByRole("switch", { name: "claude commitAttribution" })).toBeChecked();
  await harnesses.getByRole("switch", { name: "claude workflows" }).click();
  await expect(harnesses.getByRole("switch", { name: "claude workflows" })).toBeChecked();
  const outputStyle = harnesses.getByRole("combobox", { name: "claude outputStyle" });
  await expect(outputStyle).toContainText("Default");
  await outputStyle.click();
  await page.getByRole("option", { name: "Concise" }).click();
  await expect(outputStyle).toContainText("Concise");

  const adapter = harnesses.getByTestId("settings-harnesses-adapter");
  await adapter.getByRole("button", { name: "Codex" }).click();
  await expect(harnesses.getByText("Memory", { exact: true })).toBeVisible();
  const codexMemory = harnesses.getByRole("switch", { name: "Memory (always off)" });
  await expect(codexMemory).not.toBeChecked();
  await expect(codexMemory).toBeDisabled();
  await adapter.getByRole("button", { name: "OpenCode" }).click();
  await expect(harnesses.getByText("Session sharing")).toBeVisible();
  const sessionSharing = harnesses.getByRole("switch", { name: "Session sharing (always off)" });
  await expect(sessionSharing).not.toBeChecked();
  await expect(sessionSharing).toBeDisabled();
  await harnesses.getByRole("button", { name: "Edit configuration" }).click();
  await page.locator("#harness-native").fill('{"formatter":{"prettier":true}}');
  await page.getByTestId("harness-advanced-form").getByRole("button", { name: "Save" }).click();

  await expect
    .poll(async () => (await client.project.get.query({ id: project.id })).harnessSettings)
    .toMatchObject({
      version: 1,
      claude: { workflows: true, outputStyle: "concise" },
      opencode: { native: { formatter: { prettier: true } } },
    });
});

test("previews matching models from every Dedicated runtime in all model filter editors", async ({
  page,
  request,
}) => {
  test.setTimeout(90_000);
  const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  const password = "password12345";
  const user = await seedAuthUserAndOrg(request, {
    email: `csv-${unique}@example.com`,
    password,
    handle: `csv${unique}`,
    organizationHandle: `csv-org-${unique}`,
  });
  await loginViaApi(page, { email: user.email, password });
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const client = createTrpcClient(
    baseURL,
    (await page.context().cookies()).map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const project = await client.projectRemotes.createForAccount.mutate({
    accountId: user.organizationId,
    slug: `csv-${unique}`,
  });
  if (!project) throw new Error("Project was not created");
  const self = await client.user.getSelf.query();
  if (!self) throw new Error("Missing runtime assignee");
  const connected: FakeRuntime[] = [];
  try {
    for (const [index, models] of [
      ["gpt-6-sol", "gpt-6-luna"],
      ["gpt-6-sol", "gpt-6-astra"],
    ].entries()) {
      const created = await client.runtime.create.mutate({
        name: `csv-runtime-${String(index)}`,
        accountId: user.organizationId,
        assigneeUserId: self.id,
      });
      const runtime = await connectFakeRuntime(client, baseURL, {
        created,
        availableAdapters: [
          { id: "codex", name: "Codex", models: models.map((id) => ({ id, efforts: [] })) },
        ],
      });
      connected.push(runtime);
    }
    const offline = connected.pop();
    if (!offline) throw new Error("Offline fixture missing");
    await offline.close();
    await expect
      .poll(
        async () =>
          (await client.runtime.listDedicatedToMe.query()).find(
            (runtime) => runtime.id === offline.runtimeId,
          )?.status,
      )
      .toBe("disconnected");
    await page.goto("/home");
    await openProjectSettings(page, project.id, "models");
    for (const editor of [
      { add: "settings-add-project-model", field: "project-model-match" },
      { add: "settings-add-prompt-rule", field: "prompt-rule-model" },
      { add: "settings-add-command-denial", field: "command-denial-model" },
    ]) {
      if (editor.field === "command-denial-model")
        await page.getByTestId("settings-modal-tab-behavior").click();
      await page.getByTestId(editor.add).click();
      const field = page.locator(`#${editor.field}`);
      const trigger = page.getByRole("button", { name: "See currently matching models" });
      await field.fill(" SOL, astra, sol, ");
      await page.getByTestId("model-match-help").hover();
      await expect(page.locator('[data-slot="tooltip-content"]')).toBeHidden();
      await trigger.hover();
      await expect(page.getByTestId("matching-models").locator("li")).toHaveText([
        "codex / gpt-6-astra",
        "codex / gpt-6-sol",
      ]);
      await field.fill("unavailable-model");
      await trigger.hover();
      await expect(page.locator('[data-slot="tooltip-content"]')).toContainText(
        "No currently matching models.",
      );
      await field.fill("");
      await trigger.focus();
      await expect(page.getByTestId("matching-models").locator("li")).toHaveText([
        "codex / gpt-6-astra",
        "codex / gpt-6-luna",
        "codex / gpt-6-sol",
      ]);
      await page.getByRole("button", { name: "Cancel", exact: true }).click();
    }
  } finally {
    for (const runtime of connected) await runtime.close();
  }
});
