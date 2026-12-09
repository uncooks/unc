import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { expectAppSecretEnvelope } from "./helpers/app-secrets";
import { loginViaApi } from "./helpers/login";
import { seedAuthUserAndOrg } from "./helpers/seed-auth-user";
import { createTrpcClient } from "./helpers/trpc-client";

test("push subscribe and upsert store encrypted auth while device operations preserve the subscription", async ({
  page,
}) => {
  const baseURL = test.info().project.use.baseURL;
  if (!baseURL) throw new Error("Playwright baseURL is not set");
  const unique = randomUUID().replaceAll("-", "").slice(0, 12);
  const seed = await seedAuthUserAndOrg(page.request, {
    email: `pw-kms-push-${unique}@example.com`,
    password: "password12345",
    handle: `kmspush-${unique}`,
    organizationHandle: `kms-push-${unique}`,
  });
  await loginViaApi(page, seed);
  const cookies = await page.context().cookies();
  const client = createTrpcClient(
    baseURL,
    cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; "),
  );
  const endpoint = `https://push.example.test/subscription/${unique}`;
  const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 7)]).toString("base64url");
  const auth = Buffer.alloc(16, 8).toString("base64url");
  const updatedAuth = Buffer.alloc(16, 9).toString("base64url");
  expect(
    await client.pushSubscriptions.subscribe.mutate({
      endpoint,
      keys: { p256dh, auth },
      userAgent: "KMS synthetic push device",
    }),
  ).toEqual({ ok: true });
  const first = await client.e2e.inspectAppSecrets.query({ accountId: seed.organizationId });
  expect(first.pushSubscriptions).toHaveLength(1);
  const stored = first.pushSubscriptions[0];
  if (!stored) throw new Error("Stored push subscription missing");
  expect(stored.endpoint).toBe(endpoint);
  expect(stored.p256dh).toBe(p256dh);
  expectAppSecretEnvelope(stored.auth, auth);
  expect(first.droppedColumnsPresent).toEqual([]);
  const devices = await client.pushSubscriptions.listDevices.query();
  expect(devices).toHaveLength(1);
  expect(devices[0]?.id).toBe(stored.id);
  expect(devices[0]?.userAgent).toBe("KMS synthetic push device");
  expect(JSON.stringify(devices)).not.toContain(stored.auth);
  expect(JSON.stringify(devices)).not.toContain(auth);

  await client.pushSubscriptions.subscribe.mutate({
    endpoint,
    keys: { p256dh, auth: updatedAuth },
    userAgent: "KMS refreshed push device",
  });
  const second = await client.e2e.inspectAppSecrets.query({ accountId: seed.organizationId });
  expect(second.pushSubscriptions).toHaveLength(1);
  const refreshed = second.pushSubscriptions[0];
  if (!refreshed) throw new Error("Refreshed push subscription missing");
  expect(refreshed.id).toBe(stored.id);
  expectAppSecretEnvelope(refreshed.auth, updatedAuth);
  expect(refreshed.auth).not.toBe(stored.auth);
  expect(second.droppedColumnsPresent).toEqual([]);
  const refreshedDevices = await client.pushSubscriptions.listDevices.query();
  expect(refreshedDevices).toHaveLength(1);
  expect(refreshedDevices[0]?.id).toBe(stored.id);
  expect(refreshedDevices[0]?.userAgent).toBe("KMS refreshed push device");

  expect(await client.pushSubscriptions.unsubscribe.mutate({ endpoint })).toEqual({ ok: true });
  expect(await client.pushSubscriptions.listDevices.query()).toEqual([]);
  expect(
    (await client.e2e.inspectAppSecrets.query({ accountId: seed.organizationId }))
      .pushSubscriptions,
  ).toEqual([]);
});
