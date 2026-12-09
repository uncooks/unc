import { TOOLCHAINS_PREPARING_MAX } from "@/server/runtime/toolchains-install-status";
import { readFileSync } from "node:fs";
import * as signals from "@/server/engine/user-signals";
import { OPENCODE_AUTH_CAPABILITY, TOOLCHAINS_CAPABILITY } from "@/server/runtime/protocol";
import snapshot from "@/server/runtime/mise-registry.snapshot.json";
import { describe, expect, it, vi, type MockInstance } from "vitest";
import { ulid } from "ulid";
import { getAuth } from "@/server/auth/auth";
import { manualSignUp } from "@/server/auth/manual-signup";
import { getDb } from "@/server/db/client";
import {
  members,
  runtimes,
  runtimeToolchains,
  runtimeSignalReceiptRetention,
  sessions,
} from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase, observeTestDatabase } from "../helpers/db";
import { signInEmail, signUpAndCreateOrganization } from "../helpers/fixtures";
import { eq } from "drizzle-orm";
import { seedRuntimeEnv } from "../helpers/secrets";

/**
 * Sign up a second user, add them as member of the given org with the
 * specified role, point their session to that org, and return a caller.
 */
async function makeCallerForRole(opts: {
  email: string;
  password: string;
  handle: string;
  organizationId: string;
  role: "admin" | "member";
}) {
  const auth = await getAuth();
  const db = getDb();

  await manualSignUp(db, {
    email: opts.email,
    password: opts.password,
    handle: opts.handle,
  });

  const headers = new Headers();
  const signInHeaders = await signInEmail({ auth, email: opts.email, password: opts.password });
  const cookie = signInHeaders.get("cookie");
  if (cookie) headers.set("cookie", cookie);

  const session = await auth.api.getSession({ headers });
  if (!session) throw new Error("no session after sign-in");

  await db.insert(members).values({
    id: crypto.randomUUID(),
    organizationId: opts.organizationId,
    userId: session.user.id,
    role: opts.role,
    createdAt: new Date(),
  });

  await db
    .update(sessions)
    .set({ activeOrganizationId: opts.organizationId })
    .where(eq(sessions.id, session.session.id));

  const ctx = await createTRPCContext(headers);
  return { caller: appRouter.createCaller(ctx), userId: session.user.id };
}

