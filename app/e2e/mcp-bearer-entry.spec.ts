import { expect, test } from "@playwright/test";
import { behavioralScenario } from "./helpers/behavioral-runtime";
import { loginViaApi } from "./helpers/login";
import { seedScenario } from "./helpers/scenario";
import { enterMcpBearer } from "./helpers/secret-entry";

const BEARER = "synthetic-mcp-bearer-sealed-entry-54b7cf31";

test("MCP bearer UI stores ciphertext and exposes only last4", async ({ page }, info) => {
  test.setTimeout(180_000);
  const baseURL = info.project.use.baseURL;
  if (!baseURL) throw new Error("Missing baseURL");
  const unique = crypto.randomUUID().slice(0, 8);
  const scenario = behavioralScenario(unique);
  const seeded = await seedScenario(baseURL, scenario);
  await loginViaApi(page, seeded.user);
  expect(
    (await seeded.client.e2e.inspectSecrets.query({ accountId: seeded.user.accountId })).secrets,
  ).toEqual([]);
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("accountMcp.create")) writes.push(request.postData() ?? "");
  });
  await enterMcpBearer(page, scenario.user.organizationHandle, "sealed-bearer", BEARER);
  expect(writes).toHaveLength(1);
  expect(writes[0]).toContain("envelope");
  expect(writes[0]).not.toContain(BEARER);
  await page
    .getByTestId("settings-account-integrations-table")
    .getByText("sealed-bearer", { exact: true })
    .click();
  const detail = page.getByTestId("settings-mcp-detail");
  await expect(detail).toContainText(`Bearer: ••••${BEARER.slice(-4)}`);
  await expect(detail).not.toContainText(BEARER);
  await detail.getByRole("button", { name: "Edit server", exact: true }).click();
  const input = page.getByLabel("MCP bearer token");
  await expect(input).toHaveValue("");
  await expect(input).toHaveAttribute("placeholder", `••••${BEARER.slice(-4)}`);
  const stored = await seeded.client.e2e.inspectSecrets.query({ accountId: seeded.user.accountId });
  expect(stored.droppedColumnsPresent).toEqual([]);
  expect(stored.secrets).toHaveLength(1);
  expect(stored.secrets[0]).toMatchObject({
    scope: "account",
    name: "mcp_bearer_token",
    last4: BEARER.slice(-4),
  });
  expect(stored.secrets[0]?.kid).toBeTruthy();
  expect(stored.secrets[0]?.ciphertext).toBeTruthy();
  expect(JSON.stringify(stored)).not.toContain(BEARER);
});
