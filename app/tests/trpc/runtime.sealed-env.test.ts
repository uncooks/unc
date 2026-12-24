import { seedSecret } from "../helpers/secrets";
import { PROVIDER_HOME_ENV_NAMES } from "@/server/runtime/provider-home-env";
import superjson from "superjson";
import { runtimeEnvBinding } from "@/lib/sealed-secret";
import { describe, expect, it, vi } from "vitest";
import { and, eq } from "drizzle-orm";
import { secrets, runtimes, members, schedulerWakeups } from "@/server/db/schema";
import { runtimeRouter } from "@/server/trpc/routers/runtime";
import * as idle from "@/server/engine/idle-agent-park";
import * as slotWake from "@/server/task-state/runtime-slot-wake";
import * as signals from "@/server/engine/user-signals";
import { listEnvelopes } from "@/server/kbs/secrets-store";
import { createTestDatabase, destroyTestDatabase, type TestDb } from "../helpers/db";
import { scaffoldTask, type ScaffoldResult } from "../helpers/fixtures";
import { sealTestSecret } from "../helpers/secrets";

function callerFor(db: TestDb, s: ScaffoldResult) {
  const now = new Date();
  return runtimeRouter.createCaller({
    db,
    session: {
      session: {
        id: "sealed-env-session",
        userId: s.userId,
        token: "synthetic-session-token",
        expiresAt: new Date(now.getTime() + 86400_000),
        createdAt: now,
        updatedAt: now,
        activeOrganizationId: s.accountId,
      },
      user: {
        id: s.userId,
        name: "Sealed env",
        email: "sealed-env@example.test",
        emailVerified: true,
        image: null,
        createdAt: now,
        updatedAt: now,
      },
    },
  });
}