describe("runtime.listForAccount", () => {
  it("returns Dedicated inventory without sensitive detail for a non-manager", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "inventory-owner@example.com",
        password: "password12345",
        handle: "inventory-owner",
        organizationHandle: "inventory-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const owner = appRouter.createCaller(ctx);
      const { caller: assignee, userId: assigneeUserId } = await makeCallerForRole({
        email: "inventory-assignee@example.com",
        password: "password12345",
        handle: "inventory-assignee",
        organizationId,
        role: "member",
      });
      const shared = await owner.runtime.create({ accountId: organizationId, name: "shared" });
      const dedicated = await owner.runtime.create({
        accountId: organizationId,
        assigneeUserId,
        name: "dedicated",
        toolchains: [{ tool: "jq", version: "1.7.1" }],
      });
      for (const runtimeId of [shared.id, dedicated.id])
        await seedRuntimeEnv(db, {
          accountId: organizationId,
          runtimeId,
          env: { TEST_KEY: "synth-runtime-key" },
        });
      const sharedRedaction = {
        redactionNeedleCount: 4,
        redactionNeedleBytes: 72,
        redactionFull: false,
      };
      const dedicatedRedaction = {
        redactionNeedleCount: 6,
        redactionNeedleBytes: 142,
        redactionFull: true,
      };
      await db.update(runtimes).set(sharedRedaction).where(eq(runtimes.id, shared.id));
      await db
        .update(runtimes)
        .set({
          ...dedicatedRedaction,
          toolchainsErrorTail: "sensitive error output",
          capabilities: [OPENCODE_AUTH_CAPABILITY],
        })
        .where(eq(runtimes.id, dedicated.id));
      const { caller: member } = await makeCallerForRole({
        email: "inventory-member@example.com",
        password: "password12345",
        handle: "inventory-member",
        organizationId,
        role: "member",
      });
      const list = { accountId: organizationId };
      const memberRows = await member.runtime.listForAccount(list);
      expect(memberRows).toHaveLength(2);
      expect(memberRows.find(({ id }) => id === shared.id)).toMatchObject({
        kind: "shared",
        assignee: null,
        env: [{ name: "TEST_KEY" }],
        permissions: { manage: false, admin: false },
        ...sharedRedaction,
      });
      const inventory = memberRows.find(({ id }) => id === dedicated.id);
      expect(inventory).toMatchObject({
        accountId: organizationId,
        kind: "dedicated",
        assignee: { id: assigneeUserId },
        permissions: { manage: false, admin: false },
        agentIdleTimeoutSeconds: 120,
      });
      for (const field of [
        "env",
        "sealingAccountId",
        "toolchains",
        "toolchainsErrorTail",
        ...Object.keys(dedicatedRedaction),
      ])
        expect(inventory).not.toHaveProperty(field);
      expect((await member.runtime.list()).map(({ id }) => id)).toEqual([shared.id]);
      const detail = (await owner.runtime.listForAccount(list)).find(
        ({ id }) => id === dedicated.id,
      );
      expect(detail).toMatchObject({
        permissions: { manage: true, admin: true },
        env: [{ name: "TEST_KEY" }],
        sealingAccountId: organizationId,
        toolchains: [{ tool: "jq", version: "1.7.1" }],
        toolchainsErrorTail: "sensitive error output",
        opencodeAuthAdvertised: true,
        supportsOpencodeAuth: false,
        ...dedicatedRedaction,
      });
      expect(await assignee.runtime.listDedicatedToMe()).toMatchObject([
        {
          id: dedicated.id,
          permissions: { manage: true, admin: false },
          ...dedicatedRedaction,
        },
      ]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("returns empty array when org has no runtimes", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { headers, organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "empty-org",
      });

      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);

      const result = await caller.runtime.listForAccount({ accountId: organizationId });
      expect(result).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("throws FORBIDDEN for non-member", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "private-org",
      });

      // Sign up a stranger who is not a member.
      await manualSignUp(getDb(), {
        email: "stranger@example.com",
        password: "password12345",
        handle: "stranger",
      });
      const strangerHeaders = await signInEmail({
        auth,
        email: "stranger@example.com",
        password: "password12345",
      });
      const ctx = await createTRPCContext(strangerHeaders);
      ctx.db = db;
      const stranger = appRouter.createCaller(ctx);

      await expect(
        stranger.runtime.listForAccount({ accountId: organizationId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime.create", () => {
  it("admin can create an account-owned runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "admin-org",
      });

      const { caller } = await makeCallerForRole({
        email: "admin@example.com",
        password: "password12345",
        handle: "admin",
        organizationId,
        role: "admin",
      });

      const result = await caller.runtime.create({
        accountId: organizationId,
        name: "shared-runtime",
      });

      expect(result.kind).toBe("shared");
      expect(result.name).toBe("shared-runtime");
      expect(typeof result.apiKey).toBe("string");
      expect(result.apiKey.startsWith("rt_")).toBe(true);

      // Verify DB row.
      const rows = await db.select().from(runtimes).where(eq(runtimes.id, result.id));
      expect(rows).toHaveLength(1);
      expect(rows[0]?.accountId).toBe(organizationId);
      expect(rows[0]?.safetyCheckAt).toBeInstanceOf(Date);
      await expect(
        db
          .select({ completedCount: runtimeSignalReceiptRetention.completedCount })
          .from(runtimeSignalReceiptRetention)
          .where(eq(runtimeSignalReceiptRetention.runtimeId, result.id)),
      ).resolves.toEqual([{ completedCount: 0 }]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("plain member cannot create an account-owned runtime", async () => {
    const { pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "member-org",
      });

      const { caller } = await makeCallerForRole({
        email: "member@example.com",
        password: "password12345",
        handle: "plainmember",
        organizationId,
        role: "member",
      });

      await expect(
        caller.runtime.create({ accountId: organizationId, name: "rt" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("non-member cannot create an account-owned runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "closed-org",
      });

      await manualSignUp(getDb(), {
        email: "outsider@example.com",
        password: "password12345",
        handle: "outsider",
      });
      const outsiderHeaders = await signInEmail({
        auth,
        email: "outsider@example.com",
        password: "password12345",
      });
      const ctx = await createTRPCContext(outsiderHeaders);
      ctx.db = db;
      const outsider = appRouter.createCaller(ctx);

      await expect(
        outsider.runtime.create({ accountId: organizationId, name: "rt" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime.create Dedicated assignment", () => {
  it("requires an admin and a current member for Dedicated creation", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const { organizationId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "create-owner@example.com",
        password: "password12345",
        handle: "create-owner",
        organizationHandle: "create-active-org",
      });
      const { caller: member, userId } = await makeCallerForRole({
        email: "create-member@example.com",
        password: "password12345",
        handle: "create-member",
        organizationId,
        role: "member",
      });
      await expect(
        member.runtime.create({
          name: "forbidden-org",
          accountId: organizationId,
          assigneeUserId: userId,
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(await db.select().from(runtimes)).toEqual([]);
      const { caller: admin } = await makeCallerForRole({
        email: "create-admin@example.com",
        password: "password12345",
        handle: "create-admin",
        organizationId,
        role: "admin",
      });
      await expect(
        admin.runtime.create({
          name: "missing-member",
          accountId: organizationId,
          assigneeUserId: "not-a-member",
        }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      const dedicated = await admin.runtime.create({
        name: "assigned",
        accountId: organizationId,
        assigneeUserId: userId,
      });
      expect(dedicated).toMatchObject({ kind: "dedicated", assigneeUserId: userId });
      await expect(member.runtime.delete({ id: dedicated.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await admin.runtime.delete({ id: dedicated.id });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime.delete — account-owned gating", () => {
  it("admin can delete an account-owned runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "del-org",
      });

      // Seed an account-owned runtime.
      const rtId = ulid();
      await db.insert(runtimes).values({
        id: rtId,
        accountId: organizationId,
        name: "to-delete",
        apiKeyHash: "hash",
        status: "disconnected",
        availableAdapters: [],
      });

      const { caller } = await makeCallerForRole({
        email: "admin@example.com",
        password: "password12345",
        handle: "admin",
        organizationId,
        role: "admin",
      });

      await caller.runtime.delete({ id: rtId });

      const rows = await db.select().from(runtimes).where(eq(runtimes.id, rtId));
      expect(rows).toHaveLength(0);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("plain member cannot delete an account-owned runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const auth = await getAuth();
      const { organizationId } = await signUpAndCreateOrganization({
        auth,
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "nodelete-org",
      });

      // Seed an account-owned runtime.
      const rtId = ulid();
      await db.insert(runtimes).values({
        id: rtId,
        accountId: organizationId,
        name: "protected-rt",
        apiKeyHash: "hash",
        status: "disconnected",
        availableAdapters: [],
      });

      const { caller } = await makeCallerForRole({
        email: "member@example.com",
        password: "password12345",
        handle: "plainmember2",
        organizationId,
        role: "member",
      });

      await expect(caller.runtime.delete({ id: rtId })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime toolchain settings", () => {
  it("pins the registry snapshot to the runtime image's mise version", () => {
    const dockerfile = readFileSync(
      new URL("../../../Dockerfile.runtime", import.meta.url),
      "utf8",
    );
    expect(/^ARG MISE_VERSION=(\S+)$/m.exec(dockerfile)?.[1]).toBe(snapshot.miseVersion);
  });

  it("allows authenticated search without a registry request and ranks prefixes first", async () => {
    const { db, pglite } = await createTestDatabase();
    const fetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("unexpected registry request"));
    try {
      const { headers } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "search@example.com",
        password: "password12345",
        handle: "search",
        organizationHandle: "search-org",
      });
      const ctx = await createTRPCContext(headers);
      ctx.db = db;
      const caller = appRouter.createCaller(ctx);
      const search = (query: string) => caller.runtime.searchToolchainRegistry({ query });
      const py = await search(" Py ");
      expect(py.map(({ name }) => name)).toEqual(["python", "kubespy"]);
      await expect(search("py")).resolves.toEqual(py);
      expect(Object.keys(py[0] ?? {}).sort()).toEqual(["backend", "description", "name"]);
      expect(py[0]?.description).toBeTypeOf("string");
      expect(py[0]?.backend).toBeTypeOf("string");
      expect(await search("o")).toHaveLength(20);
      expect(await search("missing-tool-fixture-6e466c")).toEqual([]);
      expect(fetch).not.toHaveBeenCalled();
      const guest = appRouter.createCaller({ ...ctx, session: null });
      await expect(guest.runtime.searchToolchainRegistry({ query: "go" })).rejects.toMatchObject({
        code: "UNAUTHORIZED",
      });
    } finally {
      fetch.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });

  it("locks for mutation, publishes only committed edits, and enforces ownership, cap and row identity", async () => {
    const { pglite } = await createTestDatabase();
    const { db, queries } = observeTestDatabase(pglite);
    let publish: MockInstance<typeof signals.publishForRuntime> | undefined;
    try {
      const { headers, organizationId, userId } = await signUpAndCreateOrganization({
        auth: await getAuth(),
        email: "owner@example.com",
        password: "password12345",
        handle: "owner",
        organizationHandle: "toolchain-org",
      });
      const ctx = await createTRPCContext(headers);
      const owner = appRouter.createCaller(ctx);
      const { caller: admin } = await makeCallerForRole({
        email: "admin@example.com",
        password: "password12345",
        handle: "admin",
        organizationId,
        role: "admin",
      });
      const { caller: member } = await makeCallerForRole({
        email: "member@example.com",
        password: "password12345",
        handle: "member",
        organizationId,
        role: "member",
      });

      const row = { tool: "jq", version: "1.7.1" };
      const invalidTool = { tool: "not-in-registry-fixture-6e466c", version: "1.2.3" };
      for (const [toolchains, code] of [
        [[row, row], "CONFLICT"],
        [[row, invalidTool], "BAD_REQUEST"],
        [
          Array.from({ length: 51 }, (_, i) => ({ ...row, version: `1.7.${String(i)}` })),
          "BAD_REQUEST",
        ],
      ] as const) {
        await expect(
          admin.runtime.create({
            name: "bad-runtime",
            accountId: organizationId,
            toolchains: [...toolchains],
          }),
        ).rejects.toMatchObject({ code });
      }
      expect(await db.select().from(runtimes)).toEqual([]);
      expect(await db.select().from(runtimeToolchains)).toEqual([]);

      const dedicated = await owner.runtime.create({
        accountId: organizationId,
        assigneeUserId: userId,
        name: "dedicated",
        toolchains: [row],
      });
      const shared = await admin.runtime.create({
        name: "shared",
        accountId: organizationId,
        toolchains: [row],
      });
      await db
        .update(runtimes)
        .set({ capabilities: [TOOLCHAINS_CAPABILITY], connectedAt: new Date() })
        .where(eq(runtimes.id, shared.id));

      for (const [caller, runtimeId] of [
        [member, shared.id],
        [member, dedicated.id],
      ] as const) {
        await expect(
          caller.runtime.addToolchain({ runtimeId, ...row, version: "1.7.2" }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(
          caller.runtime.updateToolchain({
            runtimeId,
            ...row,
            fromVersion: row.version,
            version: "1.7.2",
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(caller.runtime.removeToolchain({ runtimeId, ...row })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }

      const runtimeId = shared.id;
      async function rows() {
        return await db
          .select({ tool: runtimeToolchains.tool, version: runtimeToolchains.version })
          .from(runtimeToolchains)
          .where(eq(runtimeToolchains.runtimeId, runtimeId))
          .orderBy(runtimeToolchains.tool, runtimeToolchains.version);
      }
      expect(await rows()).toEqual([row]);
      publish = vi.spyOn(signals, "publishForRuntime");
      const published: { runtimeId: string; rows: Awaited<ReturnType<typeof rows>> }[] = [];
      publish.mockImplementation(async (_db, id) => {
        published.push({ runtimeId: id, rows: await rows() });
      });
      const second = { tool: "jq", version: "1.8.0" };
      const updated = { ...second, version: "1.8.1" };
      await expect(admin.runtime.addToolchain({ runtimeId, ...row })).rejects.toMatchObject({
        code: "CONFLICT",
      });
      await expect(
        admin.runtime.addToolchain({ runtimeId, ...row, version: "latest" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      await expect(admin.runtime.addToolchain({ runtimeId, ...invalidTool })).rejects.toMatchObject(
        { code: "BAD_REQUEST" },
      );
      await expect(
        admin.runtime.updateToolchain({ runtimeId, ...second, fromVersion: "99.0.0" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(admin.runtime.removeToolchain({ runtimeId, ...second })).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
      expect(publish).not.toHaveBeenCalled();

      const mutations = [
        {
          sql: /insert into "runtime_toolchains"/i,
          run: () => admin.runtime.addToolchain({ runtimeId, ...second }),
        },
        {
          sql: /update "runtime_toolchains"/i,
          run: () =>
            admin.runtime.updateToolchain({ runtimeId, ...updated, fromVersion: second.version }),
        },
        {
          sql: /delete from "runtime_toolchains"/i,
          run: () => admin.runtime.removeToolchain({ runtimeId, ...updated }),
        },
      ];
      for (const [index, { sql, run }] of mutations.entries()) {
        if (index === 1) {
          await expect(
            admin.runtime.updateToolchain({ runtimeId, ...second, fromVersion: row.version }),
          ).rejects.toMatchObject({ code: "CONFLICT" });
        }
        const start = queries.length;
        await run();
        const log = queries.slice(start).map((entry) => entry.sql);
        const lock = log.findIndex((query) => /from "runtimes".*for no key update/i.test(query));
        expect(lock).toBeGreaterThanOrEqual(0);
        expect(log.findIndex((query) => sql.test(query))).toBeGreaterThan(lock);
      }
      expect(published).toEqual([
        { runtimeId, rows: [row, second] },
        { runtimeId, rows: [row, updated] },
        { runtimeId, rows: [row] },
      ]);
      expect(
        (await admin.runtime.listForAccount({ accountId: organizationId })).find(
          ({ id }) => id === runtimeId,
        ),
      ).toMatchObject({
        id: runtimeId,
        toolchains: [row],
        supportsToolchains: true,
        toolchainsCapabilityKnown: true,
        confidential: false,
      });

      const startedAt = new Date(Date.now() - 10 * 60_000);
      const instanceId = crypto.randomUUID();
      const listSettings = async () =>
        (await admin.runtime.listForAccount({ accountId: organizationId })).find(
          ({ id }) => id === runtimeId,
        );
      await db
        .update(runtimes)
        .set({
          status: "connected",
          activeConnectionId: crypto.randomUUID(),
          activeConnectionSeq: 1,
          connectionLeaseAt: new Date(Date.now() - 86_400_000),
          activeInstanceId: instanceId,
          toolchainsInstanceId: instanceId,
          toolchainsInstallRunId: ulid(),
          toolchainsStartedAt: startedAt,
          toolchainsStatus: "preparing",
        })
        .where(eq(runtimes.id, runtimeId));
      expect(await listSettings()).toMatchObject({
        socketConnected: false,
        toolchainsStatus: null,
        toolchainsPreparingUntil: null,
      });
      await db
        .update(runtimes)
        .set({ connectionLeaseAt: new Date() })
        .where(eq(runtimes.id, runtimeId));
      expect(await listSettings()).toMatchObject({
        socketConnected: true,
        toolchainsStatus: "preparing",
        toolchainsPreparingUntil: new Date(
          startedAt.getTime() + TOOLCHAINS_PREPARING_MAX,
        ).toISOString(),
      });

      await db.insert(runtimeToolchains).values(
        Array.from({ length: 49 }, (_, i) => ({
          ...row,
          runtimeId,
          version: `2.0.${String(i)}`,
        })),
      );
      await expect(admin.runtime.addToolchain({ runtimeId, ...second })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(await rows()).toHaveLength(50);
      expect(publish).toHaveBeenCalledTimes(3);
    } finally {
      publish?.mockRestore();
      await destroyTestDatabase(pglite);
    }
  });
});
