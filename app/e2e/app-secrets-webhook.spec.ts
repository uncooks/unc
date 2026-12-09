import { connectFakeRuntime, type FakeRuntime } from "./helpers/fake-runtime";
import { fakeGitLabRuntimeResults } from "./helpers/fake-gitlab-runtime";
import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectAppSecretEnvelope } from "./helpers/app-secrets";
import { startFakeGitLabProvider } from "./helpers/fake-gitlab";
import { createGitLabWebhooks } from "./helpers/gitlab-webhooks";
import { loginViaApi } from "./helpers/login";
import { sealForAccount } from "./helpers/sealed-secrets";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";

test("GitLab registration stores ciphertext and verifies deliveries with the saved secret", async ({
  page,
}) => {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const unique = randomUUID().replaceAll("-", "").slice(0, 12);
  const seed = await seedAuthUserAndOrg(page.request, {
    email: `pw-kms-hook-${unique}@example.com`,
    password: "password12345",
    handle: `kmshook-${unique}`,
    organizationHandle: `kms-hook-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    baseURL,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const provider = await startFakeGitLabProvider();
  let runtime: FakeRuntime | undefined;
  try {
    runtime = await connectFakeRuntime(client, baseURL, {
      ackCommands: true,
      capabilities: [],
      results: { ProviderOp: fakeGitLabRuntimeResults(provider) },
    });
    const project = await client.project.createForAccount.mutate({
      accountId: seed.organizationId,
      slug: `kms-hook-${unique}`,
      repoUrl: provider.repoUrl,
      defaultBranch: "main",
      gitProvider: "gitlab",
      gitToken: await sealForAccount(
        client,
        seed.organizationId,
        "loopback-fixture-token",
        provider.repoUrl,
      ),
    });
    if (!project) throw new Error("Project creation failed");
    const hooks = createGitLabWebhooks({ provider, baseURL });
    const registration = await hooks.ensureRegistered(client, project.id);
    expect(registration.token).toMatch(/^whsec_[A-Za-z0-9+/]{43}=$/);
    const stored = await client.e2e.inspectAppSecrets.query({
      accountId: seed.organizationId,
      projectId: project.id,
    });
    expect(stored.projects).toHaveLength(1);
    const row = stored.projects[0];
    if (!row?.webhookSecret) throw new Error("Webhook ciphertext missing");
    expect(row.id).toBe(project.id);
    expectAppSecretEnvelope(row.webhookSecret, registration.token);
    expect(stored.droppedColumnsPresent).toEqual([]);

    const delivery = await hooks.deliver(hooks.pushHook());
    expect(delivery.status).toBe(200);
    const rejected = await fetch(delivery.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-gitlab-event": delivery.event,
        "x-gitlab-event-uuid": randomUUID(),
        "x-gitlab-token": "wrong-webhook-secret",
      },
      body: delivery.body,
    });
    expect(rejected.status).toBe(401);
    expect(await rejected.json()).toEqual({ error: "invalid token" });
    provider.assertNoErrors();
  } finally {
    await runtime?.close();
    await provider.close();
  }
});