describe("runtime sealed environment", () => {
  it("preserves prototype-property env keys through per-key storage and removal", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = callerFor(db, s);
      const runtime = await caller.create({ name: "own-key-env", accountId: s.accountId });
      const names = ["__proto__", "constructor", "prototype", "toString"];
      const entries = await Promise.all(
        names.map(
          async (name) =>
            [
              name,
              await sealTestSecret(db, s.accountId, `env-${name}`, runtimeEnvBinding(name)),
            ] as const,
        ),
      );
      for (const [key, value] of entries) {
        const input = { runtimeId: runtime.id, key, value };
        await caller.setEnvVar(superjson.parse<typeof input>(superjson.stringify(input)));
      }
      const stored = await listEnvelopes(db, "runtime", runtime.id);
      expect(Object.keys(stored).sort()).toEqual([...names].sort());
      for (const [name, value] of entries) expect(stored[name]).toEqual(value.envelope);
      for (const key of names) await caller.deleteEnvVar({ runtimeId: runtime.id, key });
      expect(await listEnvelopes(db, "runtime", runtime.id)).toEqual({});
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("rejects provider storage names on writes and lets owners remove existing settings", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = callerFor(db, s);
      const { id: runtimeId } = await caller.create({
        name: "provider storage",
        accountId: s.accountId,
      });
      for (const name of PROVIDER_HOME_ENV_NAMES) {
        const value = await seedSecret(db, {
          accountId: s.accountId,
          scope: "runtime",
          scopeId: runtimeId,
          name,
          plaintext: "synthetic-directory",
        });
        await expect(caller.setEnvVar({ runtimeId, key: name, value })).rejects.toMatchObject({
          code: "BAD_REQUEST",
          message: `Set ${name} on the runtime container instead.`,
        });
        await expect(caller.deleteEnvVar({ runtimeId, key: name })).resolves.toEqual({
          deleted: true,
        });
      }
      expect(await listEnvelopes(db, "runtime", runtimeId)).toEqual({});
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("stores ciphertext and returns projections, and rejects a cross-account write", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false, taskNumber: 2, taskSlug: "other" });
      const caller = callerFor(db, s);
      const runtime = await caller.create({ name: "sealed-account", accountId: s.accountId });
      const key = await caller.envSealingKey({ runtimeId: runtime.id });
      expect(key.accountId).toBe(s.accountId);
      const value = await sealTestSecret(
        db,
        s.accountId,
        "synthetic-runtime-value",
        runtimeEnvBinding("API_TOKEN"),
      );
      expect(await caller.setEnvVar({ runtimeId: runtime.id, key: "API_TOKEN", value })).toEqual({
        env: [{ name: "API_TOKEN", last4: "alue" }],
      });
      const stored = await db.select().from(secrets).where(eq(secrets.scopeId, runtime.id));
      expect(stored).toHaveLength(1);
      expect(stored[0]).toMatchObject({
        accountId: s.accountId,
        scope: "runtime",
        name: "API_TOKEN",
        kid: key.kid,
        ciphertext: `${value.envelope.enc}.${value.envelope.ct}`,
        last4: "alue",
      });
      expect(JSON.stringify(stored)).not.toContain("synthetic-runtime-value");
      const foreign = await sealTestSecret(
        db,
        other.accountId,
        "foreign-runtime-value",
        runtimeEnvBinding("FOREIGN"),
      );
      await expect(
        caller.setEnvVar({ runtimeId: runtime.id, key: "FOREIGN", value: foreign }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.select().from(secrets).where(eq(secrets.scopeId, runtime.id))).toEqual(
        stored,
      );
      const short = await sealTestSecret(db, s.accountId, "x", runtimeEnvBinding("SHORT"));
      await caller.deleteEnvVar({ runtimeId: runtime.id, key: "API_TOKEN" });
      expect(await caller.setEnvVar({ runtimeId: runtime.id, key: "SHORT", value: short })).toEqual(
        { env: [{ name: "SHORT", last4: null }] },
      );
      const listed = (await caller.list()).find((row) => row.id === runtime.id);
      expect(listed?.env).toEqual([{ name: "SHORT", last4: null }]);
      expect(listed?.permissions.manage).toBe(true);
      await caller.delete({ id: runtime.id });
      expect(await db.select().from(secrets).where(eq(secrets.scopeId, runtime.id))).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("lets a current member manage the environment of their Dedicated runtime", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = callerFor(db, s);
      const runtime = await caller.create({
        name: "sealed-dedicated",
        accountId: s.accountId,
        assigneeUserId: s.userId,
      });
      const actor = and(eq(members.userId, s.userId), eq(members.organizationId, s.accountId));
      await db.update(members).set({ role: "member" }).where(actor);
      expect(await caller.envSealingKey({ runtimeId: runtime.id })).toMatchObject({
        accountId: s.accountId,
      });
      const value = await sealTestSecret(
        db,
        s.accountId,
        "dedicated-secret",
        runtimeEnvBinding("API_KEY"),
      );
      await expect(
        caller.setEnvVar({ runtimeId: runtime.id, key: "API_KEY", value }),
      ).resolves.toEqual({ env: [{ name: "API_KEY", last4: "cret" }] });
      const [listed] = await caller.listDedicatedToMe();
      expect(listed).toMatchObject({
        permissions: { manage: true, admin: false },
        sealingAccountId: s.accountId,
      });
      await caller.deleteEnvVar({ runtimeId: runtime.id, key: "API_KEY" });
      expect(await db.select().from(secrets).where(eq(secrets.scopeId, runtime.id))).toEqual([]);
      await db.delete(members).where(actor);
      await expect(caller.envSealingKey({ runtimeId: runtime.id })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      expect(await caller.listDedicatedToMe()).toEqual([]);
    } finally {
      await destroyTestDatabase(pglite);
    }
  });
});

describe("runtime settings", () => {
  it("patches only the requested setting and schedules only its relevant work", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = callerFor(db, s);
      const { id: runtimeId } = await caller.create({ name: "patch me", accountId: s.accountId });
      const initial = { name: "patch me", maxAgents: 5, agentIdleTimeoutSeconds: 210 };
      await caller.updateSettings({ runtimeId, ...initial });
      const wake = vi.spyOn(slotWake, "requestRuntimeSlotWake");
      const reschedule = vi.spyOn(idle, "requestIdleParkRescheduleInTx");
      const read = async () =>
        (
          await db
            .select({
              name: runtimes.name,
              maxAgents: runtimes.maxAgents,
              agentIdleTimeoutSeconds: runtimes.agentIdleTimeoutSeconds,
            })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
        )[0];

      const renamed = { ...initial, name: "renamed" };
      await expect(caller.updateSettings({ runtimeId, name: "  renamed  " })).resolves.toEqual(
        renamed,
      );
      expect(await read()).toEqual(renamed);
      expect(wake).not.toHaveBeenCalled();
      expect(reschedule).not.toHaveBeenCalled();

      const cleared = { ...renamed, maxAgents: null };
      await expect(caller.updateSettings({ runtimeId, maxAgents: null })).resolves.toEqual(cleared);
      expect(await read()).toEqual(cleared);
      expect(wake).toHaveBeenCalledOnce();
      expect(reschedule).not.toHaveBeenCalled();

      await expect(
        caller.updateSettings({ runtimeId, agentIdleTimeoutSeconds: 210 }),
      ).resolves.toEqual(cleared);
      expect(wake).toHaveBeenCalledOnce();
      expect(reschedule).not.toHaveBeenCalled();

      const changed = { ...cleared, agentIdleTimeoutSeconds: 240 };
      await expect(
        caller.updateSettings({ runtimeId, agentIdleTimeoutSeconds: 240 }),
      ).resolves.toEqual(changed);
      expect(await read()).toEqual(changed);
      expect(wake).toHaveBeenCalledOnce();
      expect(reschedule).toHaveBeenCalledOnce();

      await expect(caller.updateSettings({ runtimeId })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      await expect(caller.updateSettings({ runtimeId, maxAgents: 0 })).rejects.toMatchObject({
        code: "BAD_REQUEST",
      });
      expect(await read()).toEqual(changed);
      expect(wake).toHaveBeenCalledOnce();
      expect(reschedule).toHaveBeenCalledOnce();
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });

  it("persists limits, validates bounds and fences non-managers", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const other = await scaffoldTask(db, { withWorker: false });
      const caller = callerFor(db, s);
      const outsider = callerFor(db, other);
      const dedicated = await caller.create({
        name: "dedicated",
        accountId: s.accountId,
        assigneeUserId: s.userId,
      });
      const shared = await caller.create({ name: "shared", accountId: s.accountId });
      for (const runtimeId of [dedicated.id, shared.id]) {
        const defaults = { runtimeId, name: "runner", maxAgents: 2, agentIdleTimeoutSeconds: 120 };
        for (const [maxAgents, agentIdleTimeoutSeconds] of [
          [1, 30],
          [128, 86_400],
          [null, 120],
        ] as const) {
          const values = { name: "runner", maxAgents, agentIdleTimeoutSeconds };
          await expect(caller.updateSettings({ runtimeId, ...values })).resolves.toEqual(values);
          expect(
            (await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0],
          ).toMatchObject(values);
        }
        await expect(
          caller.updateSettings({ ...defaults, name: "  renamed  " }),
        ).resolves.toMatchObject({ name: "renamed" });
        expect((await db.select().from(runtimes).where(eq(runtimes.id, runtimeId)))[0]?.name).toBe(
          "renamed",
        );
        await expect(caller.slotUsage({ runtimeId })).resolves.toMatchObject({ name: "renamed" });
        for (const name of ["", "   ", "x".repeat(65)])
          await expect(caller.updateSettings({ ...defaults, name })).rejects.toMatchObject({
            code: "BAD_REQUEST",
          });
        for (const name of ["", "x".repeat(65)])
          await expect(
            db.update(runtimes).set({ name }).where(eq(runtimes.id, runtimeId)),
          ).rejects.toThrow();
        for (const maxAgents of [0, 129, 1.5])
          await expect(caller.updateSettings({ ...defaults, maxAgents })).rejects.toMatchObject({
            code: "BAD_REQUEST",
          });
        for (const agentIdleTimeoutSeconds of [29, 86_401, 90.5])
          await expect(
            caller.updateSettings({ ...defaults, agentIdleTimeoutSeconds }),
          ).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(outsider.updateSettings(defaults)).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
      await db
        .update(members)
        .set({ role: "member" })
        .where(and(eq(members.userId, s.userId), eq(members.organizationId, s.accountId)));
      const values = { name: "member edit", maxAgents: 3, agentIdleTimeoutSeconds: 150 };
      await expect(
        caller.updateSettings({ runtimeId: shared.id, ...values }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(caller.updateSettings({ runtimeId: dedicated.id, ...values })).resolves.toEqual(
        values,
      );
    } finally {
      await destroyTestDatabase(pglite);
    }
  });

  it("commits both settings and their scheduler requests before one publication", async () => {
    const { db, pglite } = await createTestDatabase();
    try {
      const s = await scaffoldTask(db, { withWorker: false });
      const caller = callerFor(db, s);
      const { id: runtimeId } = await caller.create({ name: "atomic", accountId: s.accountId });
      const values = { name: "atomic renamed", maxAgents: 5, agentIdleTimeoutSeconds: 240 };
      const readSettings = async () =>
        (
          await db
            .select({
              name: runtimes.name,
              maxAgents: runtimes.maxAgents,
              agentIdleTimeoutSeconds: runtimes.agentIdleTimeoutSeconds,
            })
            .from(runtimes)
            .where(eq(runtimes.id, runtimeId))
        )[0];
      const readWake = () =>
        db.select().from(schedulerWakeups).where(eq(schedulerWakeups.runtimeId, runtimeId));
      const before = await readSettings();
      const beforeWake = await readWake();
      const requestReschedule = idle.requestIdleParkRescheduleInTx;
      const reschedule = vi
        .spyOn(idle, "requestIdleParkRescheduleInTx")
        .mockImplementationOnce(async (tx, id) => {
          await requestReschedule(tx, id);
          throw new Error("reschedule failure");
        });
      const wake = vi.spyOn(slotWake, "requestRuntimeSlotWake");
      const publish = vi.spyOn(signals, "publishForRuntime").mockImplementation(async () => {
        expect(await readSettings()).toEqual(values);
        const wakeups = await readWake();
        expect(wakeups).toHaveLength(1);
        expect(wakeups[0]?.runtimeId).toBe(runtimeId);
        expect(wakeups[0]?.dueAt).toBeInstanceOf(Date);
      });
      await expect(caller.updateSettings({ runtimeId, ...values })).rejects.toThrow(
        "reschedule failure",
      );
      expect(await readSettings()).toEqual(before);
      expect(await readWake()).toEqual(beforeWake);
      expect(publish).not.toHaveBeenCalled();

      await expect(caller.updateSettings({ runtimeId, ...values })).resolves.toEqual(values);
      expect(reschedule).toHaveBeenCalledTimes(2);
      expect(wake).toHaveBeenCalledTimes(2);
      for (const i of [0, 1]) expect(reschedule.mock.calls[i]?.[0]).toBe(wake.mock.calls[i]?.[0]);
      expect(publish).toHaveBeenCalledExactlyOnceWith(db, runtimeId);
    } finally {
      vi.restoreAllMocks();
      await destroyTestDatabase(pglite);
    }
  });
});
