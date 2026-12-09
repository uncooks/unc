import { expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { members, projects, runtimes } from "@/server/db/schema";
import { createTRPCContext } from "@/server/trpc/context";
import { appRouter } from "@/server/trpc/router";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { scaffoldTask, signUpAndCreateOrganization } from "../helpers/fixtures";
import { seedAccount } from "../helpers/secrets";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";

it("returns resource samples and unavailable fields through every runtime list route with account access checks", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { headers, userId, organizationId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "resource-owner@test.local",
      password: "password12345",
      handle: "resource-owner",
      organizationHandle: "resource-account",
    });
    const fixture = await scaffoldTask(db, {
      accountId: organizationId,
      userId,
      withWorker: false,
    });
    const other = await scaffoldTask(db, { withWorker: false });
    const { runtimeId: accountRuntime } = await createTestRuntime(db, {
      accountId: organizationId,
    });
    const { runtimeId: personalRuntime } = await createTestRuntime(db, {
      assigneeUserId: userId,
      accountId: organizationId,
    });
    const { runtimeId: unsampledRuntime } = await createTestRuntime(db, {
      accountId: organizationId,
    });
    const { runtimeId: foreignRuntime } = await createTestRuntime(db, {
      accountId: other.accountId,
    });
    const accountSample = {
      memUsedBytes: 8_000,
      memAvailableBytes: 2_000,
      diskUsedBytes: 200_000,
      diskAvailableBytes: 20_000,
      resourcesSampledAt: new Date("2026-10-01T00:00:00Z"),
    };
    const personalSample = {
      memUsedBytes: 0,
      memAvailableBytes: null,
      diskUsedBytes: Number.MAX_SAFE_INTEGER,
      diskAvailableBytes: null,
      resourcesSampledAt: new Date("2026-10-02T00:00:00Z"),
    };
    const unsampled = {
      memUsedBytes: null,
      memAvailableBytes: null,
      diskUsedBytes: null,
      diskAvailableBytes: null,
      resourcesSampledAt: null,
    };
    await db.update(runtimes).set(accountSample).where(eq(runtimes.id, accountRuntime));
    await db.update(runtimes).set(personalSample).where(eq(runtimes.id, personalRuntime));
    await db
      .update(runtimes)
      .set({ ...accountSample, memUsedBytes: 777 })
      .where(eq(runtimes.id, foreignRuntime));
    await connectTestRuntime(db, personalRuntime, { localReady: false });
    const context = await createTRPCContext(headers);
    context.db = db;
    const caller = appRouter.createCaller(context);
    const results = [
      {
        name: "list",
        rows: await caller.runtime.list(),
        ids: [accountRuntime, personalRuntime, unsampledRuntime],
      },
      {
        name: "listForProject",
        rows: await caller.runtime.listForProject({ projectId: fixture.projectId }),
        ids: [accountRuntime, personalRuntime, unsampledRuntime],
      },
      {
        name: "listForAccount",
        rows: await caller.runtime.listForAccount({ accountId: organizationId }),
        ids: [accountRuntime, personalRuntime, unsampledRuntime],
      },
      {
        name: "listDedicatedToMe",
        rows: await caller.runtime.listDedicatedToMe(),
        ids: [personalRuntime],
      },
    ];
    for (const result of results) {
      expect(result.rows.map((row) => row.id).sort(), result.name).toEqual(result.ids.sort());
      expect(
        result.rows.find((row) => row.id === foreignRuntime),
        result.name,
      ).toBeUndefined();
      for (const row of result.rows) {
        if (row.id === accountRuntime)
          expect(row, result.name).toMatchObject({ ...accountSample, socketConnected: false });
        if (row.id === personalRuntime)
          expect(row, result.name).toMatchObject({ ...personalSample, socketConnected: true });
        if (row.id === unsampledRuntime) expect(row, result.name).toMatchObject(unsampled);
      }
    }
    await expect(
      caller.runtime.listForAccount({ accountId: other.accountId }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      caller.runtime.listForProject({ projectId: other.projectId }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("keeps Dedicated runtimes restricted to their account in project pickers", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { headers, userId, organizationId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "pinned@test.local",
      password: "password12345",
      handle: "pinned",
      organizationHandle: "pin-a",
    });
    const accountB = "pin-account-b";
    await seedAccount(db, { id: accountB, slug: "pin-b" });
    await db.insert(members).values({
      id: "pin-membership-b",
      organizationId: accountB,
      userId,
      role: "owner",
      createdAt: new Date(),
    });
    await db.insert(projects).values([
      { id: "pin-project-a", accountId: organizationId, slug: "pin-project-a" },
      { id: "pin-project-b", accountId: accountB, slug: "pin-project-b" },
    ]);
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    const caller = appRouter.createCaller(ctx);
    const personal = await caller.runtime.create({
      name: "A Dedicated",
      accountId: organizationId,
      assigneeUserId: userId,
    });
    expect(
      (await caller.runtime.listForProject({ projectId: "pin-project-a" })).map((row) => row.id),
    ).toContain(personal.id);
    expect(
      (await caller.runtime.listForProject({ projectId: "pin-project-b" })).map((row) => row.id),
    ).not.toContain(personal.id);
  } finally {
    await destroyTestDatabase(pglite);
  }
});

it("keeps runtime management membership and admin errors through the shared account check", async () => {
  const { db, pglite } = await createTestDatabase();
  try {
    const { headers, userId, organizationId } = await signUpAndCreateOrganization({
      auth: await getAuth(),
      email: "manage@test.local",
      password: "password12345",
      handle: "manage",
      organizationHandle: "manage-account",
    });
    const { runtimeId } = await createTestRuntime(db, {
      accountId: organizationId,
    });
    const ctx = await createTRPCContext(headers);
    ctx.db = db;
    const caller = appRouter.createCaller(ctx);
    const input = { runtimeId, key: "SYNTHETIC_UNUSED" };
    await expect(caller.runtime.deleteEnvVar(input)).resolves.toEqual({ deleted: true });
    await db.update(members).set({ role: "admin" }).where(eq(members.userId, userId));
    await expect(caller.runtime.deleteEnvVar(input)).resolves.toEqual({ deleted: true });
    await db.update(members).set({ role: "member" }).where(eq(members.userId, userId));
    await expect(caller.runtime.deleteEnvVar(input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await db.delete(members).where(eq(members.userId, userId));
    await expect(caller.runtime.deleteEnvVar(input)).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      caller.runtime.deleteEnvVar({ ...input, runtimeId: "missing-runtime" }),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
      message: "Runtime not found",
    });
  } finally {
    await destroyTestDatabase(pglite);
  }
});
