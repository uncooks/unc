import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { seedAuthUserAndOrg } from "./seed-auth-user";
import { createTrpcClient } from "./trpc-client";
import { openAccountSettings } from "./sidebar";
import { scriptForgeIdentity, type FakeForgeIdentity } from "./fake-forge-oauth";

export async function seedForgeUser(request: APIRequestContext, label: string) {
  const unique = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
  return seedAuthUserAndOrg(request, {
    email: `${label}-${unique}@example.com`,
    password: "password12345",
    handle: `${label}-${unique}`,
    organizationHandle: `${label}-org-${unique}`,
  });
}

export async function forgeClient(page: Page) {
  const cookies = await page.context().cookies();
  return createTrpcClient(
    new URL(page.url()).origin,
    cookies.map(({ name, value }) => `${name}=${value}`).join("; "),
  );
}

export async function registerGitlabInstance(page: Page, accountId: string) {
  const client = await forgeClient(page);
  const origin = process.env.UNC_E2E_FORGE_OAUTH_ORIGIN;
  if (!origin) throw new Error("Run OAuth journeys through pnpm test:e2e");
  const reservation = await client.accountGitlabInstance.prepare.mutate({ accountId });
  await client.accountGitlabInstance.create.mutate({
    accountId,
    id: reservation.id,
    hostUrl: origin,
    applicationId: "e2e-self-hosted-client",
    clientSecret: "e2e-self-hosted-secret",
  });
  return { id: reservation.id, providerId: `gitlab:${reservation.id}`, origin };
}

export function forgeIdentity(email: string | null, login: string): FakeForgeIdentity {
  return {
    id: 1 + (crypto.getRandomValues(new Uint32Array(1))[0] ?? 0),
    email,
    login,
    verified: true,
  };
}

export async function linkForge(page: Page, providerId: string, identity: FakeForgeIdentity) {
  await scriptForgeIdentity(page, identity);
  await page
    .getByTestId(`linked-account-${providerId}`)
    .getByRole("button", { name: "Link", exact: true })
    .click();
  await expect(page.getByTestId(`linked-account-${providerId}`)).toContainText(
    `@${identity.login}`,
  );
  await expect(
    page
      .getByTestId(`linked-account-${providerId}`)
      .getByRole("button", { name: "Unlink", exact: true }),
  ).toBeVisible();
}

export async function signOutViaUi(page: Page) {
  await page.goto("/home");
  await openAccountSettings(page);
  await page.getByRole("button", { name: "Sign out", exact: true }).click();
  await page.waitForURL(/\/login(?:\?|$)/);
}
