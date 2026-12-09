import { readSlackTaskChannelAuthorization } from "@/server/integrations/slack/routing-authority";
/* eslint-disable @typescript-eslint/no-restricted-types -- the transaction proxy preserves production callbacks at the test boundary */
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import {
  accountIntegrations,
  externalIdentities,
  integrationOutbox,
  integrationChannelRebinds,
  integrationStatusRefreshes,
  projectIntegrations,
  taskChannels,
} from "@/server/db/schema";
import { randomUUID } from "node:crypto";
import type { AppDb } from "@/server/db/client";
import { setTestDb } from "@/server/db/client";
import { enqueueOutboxOp, enqueueLifecycleOutboxOp } from "@/server/integrations/outbound/enqueue";
import { createIntegrationOutboxDispatchJob } from "@/server/integrations/outbound/processor";
import {
  materializeChannelRebind,
  rebindTaskChannelsForBinding,
} from "@/server/integrations/outbound/channel-rebind";
import {
  requestBindingChannelRebind,
  requestInstallationChannelRebind,
} from "@/server/integrations/outbound/channel-rebind-demand";
import { materializeChannelStatusRefresh } from "@/server/integrations/outbound/status-refresh";
import { lockLifecycleTaskPrefix } from "@/server/lifecycle/owner-locks";
import type { Tx } from "@/server/task-state/tx";
import {
  lockSlackChannelRebindAuthority,
  lockSlackAccountIntegration,
} from "@/server/integrations/slack/provider-storage";
import { setSlackRoutingClientFactory } from "@/server/integrations/slack/routing-provider";
import { createFakeSlackClient, type FakeSlackOptions } from "../helpers/fake-slack";
import { scaffoldTask } from "../helpers/fixtures";
import { seedSlackIntegration, seedSlackBinding, seedSlackProjectAccess } from "../helpers/slack";
import { deadlockCount, installTriggerGate } from "../helpers/postgres-lock-probes";
import { insertTaskWithBaselineState } from "../helpers/postgres-task-state";
import { lockSlackLifecycleFence } from "@/server/integrations/slack/lifecycle-lock";
import {
  assertSessionConnectionFree,
  barrier,
  createPostgresTestEnv,
  describePostgres,
  settleState,
  type PostgresTestEnv,
  type PostgresSession,
} from "../helpers/postgres";

/**
 * PGlite owns one connection and cannot demonstrate row-lock blocking. This
 * suite uses two real PostgreSQL sessions and is the concurrency proof for the
 * lifecycle protocol used by both ref closure and task conclusion.
 *
 * Runs only in the dedicated lane: `pnpm test:postgres-concurrency`.
 */
const DDL = `
  CREATE TABLE project_integrations (
    id text PRIMARY KEY,
    binding_revision integer NOT NULL,
    disabled_reason text,
    disabled_at timestamptz
  );
  CREATE TABLE mutation_order (
    position bigint GENERATED ALWAYS AS IDENTITY,
    actor text NOT NULL
  );
  INSERT INTO project_integrations (id, binding_revision, disabled_reason, disabled_at)
  VALUES ('integration-1', 7, 'revoked', now());
`;

describePostgres("Slack lifecycle row lock (PostgreSQL)", () => {
  it("holds rotation behind the fenced mutation transaction", async () => {
    const env: PostgresTestEnv = await createPostgresTestEnv({
      label: "slack_lifecycle",
      schema: { kind: "ddl", sql: DDL },
    });
    try {
      const teardown = await env.session("teardown");
      const rotator = await env.session("rotator");

      const mayCommit = barrier();
      const lockHeld = barrier();

      const fencedMutation = teardown.db.transaction(async (tx) => {
        expect(
          await lockSlackLifecycleFence(tx, {
            integrationId: "integration-1",
            bindingRevision: 7,
            disabledReason: "revoked",
          }),
        ).toBe(true);
        await tx.execute(sql`INSERT INTO mutation_order (actor) VALUES ('teardown')`);
        lockHeld.release();
        await mayCommit.wait;
      });
      await lockHeld.wait;

      const rotation = rotator.db
        .update(projectIntegrations)
        .set({ bindingRevision: 8, disabledAt: null, disabledReason: null })
        .where(eq(projectIntegrations.id, "integration-1"))
        .then(async () => {
          await rotator.query("INSERT INTO mutation_order (actor) VALUES ('rotation')");
        });

      // The positive proof, straight from the server: PostgreSQL reports the
      // rotator's backend as waiting on a lock held by the teardown backend.
      // Asserting this with a sleep (as this spec used to) only shows the
      // statement was slow, not that it was blocked.
      const blockers = await env.waitUntilBlocked(rotator);
      expect(blockers).toContain(teardown.pid);
      expect(await settleState(rotation)).toBe("pending");

      // Nothing the rotator wants to write is visible from an independent
      // connection yet, and the teardown's own uncommitted row is not either.
      expect(await env.readCommitted("SELECT actor FROM mutation_order")).toEqual([]);

      mayCommit.release();
      await Promise.all([fencedMutation, rotation]);
      await env.assertNotBlocked(rotator);

      // Read the outcome through a connection that participated in neither
      // transaction, so a single session cannot fake the ordering.
      const order = await env.readCommitted<{ actor: string }>(
        "SELECT actor FROM mutation_order ORDER BY position",
      );
      expect(order.map((row) => row.actor)).toEqual(["teardown", "rotation"]);

      // The fence is revision-scoped: after the rotation committed revision 8,
      // the revision-7 fence must no longer match.
      await teardown.db.transaction(async (tx) => {
        expect(
          await lockSlackLifecycleFence(tx, {
            integrationId: "integration-1",
            bindingRevision: 7,
            disabledReason: "revoked",
          }),
        ).toBe(false);
      });
    } finally {
      await env.destroy();
    }
  });
});

