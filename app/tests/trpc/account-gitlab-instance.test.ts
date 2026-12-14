import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import { getAuth } from "@/server/auth/auth";
import { readAuthConfigRevision, bumpAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { decryptGitlabInstanceSecret } from "@/server/app-secrets";
import {
  accountIntegrations,
  credentialAccounts,
  gitlabInstanceIdReservations,
  members,
} from "@/server/db/schema";
import { gitlabInstanceConfigSchema } from "@/server/db/json-types";
import {
  loadGitlabInstance,
  loadGitlabInstances,
} from "@/server/integrations/gitlab-instance/storage";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { signUpAndCreateOrganization } from "../helpers/fixtures";

let db: TestDb;
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let accountId: string;
let userId: string;
let caller: ReturnType<typeof appRouter.createCaller>;
beforeEach(async () => {
  ({ db, pglite } = await createTestDatabase());
  const signedIn = await signUpAndCreateOrganization({
    auth: await getAuth(),
    email: "gitlab@example.com",
    password: "password12345",
    handle: "gitlab",
    organizationHandle: "gitlab-org",
  });
  accountId = signedIn.organizationId;
  userId = signedIn.userId;
  caller = appRouter.createCaller(await createTRPCContext(signedIn.headers));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  resetServerEnvCache();
  await destroyTestDatabase(pglite);
});
async function prepare() {
  return caller.accountGitlabInstance.prepare({ accountId });
}
async function create(id: string, hostUrl = "https://8.8.8.8:8443") {
  return caller.accountGitlabInstance.create({
    accountId,
    id,
    hostUrl,
    applicationId: "app-id",
    clientSecret: "client-secret-abcd",
  });
}

describe("accountGitlabInstance", () => {
  it("reserves an id, stores encrypted credentials, returns redacted fields and removes links by cascade", async () => {
    expect(await readAuthConfigRevision(db)).toBe(0);
    const prepared = await prepare();
    expect(prepared.redirectUri).toBe(
      `http://localhost:3000/api/auth/callback/gitlab:${prepared.id}`,
    );
    expect(prepared.id).toMatch(/^[a-f0-9-]{36}$/);
    const result = await create(prepared.id);
    expect(result).toMatchObject({
      id: prepared.id,
      provider: "gitlab_instance",
      host: "8.8.8.8:8443",
      applicationId: "app-id",
      secretLast4: "abcd",
      health: "configured",
    });
    const [row] = await db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, prepared.id));
    const config = gitlabInstanceConfigSchema.parse(row?.config);
    expect(config.clientSecretCiphertext).toMatch(/^as1\./);
    expect(decryptGitlabInstanceSecret(prepared.id, config.clientSecretCiphertext)).toBe(
      "client-secret-abcd",
    );
    expect(() =>
      decryptGitlabInstanceSecret("another-id", config.clientSecretCiphertext),
    ).toThrow();
    expect(await loadGitlabInstances(db)).toEqual([
      {
        id: prepared.id,
        accountId,
        host: "8.8.8.8:8443",
        applicationId: "app-id",
        clientSecret: "client-secret-abcd",
      },
    ]);
    expect(await loadGitlabInstance(db, prepared.id)).toMatchObject({
      clientSecret: "client-secret-abcd",
    });
    expect(await readAuthConfigRevision(db)).toBe(1);
    const view = await caller.directory.getAccountIntegration({ id: prepared.id });
    expect(view).toMatchObject({
      host: "8.8.8.8:8443",
      health: "configured",
      signInOnly: true,
      events: { status: "not_applicable" },
    });
    const list = await caller.directory.listAccountIntegrations({ accountId });
    for (const dto of [result, view, list]) {
      const json = JSON.stringify(dto);
      expect(json).not.toContain("client-secret-abcd");
      expect(json).not.toContain("Ciphertext");
      expect(json).not.toContain("as1.");
    }
    const link = { id: "forge-link", providerId: `gitlab:${prepared.id}`, accountId: "42", userId };
    await db.insert(credentialAccounts).values(link);
    expect(
      (await db.select().from(credentialAccounts).where(eq(credentialAccounts.id, link.id)))[0]
        ?.gitlabInstanceId,
    ).toBe(prepared.id);
    expect(await caller.accountGitlabInstance.remove({ integrationId: prepared.id })).toEqual({
      removed: true,
    });
    expect(
      await db.select().from(credentialAccounts).where(eq(credentialAccounts.id, link.id)),
    ).toHaveLength(0);
    expect(await readAuthConfigRevision(db)).toBe(2);
    expect(await loadGitlabInstance(db, prepared.id)).toBeNull();
    await expect(db.insert(credentialAccounts).values(link)).rejects.toThrow();
    await expect(create(prepared.id)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "invalid_reservation",
    });
    expect(
      await db.select().from(credentialAccounts).where(eq(credentialAccounts.id, link.id)),
    ).toHaveLength(0);
  });

  it("rejects duplicate hosts and unknown, consumed or foreign reservations without incrementing the revision", async () => {
    const first = await prepare();
    await create(first.id);
    await expect(create(first.id, "8.8.4.4")).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "invalid_reservation",
    });
    await expect(create(crypto.randomUUID())).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "invalid_reservation",
    });
    const duplicate = await prepare();
    await expect(create(duplicate.id)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "host_exists",
    });
    const [reservation] = await db
      .select()
      .from(gitlabInstanceIdReservations)
      .where(eq(gitlabInstanceIdReservations.id, duplicate.id));
    expect(reservation?.consumedAt).toBeNull();
    const other = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "other@example.com",
      password: "password12345",
      handle: "other",
      organizationHandle: "other-org",
    });
    const otherCaller = appRouter.createCaller(await createTRPCContext(other.headers));
    const foreign = await otherCaller.accountGitlabInstance.prepare({
      accountId: other.organizationId,
    });
    await expect(create(foreign.id)).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "invalid_reservation",
    });
    await expect(
      otherCaller.accountGitlabInstance.create({
        accountId,
        id: foreign.id,
        hostUrl: "8.8.4.4",
        applicationId: "app",
        clientSecret: "secret",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      otherCaller.accountGitlabInstance.remove({ integrationId: first.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      otherCaller.directory.getAccountIntegration({ id: first.id }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await readAuthConfigRevision(db)).toBe(1);
  });

  it("admits a private registration only under the effective instance policy", async () => {
    vi.stubEnv("UNC_INSTANCE_ADMIN_EMAILS", "gitlab@example.com");
    resetServerEnvCache();
    await caller.instanceAdmin.privateForgeHosts.set({
      rules: [
        { hostname: "10.1.2.3", cidrs: ["10.0.0.0/8"] },
        { hostname: "10.1.2.4", cidrs: ["10.0.0.0/8"] },
      ],
    });
    await expect(create((await prepare()).id, "10.1.2.3")).resolves.toMatchObject({
      host: "10.1.2.3",
    });
    await caller.instanceAdmin.privateForgeHosts.set({ rules: [] });
    const { id } = await prepare();
    await expect(create(id, "10.1.2.4")).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "private_host_not_allowed",
    });
    await caller.instanceAdmin.privateForgeHosts.set({
      rules: [{ hostname: "10.1.2.4", cidrs: ["10.1.0.0/16"] }],
    });
    await expect(create(id, "10.1.2.4")).resolves.toMatchObject({ host: "10.1.2.4" });
  });

  it("requires account admin and refuses private hosts and invalid host forms", async () => {
    const prepared = await prepare();
    for (const hostUrl of ["10.1.2.3", "127.0.0.1", "169.254.169.254", "[::1]"]) {
      await expect(create(prepared.id, hostUrl)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "private_host_not_allowed",
      });
    }
    for (const hostUrl of [
      "http://gitlab.example.com",
      "https://gitlab.example.com/path",
      "https://user@gitlab.example.com",
      "https://gitlab.example.com?q=1",
      "gitlab.example.com#",
      "gitlab.example.com.",
      "https://*.example.com",
      "https://gitlab..example.com",
    ]) {
      await expect(create(prepared.id, hostUrl)).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "invalid_gitlab_host",
      });
    }
    await db
      .update(members)
      .set({ role: "member" })
      .where(and(eq(members.organizationId, accountId), eq(members.userId, userId)));
    await expect(prepare()).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(create(prepared.id)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await readAuthConfigRevision(db)).toBe(0);
  });

  it("cleans expired unconsumed reservations and retains consumed ids", async () => {
    const date = new Date(Date.now() - 2 * 86_400_000);
    await db.insert(gitlabInstanceIdReservations).values([
      { id: "expired", accountId, createdAt: date },
      { id: "consumed", accountId, createdAt: date, consumedAt: date },
    ]);
    await prepare();
    const rows = await db.select().from(gitlabInstanceIdReservations);
    expect(rows.some((row) => row.id === "expired")).toBe(false);
    expect(rows.some((row) => row.id === "consumed")).toBe(true);
  });

  it("rolls back revision bumps with the provider transaction", async () => {
    await expect(
      db.transaction(async (tx) => {
        await bumpAuthConfigRevision(tx);
        throw new Error("rollback");
      }),
    ).rejects.toThrow("rollback");
    expect(await readAuthConfigRevision(db)).toBe(0);
    await db.transaction(async (tx) => {
      await bumpAuthConfigRevision(tx);
      await bumpAuthConfigRevision(tx);
    });
    expect(await readAuthConfigRevision(db)).toBe(2);
  });
});

it("cascades an organization's GitLab instances, reservations and links and bumps the revision", async () => {
  const prepared = await prepare();
  await create(prepared.id);
  await db.insert(credentialAccounts).values({
    id: "organization-link",
    providerId: `gitlab:${prepared.id}`,
    accountId: "42",
    userId,
  });
  await caller.account.delete({ accountId });
  expect(await loadGitlabInstances(db)).toEqual([]);
  expect(await db.select().from(gitlabInstanceIdReservations)).toEqual([]);
  expect(
    await db
      .select()
      .from(credentialAccounts)
      .where(eq(credentialAccounts.id, "organization-link")),
  ).toEqual([]);
  expect(await readAuthConfigRevision(db)).toBe(2);
});