describePostgres("Slack task-channel rebind and send admission (PostgreSQL)", () => {
  let env: PostgresTestEnv;
  let seed: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let keeper: PostgresSession;
  const firstQueries: string[] = [];
  const secondQueries: string[] = [];
  beforeAll(async () => {
    env = await createPostgresTestEnv({ label: "slack-rebind", schema: { kind: "app" } });
    [seed, first, second, keeper] = await Promise.all([
      env.session("rebind fixture"),
      env.session("repair or sending actor", {
        onQuery: (query) => {
          firstQueries.push(query);
        },
      }),
      env.session("authority writer or sending actor", {
        onQuery: (query) => {
          secondQueries.push(query);
        },
      }),
      env.session("rebind lock holder"),
    ]);
    setTestDb(seed.db);
  }, 180_000);
  afterEach(() => {
    setSlackRoutingClientFactory();
  });
  afterAll(async () => {
    setTestDb(null);
    await env.destroy();
  });

  async function fixture(options: FakeSlackOptions = {}) {
    const s = await scaffoldTask(seed.db, { withWorker: false, taskStatus: "running" });
    const integration = await seedSlackIntegration(seed.db, s);
    const client = createFakeSlackClient(options);
    setSlackRoutingClientFactory(() => client);
    const [channel] = await seed.db
      .insert(taskChannels)
      .values({
        taskId: s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: randomUUID(),
        coordinates: {
          installationId: integration.integration.id,
          channel: "CREBIND",
          thread_ts: "1.0",
        },
        accessRevision: integration.integration.accessRevision,
        bindingRevision: integration.binding.bindingRevision,
        statusSnapshot: {
          phase: "execute",
          outcome: null,
          activity: "working",
          messageText: null,
          targets: [{ messageId: "1.1", role: "origin", state: "working", answered: false }],
          composer: null,
        },
      })
      .returning();
    if (!channel) throw new Error("rebind channel missing");
    await seed.db
      .delete(integrationStatusRefreshes)
      .where(eq(integrationStatusRefreshes.taskId, s.taskId));
    return { s, integration, channel, client };
  }
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  async function currentChannel(id: string) {
    const [row] = await seed.db.select().from(taskChannels).where(eq(taskChannels.id, id));
    if (!row) throw new Error("channel disappeared");
    return row;
  }
  async function post(f: Fixture, key = randomUUID()) {
    return seed.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: f.s.taskId, channelId: f.channel.id },
        op: "post",
        payload: { op: "post", text: key },
        actor: { kind: "agent", agentId: f.s.coordinator.id },
        idempotencyKey: key,
      }),
    );
  }
  async function claim(id: string) {
    const rows = await createIntegrationOutboxDispatchJob(seed.db).claim(seed.db, { limit: 100 });
    const op = rows.find((row) => row.id === id);
    if (!op) throw new Error("exact rebind send was not claimed");
    return op;
  }
  const opState = (id: string) =>
    env.readCommitted<{
      status: string;
      last_error_code: string | null;
      provider_message_id: string | null;
    }>("SELECT status,last_error_code,provider_message_id FROM integration_outbox WHERE id = $1", [
      id,
    ]);
  const phase = (ids: string[]) =>
    env.readCommitted(
      "SELECT task_id,phase,outcome FROM task_states WHERE task_id IN (SELECT jsonb_array_elements_text($1::jsonb)) ORDER BY task_id",
      [JSON.stringify(ids)],
    );
  async function bump(db: AppDb, f: Fixture, mode: "valid" | "disable" | "cycle" = "valid") {
    await db.transaction(async (tx) => {
      const current = await lockSlackAccountIntegration(tx, f.integration.integration.id);
      if (!current) throw new Error("installation disappeared");
      await tx
        .update(accountIntegrations)
        .set({
          accessRevision: current.accessRevision + 1,
          ...(mode === "valid"
            ? {}
            : { disabledAt: new Date(), disabledReason: "revoked" as const }),
        })
        .where(eq(accountIntegrations.id, current.id));
      await requestInstallationChannelRebind(tx, current.id, { disableAccess: mode !== "valid" });
      if (mode === "cycle") {
        await tx
          .update(accountIntegrations)
          .set({
            accessRevision: current.accessRevision + 2,
            disabledAt: null,
            disabledReason: null,
          })
          .where(eq(accountIntegrations.id, current.id));
        await requestInstallationChannelRebind(tx, current.id);
      }
    });
  }
  type DisableScope = "binding" | "installation";
  async function changeAuthority(
    db: AppDb,
    f: Fixture,
    scope: DisableScope,
    disabled: boolean,
    displayTime = new Date(),
  ) {
    await db.transaction(async (tx) => {
      const parent = await lockSlackAccountIntegration(tx, f.integration.integration.id);
      const [binding] = await tx
        .select()
        .from(projectIntegrations)
        .where(eq(projectIntegrations.id, f.integration.binding.id))
        .for("update");
      if (!parent || !binding) throw new Error("rebind authority missing");
      if (scope === "binding") {
        await tx
          .update(projectIntegrations)
          .set({
            bindingRevision: binding.bindingRevision + 1,
            disabledAt: disabled ? displayTime : null,
            disabledReason: disabled ? "access_revoked" : null,
          })
          .where(eq(projectIntegrations.id, binding.id));
        await requestBindingChannelRebind(tx, binding.id, { disableBinding: disabled });
      } else {
        await tx
          .update(accountIntegrations)
          .set({
            accessRevision: parent.accessRevision + 1,
            disabledAt: disabled ? displayTime : null,
            disabledReason: disabled ? "revoked" : null,
          })
          .where(eq(accountIntegrations.id, parent.id));
        await requestInstallationChannelRebind(tx, parent.id, { disableAccess: disabled });
      }
    });
  }
  async function attachRoute(
    tx: Tx,
    f: Fixture,
    thread: string,
    onAuthority?: () => Promise<void>,
  ) {
    const context = await lockSlackChannelRebindAuthority(tx, {
      accountId: f.s.accountId,
      projectId: f.s.projectId,
      bindingId: f.integration.binding.id,
      connectionKey: f.integration.integration.id,
    });
    if (!context) throw new Error("attachment authority unavailable");
    await onAuthority?.();
    await lockLifecycleTaskPrefix(tx, f.s.taskId);
    const [channel] = await tx
      .insert(taskChannels)
      .values({
        taskId: f.s.taskId,
        provider: "slack",
        kind: "thread",
        logicalKey: randomUUID(),
        coordinates: { ...f.channel.coordinates, thread_ts: thread },
        accessRevision: context.integration.accessRevision,
        bindingRevision: context.binding.bindingRevision,
      })
      .returning();
    if (!channel) throw new Error("attachment missing");
    return channel;
  }

  it.each(["binding", "installation"] as const)(
    "revision floor: %s disable waiting behind an admitted attachment closes it after re-enable",
    async (scope) => {
      const f = await fixture();
      const attachment = await env.session(`floor ${scope} admitted attachment`);
      const disabler = await env.session(`floor ${scope} disabling writer`);
      const entered = barrier();
      const release = barrier();
      const deadlocks = await deadlockCount(env, [attachment, disabler]);
      const attaching = attachment.db.transaction((tx) =>
        attachRoute(tx, f, "before-disable", async () => {
          entered.release();
          await release.wait;
        }),
      );
      void Promise.allSettled([attaching]);
      let disabling: Promise<void> | undefined;
      try {
        await entered.wait;
        const displayTime = new Date("2000-01-01T00:00:00Z");
        disabling = changeAuthority(disabler.db, f, scope, true, displayTime);
        void Promise.allSettled([disabling]);
        expect(await env.waitUntilBlocked(disabler, { operation: disabling })).toContain(
          attachment.pid,
        );
        release.release();
        const channel = await attaching;
        await disabling;
        expect(channel.createdAt.getTime()).toBeGreaterThan(displayTime.getTime());
        await changeAuthority(seed.db, f, scope, false);
        const [demand] = await seed.db
          .select()
          .from(integrationChannelRebinds)
          .where(eq(integrationChannelRebinds.bindingId, f.integration.binding.id));
        expect(demand?.disableBindingRevFloor).toBe(
          scope === "binding" ? f.integration.binding.bindingRevision + 1 : null,
        );
        expect(demand?.disableAccessRevFloor).toBe(
          scope === "installation" ? f.integration.integration.accessRevision + 1 : null,
        );
        await materializeChannelRebind(first.db, f.integration.binding.id);
        expect((await currentChannel(channel.id)).status).toBe("closed");
        expect(await deadlockCount(env, [attachment, disabler])).toBe(deadlocks);
      } finally {
        release.release();
        await Promise.allSettled([attaching, ...(disabling ? [disabling] : [])]);
        await Promise.all([attachment.end(), disabler.end()]);
      }
    },
  );

  it.each(["binding", "installation"] as const)(
    "revision floor: %s re-enable retains an attachment from an older-started transaction",
    async (scope) => {
      const f = await fixture();
      const attachment = await env.session(`floor ${scope} older transaction`);
      const started = barrier();
      const release = barrier();
      const attaching = attachment.db.transaction(async (tx) => {
        await tx.execute(sql`SELECT transaction_timestamp()`);
        started.release();
        await release.wait;
        return attachRoute(tx, f, "after-reenable");
      });
      void Promise.allSettled([attaching]);
      try {
        await started.wait;
        const displayTime = new Date();
        await changeAuthority(seed.db, f, scope, true, displayTime);
        await changeAuthority(seed.db, f, scope, false);
        release.release();
        const channel = await attaching;
        expect(channel.createdAt.getTime()).toBeLessThanOrEqual(displayTime.getTime());
        expect(scope === "binding" ? channel.bindingRevision : channel.accessRevision).toBe(
          (scope === "binding"
            ? f.integration.binding.bindingRevision
            : f.integration.integration.accessRevision) + 2,
        );
        await materializeChannelRebind(first.db, f.integration.binding.id);
        expect((await currentChannel(f.channel.id)).status).toBe("closed");
        expect((await currentChannel(channel.id)).status).toBe("active");
      } finally {
        release.release();
        await Promise.allSettled([attaching]);
        await attachment.end();
      }
    },
  );

  const assertAccountWait = (queries: string[]) => {
    // These waiters enter through lockSlackAccountIntegration: installation
    // non-key authority still serializes with the uncommitted revision writer.
    expect(queries.at(-1)).toMatch(/from "account_integrations"[\s\S]*for no key update$/i);
  };

  it.each(["binding", "installation"] as const)(
    "Canvas discovery and dispatch cannot refresh below the %s disable floor after re-enable",
    async (scope) => {
      const f = await fixture();
      const pending = await post(f);
      const claimed = await claim(pending.id);
      await changeAuthority(seed.db, f, scope, true);
      await changeAuthority(seed.db, f, scope, false);
      const before = await currentChannel(f.channel.id);
      expect(
        await readSlackTaskChannelAuthorization(first.db, {
          accountId: f.s.accountId,
          projectId: f.s.projectId,
          channel: before,
        }),
      ).toBeNull();
      expect(await currentChannel(f.channel.id)).toEqual(before);
      await createIntegrationOutboxDispatchJob(second.db).run(claimed);
      expect(await opState(pending.id)).toMatchObject([{ status: "failed" }]);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
      await materializeChannelRebind(seed.db, f.integration.binding.id);
      expect((await currentChannel(f.channel.id)).status).toBe("closed");
    },
  );

  it("refresh waits for task ownership without holding the channel while an actual provider response settles", async () => {
    const remote = barrier(),
      finishRemote = barrier();
    const f = await fixture({
      afterPostMessage: async () => {
        remote.release();
        await finishRemote.wait;
      },
    });
    const oldOp = await post(f),
      oldClaim = await claim(oldOp.id);
    const settling = createIntegrationOutboxDispatchJob(first.db).run(oldClaim);
    void Promise.allSettled([settling]);
    let refreshing: Promise<unknown> | undefined;
    let holding = false;
    try {
      await remote.wait;
      const newOp = await post(f),
        newClaim = await claim(newOp.id);
      await keeper.query("BEGIN");
      holding = true;
      await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR NO KEY UPDATE", [f.s.taskId]);
      finishRemote.release();
      expect(await env.waitUntilBlocked(first, { operation: settling })).toContain(keeper.pid);
      await bump(seed.db, f);
      const before = await deadlockCount(env, [seed]);
      refreshing = createIntegrationOutboxDispatchJob(second.db).run(newClaim);
      void Promise.allSettled([refreshing]);
      await env.waitUntilBlocked(second, { operation: refreshing });
      // PostgreSQL queues settlement first on the task. Refresh must not hold its channel.
      await keeper.query("SELECT id FROM task_channels WHERE id = $1 FOR UPDATE NOWAIT", [
        f.channel.id,
      ]);
      await keeper.query("COMMIT");
      holding = false;
      await Promise.all([settling, refreshing]);
      expect(await opState(oldOp.id)).toMatchObject([{ status: "sent" }]);
      expect(await opState(newOp.id)).toMatchObject([{ status: "sent" }]);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(2);
      expect(await deadlockCount(env, [first, second])).toBe(before);
    } finally {
      finishRemote.release();
      if (holding) await keeper.query("ROLLBACK");
      await Promise.allSettled([settling, ...(refreshing ? [refreshing] : [])]);
    }
  });

  it("a terminal superseded-DM closure notice sends after closure without reopening ordinary DM sends", async () => {
    const f = await fixture();
    await seed.db.insert(externalIdentities).values({
      id: randomUUID(),
      accountId: f.s.accountId,
      provider: "slack",
      externalWorkspaceId: f.integration.integration.externalWorkspaceId,
      externalUserId: "UREBINDOWNER",
      userId: f.s.userId,
      provenance: "admin_mapping",
    });
    await seed.db
      .update(taskChannels)
      .set({
        kind: "dm",
        privacy: "private",
        ownerUserId: f.s.userId,
        coordinates: {
          installationId: f.integration.integration.id,
          channel: "DREBIND",
          thread_ts: "1.0",
          ownerProviderUserId: "UREBINDOWNER",
        },
      })
      .where(eq(taskChannels.id, f.channel.id));
    const [successor] = await seed.db
      .insert(taskChannels)
      .values({
        taskId: f.s.taskId,
        provider: "slack",
        kind: "dm",
        logicalKey: randomUUID(),
        coordinates: {
          installationId: f.integration.integration.id,
          channel: "DREBIND",
          thread_ts: "2.0",
          ownerProviderUserId: "UREBINDOWNER",
        },
        privacy: "private",
        ownerUserId: f.s.userId,
        accessRevision: f.integration.integration.accessRevision,
        bindingRevision: f.integration.binding.bindingRevision,
      })
      .returning();
    if (!successor) throw new Error("successor missing");
    const root = await seed.db.transaction((tx) =>
      enqueueOutboxOp(tx, {
        subject: { taskId: f.s.taskId, channelId: successor.id },
        op: "create_root",
        payload: { op: "create_root", text: "Successor root" },
        actor: { kind: "agent", agentId: f.s.coordinator.id },
        rootGeneration: successor.rootGeneration,
        idempotencyKey: randomUUID(),
      }),
    );
    await seed.db
      .update(integrationOutbox)
      .set({
        status: "sent",
        providerMessageId: "2.0",
        receipt: { coordinates: { channel: "DREBIND", thread_ts: "2.0" } },
      })
      .where(eq(integrationOutbox.id, root.id));
    await seed.db
      .update(taskChannels)
      .set({ status: "closed", closedAt: new Date() })
      .where(eq(taskChannels.id, f.channel.id));
    const notice = await seed.db.transaction((tx) =>
      enqueueLifecycleOutboxOp(tx, {
        subject: { taskId: f.s.taskId, channelId: f.channel.id },
        op: "closure_notice",
        payload: {
          op: "closure_notice",
          reason: "superseded",
          successorChannelId: successor.id,
          successorRootGeneration: successor.rootGeneration,
          linkAllowed: true,
        },
        actor: { kind: "system" },
        laneRole: "terminal",
        dependsOnOpId: root.id,
        idempotencyKey: randomUUID(),
      }),
    );
    await createIntegrationOutboxDispatchJob(first.db).run(await claim(notice.id));
    expect(await opState(notice.id)).toMatchObject([{ status: "sent" }]);
    expect(
      f.client
        .callsTo("chat.postMessage")
        .some((call) => JSON.stringify(call.args).includes("Continued in a new thread")),
    ).toBe(true);
    expect(f.client.callsTo("chat.getPermalink")).toHaveLength(1);
    expect((await currentChannel(f.channel.id)).status).toBe("closed");
    await expect(post(f)).rejects.toThrow(/closed/i);
  });

  it("rebind admission: the first send after a harmless revision bump refreshes its exact proof and succeeds", async () => {
    const f = await fixture();
    const pending = await post(f);
    const claimed = await claim(pending.id);
    const gate = await installTriggerGate(
      keeper,
      "account_integrations",
      "UPDATE",
      `NEW.id = '${f.integration.integration.id}' AND NEW.access_revision = ${f.integration.integration.accessRevision + 1}`,
      "AFTER",
    );
    await gate.close();
    const before = await deadlockCount(env, [first, second]);
    const writing = bump(first.db, f);
    const observed = Promise.allSettled([writing]);
    let sending: Promise<unknown> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: writing })).toContain(keeper.pid);
      sending = createIntegrationOutboxDispatchJob(second.db).run(claimed);
      const both = Promise.allSettled([writing, sending]);
      expect(await env.waitUntilBlocked(second, { operation: sending })).toContain(first.pid);
      assertAccountWait(secondQueries);
      expect(await opState(pending.id)).toMatchObject([{ status: "pending" }]);
      expect(
        await env.readCommitted("SELECT access_revision FROM account_integrations WHERE id = $1", [
          f.integration.integration.id,
        ]),
      ).toEqual([{ access_revision: f.integration.integration.accessRevision }]);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(0);
      await gate.open();
      expect((await both).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      expect(await opState(pending.id)).toMatchObject([
        {
          status: "sent",
          last_error_code: null,
          provider_message_id: expect.any(String) as string,
        },
      ]);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
      expect((await currentChannel(f.channel.id)).accessRevision).toBe(
        f.integration.integration.accessRevision + 1,
      );
      await createIntegrationOutboxDispatchJob(second.db).run(claimed);
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
      expect(await deadlockCount(env, [first, second])).toBe(before);
    } finally {
      await gate.open();
      await Promise.allSettled([writing, ...(sending ? [sending] : [])]);
      await observed;
      await gate.drop();
    }
  });

  it("rebind admission: sending committed first settles its valid-lease provider outcome after revocation closes the channel", async () => {
    const posted = barrier(),
      finishRemote = barrier();
    const f = await fixture({
      afterPostMessage: async () => {
        posted.release();
        await finishRemote.wait;
      },
    });
    const pending = await post(f);
    const claimed = await claim(pending.id);
    const before = await deadlockCount(env, [first, second]);
    const sending = createIntegrationOutboxDispatchJob(first.db).run(claimed);
    const observed = Promise.allSettled([sending]);
    let writing: Promise<void> | undefined;
    try {
      await Promise.race([
        posted.wait,
        sending.then(() => {
          throw new Error("admitted send never reached provider");
        }),
      ]);
      await assertSessionConnectionFree(first);
      expect(await opState(pending.id)).toMatchObject([{ status: "sending" }]);
      writing = bump(second.db, f, "disable");
      await writing;
      const phaseBefore = await phase([f.s.taskId]);
      await materializeChannelRebind(seed.db, f.integration.binding.id);
      expect((await currentChannel(f.channel.id)).status).toBe("closed");
      expect(await phase([f.s.taskId])).toEqual(phaseBefore);
      finishRemote.release();
      await sending;
      expect(await opState(pending.id)).toMatchObject([
        {
          status: "sent",
          last_error_code: null,
          provider_message_id: expect.any(String) as string,
        },
      ]);
      expect((await currentChannel(f.channel.id)).status).toBe("closed");
      expect(f.client.callsTo("chat.postMessage")).toHaveLength(1);
      expect(await deadlockCount(env, [first, second])).toBe(before);
    } finally {
      finishRemote.release();
      await Promise.allSettled([sending, ...(writing ? [writing] : [])]);
      await observed;
    }
  });

  for (const revoked of [false, true]) {
    it(`rebind sweep vs send (${revoked ? "revoked" : "accessible"}): authority precedes task, no cycle, and task phase stays unchanged`, async () => {
      const f = await fixture();
      const pending = await post(f);
      const claimed = await claim(pending.id);
      await bump(seed.db, f, revoked ? "disable" : "valid");
      let sendClaim = claimed;
      let freshOpId: string | undefined;
      if (!revoked) {
        // A newly attached route already carries current authority. Its send must acquire
        // the same authority prefix as repair of the older route on this task.
        const [freshChannel] = await seed.db
          .insert(taskChannels)
          .values({
            ...f.channel,
            id: randomUUID(),
            logicalKey: randomUUID(),
            coordinates: { ...f.channel.coordinates, thread_ts: "4.0" },
            accessRevision: f.integration.integration.accessRevision + 1,
          })
          .returning();
        if (!freshChannel) throw new Error("fresh route missing");
        const fresh = await post({ ...f, channel: freshChannel });
        freshOpId = fresh.id;
        sendClaim = await claim(fresh.id);
      }
      const phaseBefore = await phase([f.s.taskId]);
      const before = await deadlockCount(env, [first, second, keeper]);
      await keeper.query("BEGIN");
      await keeper.query("SELECT id FROM tasks WHERE id = $1 FOR UPDATE", [f.s.taskId]);
      const sweep = rebindTaskChannelsForBinding(first.db, f.integration.binding.id, f.s.taskId);
      const observed = Promise.allSettled([sweep]);
      let sending: Promise<unknown> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: sweep })).toContain(keeper.pid);
        expect(firstQueries.at(-1)).toMatch(/from "tasks".*for no key update/i);
        sending = createIntegrationOutboxDispatchJob(second.db).run(sendClaim);
        const both = Promise.allSettled([sweep, sending]);
        if (revoked) {
          // A committed disabled installation can refuse immediately, without waiting for repair.
          await sending;
        } else {
          expect(await env.waitUntilBlocked(second, { operation: sending })).toContain(first.pid);
          assertAccountWait(secondQueries);
        }
        expect((await currentChannel(f.channel.id)).accessRevision).toBe(
          f.integration.integration.accessRevision,
        );
        expect((await currentChannel(f.channel.id)).status).toBe("active");
        await keeper.query("COMMIT");
        expect((await both).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(f.client.callsTo("chat.postMessage")).toHaveLength(revoked ? 0 : 1);
        expect(await phase([f.s.taskId])).toEqual(phaseBefore);
        if (revoked) {
          expect((await currentChannel(f.channel.id)).status).toBe("closed");
          expect(await opState(pending.id)).toMatchObject([{ status: "failed" }]);
          expect(["channel_authority_disabled", "destination_unauthorized"]).toContain(
            (await opState(pending.id))[0]?.last_error_code,
          );
          expect(
            await env.readCommitted(
              "SELECT payload->>'reason' AS reason FROM events WHERE task_id = $1 AND event_type = 'TaskChannelClosed' AND payload->>'channelId' = $2",
              [f.s.taskId, f.channel.id],
            ),
          ).toEqual([{ reason: "channel_authority_disabled" }]);
          await expect(post(f)).rejects.toThrow("channel_closed");
        } else {
          expect(await currentChannel(f.channel.id)).toMatchObject({
            status: "active",
            accessRevision: f.integration.integration.accessRevision + 1,
            bindingRevision: f.integration.binding.bindingRevision,
          });
          if (!freshOpId) throw new Error("fresh send id missing");
          expect(await opState(freshOpId)).toMatchObject([{ status: "sent" }]);
          await createIntegrationOutboxDispatchJob(second.db).run(claimed);
          expect(await opState(pending.id)).toMatchObject([{ status: "sent" }]);
          await materializeChannelStatusRefresh(seed.db, f.s.taskId);
          const statuses = await env.readCommitted<{ id: string }>(
            "SELECT id FROM integration_outbox WHERE channel_id = $1 AND op = 'status' AND status = 'pending' ORDER BY lifecycle_seq DESC",
            [f.channel.id],
          );
          if (!statuses[0]) throw new Error("fresh status missing");
          await createIntegrationOutboxDispatchJob(second.db).run(await claim(statuses[0].id));
          expect(await opState(statuses[0].id)).toMatchObject([{ status: "sent" }]);
          expect(f.client.callsTo("chat.postMessage")).toHaveLength(2);
        }
        expect(await deadlockCount(env, [first, second, keeper])).toBe(before);
      } finally {
        await keeper.query("ROLLBACK");
        await Promise.allSettled([sweep, ...(sending ? [sending] : [])]);
        await observed;
      }
    });
  }

  for (const cycle of [false, true]) {
    it(`rebind second bump (${cycle ? "sticky disable-reenable" : "new access"}): an old full-pass CAS retains demand and re-drain converges every task and sibling binding`, async () => {
      const f = await fixture();
      const secondTaskId = await insertTaskWithBaselineState(
        seed,
        {
          accountId: f.s.accountId,
          userId: f.s.userId,
          projectId: f.s.projectId,
          roleId: f.s.coordinatorRoleId,
          workflowId: f.s.workflowId,
        },
        { number: 2 },
      );
      const sibling = await scaffoldTask(seed.db, {
        accountId: f.s.accountId,
        userId: f.s.userId,
        withWorker: false,
      });
      const siblingBinding = await seedSlackBinding(seed.db, sibling, f.integration.integration);
      await seedSlackProjectAccess(seed.db, f.integration.integration, sibling.projectId);
      const [secondChannel, siblingChannel] = await seed.db
        .insert(taskChannels)
        .values([
          {
            taskId: secondTaskId,
            provider: "slack",
            kind: "thread",
            logicalKey: randomUUID(),
            coordinates: {
              installationId: f.integration.integration.id,
              channel: "CREBIND2",
              thread_ts: "2.0",
            },
            accessRevision: f.integration.integration.accessRevision,
            bindingRevision: f.integration.binding.bindingRevision,
          },
          {
            taskId: sibling.taskId,
            provider: "slack",
            kind: "thread",
            logicalKey: randomUUID(),
            coordinates: {
              installationId: f.integration.integration.id,
              channel: "CSIBLING",
              thread_ts: "3.0",
            },
            accessRevision: f.integration.integration.accessRevision,
            bindingRevision: siblingBinding.bindingRevision,
          },
        ])
        .returning();
      if (!secondChannel || !siblingChannel) throw new Error("multi-task channel fixtures missing");
      expect(f.s.taskId < secondTaskId).toBe(true);
      const allTasks = [f.s.taskId, secondTaskId, sibling.taskId];
      const phaseBefore = await phase(allTasks);
      await bump(seed.db, f);
      const reached = barrier(),
        continuePass = barrier();
      let pause = true;
      // The first task unit has COMMITTED and released authority before parking the full pass.
      const sweepDb = new Proxy(first.db, {
        get(target, property, receiver): unknown {
          if (property !== "transaction") return Reflect.get(target, property, receiver);
          return async <T>(body: (tx: never) => Promise<T>): Promise<T> => {
            const result = await first.db.transaction((tx) => body(tx as never));
            if (pause) {
              pause = false;
              reached.release();
              await continuePass.wait;
            }
            return result;
          };
        },
      }) as AppDb;
      const gate = await installTriggerGate(
        keeper,
        "account_integrations",
        "UPDATE",
        `NEW.id = '${f.integration.integration.id}' AND NEW.access_revision = ${f.integration.integration.accessRevision + 2}`,
        "AFTER",
      );
      await gate.close();
      const before = await deadlockCount(env, [first, second]);
      const sweep = materializeChannelRebind(sweepDb, f.integration.binding.id);
      const observed = Promise.allSettled([sweep]);
      let writing: Promise<void> | undefined;
      try {
        await Promise.race([
          reached.wait,
          sweep.then(() => {
            throw new Error("full sweep missed task commit gate");
          }),
        ]);
        await assertSessionConnectionFree(first);
        expect((await currentChannel(f.channel.id)).accessRevision).toBe(
          f.integration.integration.accessRevision + 1,
        );
        expect((await currentChannel(secondChannel.id)).accessRevision).toBe(
          f.integration.integration.accessRevision,
        );
        writing = bump(second.db, f, cycle ? "cycle" : "valid");
        const both = Promise.allSettled([sweep, writing]);
        expect(await env.waitUntilBlocked(second, { operation: writing })).toContain(keeper.pid);
        continuePass.release();
        expect(await env.waitUntilBlocked(first, { operation: sweep })).toContain(second.pid);
        assertAccountWait(firstQueries);
        expect(
          await env.readCommitted(
            "SELECT access_revision FROM integration_channel_rebinds WHERE binding_id = $1",
            [f.integration.binding.id],
          ),
        ).toEqual([{ access_revision: f.integration.integration.accessRevision + 1 }]);
        await gate.open();
        expect((await both).map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        const newest = f.integration.integration.accessRevision + (cycle ? 3 : 2);
        const [retained] = await seed.db
          .select()
          .from(integrationChannelRebinds)
          .where(eq(integrationChannelRebinds.bindingId, f.integration.binding.id));
        expect(retained?.accessRevision).toBe(newest);
        const mid = await currentChannel(secondChannel.id);
        expect(mid.status).toBe(cycle ? "closed" : "active");
        if (!cycle) expect(mid.accessRevision).toBe(newest);
        await materializeChannelRebind(seed.db, f.integration.binding.id);
        await materializeChannelRebind(seed.db, siblingBinding.id);
        for (const id of [f.channel.id, secondChannel.id, siblingChannel.id]) {
          const channel = await currentChannel(id);
          expect(channel.status).toBe(cycle ? "closed" : "active");
          if (!cycle) expect(channel.accessRevision).toBe(newest);
        }
        expect(
          await seed.db
            .select()
            .from(integrationChannelRebinds)
            .where(eq(integrationChannelRebinds.connectionKey, f.integration.integration.id)),
        ).toHaveLength(0);
        expect(await phase(allTasks)).toEqual(phaseBefore);
        if (cycle) {
          // A fresh demand against enabled authority cannot resurrect any cutoff-closed channel.
          await seed.db.transaction((tx) =>
            requestInstallationChannelRebind(tx, f.integration.integration.id),
          );
          await materializeChannelRebind(seed.db, f.integration.binding.id);
          await materializeChannelRebind(seed.db, siblingBinding.id);
          for (const id of [f.channel.id, secondChannel.id, siblingChannel.id])
            expect((await currentChannel(id)).status).toBe("closed");
          expect(
            await env.readCommitted(
              "SELECT id FROM events WHERE task_id IN (SELECT jsonb_array_elements_text($1::jsonb)) AND event_type = 'TaskChannelClosed'",
              [JSON.stringify(allTasks)],
            ),
          ).toHaveLength(3);
        }
        expect(await deadlockCount(env, [first, second])).toBe(before);
      } finally {
        continuePass.release();
        await gate.open();
        await Promise.allSettled([sweep, ...(writing ? [writing] : [])]);
        await observed;
        await gate.drop();
      }
    });
  }
});
