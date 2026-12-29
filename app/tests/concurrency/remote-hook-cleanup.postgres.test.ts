import { randomUUID } from "node:crypto";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { dbNow, dbNowMinus, dbNowPlus } from "@/server/db/sql-clock";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  accounts,
  members,
  users,
  hardDeletionRequests,
  projectGitRemotes,
  projectHookCleanups,
  projectHookReconciles,
  projectWebhookRegistrations,
  projects,
  runtimes,
  webhookDeliveries,
} from "@/server/db/schema";
import { RowLockBusyError } from "@/server/db/row-lock-busy";
import { UnsentDispatchContentionError } from "@/server/db/unsent-dispatch-contention";
import { GitProviderError, GitProviderRateLimitedError } from "@/server/git/errors";
import { createRemoteDeletion } from "@/server/engine/remote-deletion";
import * as canvas from "@/server/integrations/slack/canvas-mirror";
import {
  createRemoteHookCleanupExpiryJob,
  createRemoteHookCleanupJob,
} from "@/server/git/remote-hook-jobs";
import { remoteHookDispatch } from "@/server/git/remote-hook-dispatch";
import { retireProjectRemote } from "@/server/git/project-remotes";
import {
  expireRemoteHookCleanup,
  cancelRestoredRemoteHookCleanup,
  createRemoteHookCleanup,
  remoteHooksSettledForDeletion,
} from "@/server/git/remote-hook-cleanup";
import type {
  RemoteHookCleanupTarget,
  RemoteHookDispatchApi,
  RemoteHookDispatchInput,
  RemoteHookOperation,
  RemoteHookOperationResults,
} from "@/server/git/remote-hook-contracts";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import {
  HOOK_CALLBACK_MISMATCH,
  REPOSITORY_BOUND_HOOKS_CAPABILITY,
} from "@/server/runtime/protocol";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { heldDelivery, holdLocks } from "../helpers/postgres-lock-probes";

describePostgres("remote hook cleanup and retirement", () => {
  let env: PostgresTestEnv;
  let owner: PostgresSession;
  let actor: PostgresSession;
  let attempts: RemoteHookDispatchInput[];
  let deleteError: Error | null;
  let failingRepository: string | null;
  let recovered: string | null;
  const accountId = "account";
  const projectId = "project";
  const credentialWitness = {
    kind: "gitlab_bot" as const,
    integrationId: "bot-original",
    lifecycleRevision: 7,
    accessRevision: 4,
    slot: { secretId: "slot", updatedAt: "2026-01-01T00:00:00.000000Z", kid: "key" },
  };
  const makeTarget = (remoteId: string, forgeRepoId: string): RemoteHookCleanupTarget => ({
    target: {
      accountId,
      projectId,
      remoteId,
      forgeRepoId,
      provider: "gitlab",
      origin: "https://gitlab.com",
      repoUrl: `https://gitlab.com/group/${remoteId}`,
    },
    callback: { route: "remote", url: `https://unc.test/api/webhooks/${projectId}/${remoteId}` },
    credentialWitness,
    installedGeneration: randomUUID(),
    hookId: "17",
  });
  const a = makeTarget("a", "71");
  const b = makeTarget("b", "72");

  const dispatch: RemoteHookDispatchApi = {
    prepare() {
      return Promise.reject(new Error("Cleanup must not select a registrar"));
    },
    // The test transport handles only the two operations the cleanup worker can send.
    send<Op extends RemoteHookOperation>(
      _db: Parameters<RemoteHookDispatchApi["send"]>[0],
      input: RemoteHookDispatchInput & { operation: Op },
    ) {
      attempts.push(input);
      if (
        input.operation.type === "deleteWebhook" &&
        deleteError &&
        (!failingRepository || input.operation.expectedRepositoryId === failingRepository)
      ) {
        const error = deleteError;
        if (
          input.fence.kind === "cleanup" &&
          error instanceof GitProviderError &&
          (error.wireDetail?.httpStatus === 403 || error.mutationUnsent)
        )
          return owner.db
            .update(projectHookCleanups)
            .set({
              providerDispatchStartedAt: new Date(1),
              providerDispatchLeaseUntil: new Date(2),
            })
            .where(eq(projectHookCleanups.id, input.fence.cleanupId))
            .then(() => Promise.reject(error));
        return Promise.reject(error);
      }
      const result = input.operation.type === "findWebhookRegistration" ? { id: recovered } : null;
      return Promise.resolve(result as RemoteHookOperationResults[Op["type"]]);
    },
  };
  const service = createRemoteHookCleanup({
    dispatch,
    admission: {
      async hasPending(tx, ref) {
        const [row] = await tx
          .select({ id: webhookDeliveries.id })
          .from(webhookDeliveries)
          .where(
            and(
              eq(webhookDeliveries.scope, "remote"),
              eq(webhookDeliveries.projectId, ref.projectId),
              eq(webhookDeliveries.remoteId, ref.remoteId),
              ne(webhookDeliveries.status, "done"),
            ),
          );
        return row !== undefined;
      },
      async cancelForDeletion(tx, ref) {
        await tx
          .update(webhookDeliveries)
          .set({
            status: "done",
            lastError: "deletion_cancelled",
            completedAt: dbNow(),
          })
          .where(
            and(
              eq(webhookDeliveries.scope, "remote"),
              eq(webhookDeliveries.projectId, ref.projectId),
              eq(webhookDeliveries.remoteId, ref.remoteId),
              ne(webhookDeliveries.status, "done"),
            ),
          );
      },
    },
  });

  async function seedHook(input: RemoteHookCleanupTarget) {
    await owner.db.insert(projectGitRemotes).values({
      id: input.target.remoteId,
      accountId,
      projectId,
      name: input.target.remoteId,
      repoUrl: input.target.repoUrl,
      repoUrlKey: input.target.repoUrl,
      defaultBranch: "main",
      gitProvider: "gitlab",
      origin: input.target.origin,
      forgeRepoId: input.target.forgeRepoId,
      state: "attached",
      webhookId: input.hookId,
      webhookSecret: "opaque-test-cipher",
      webhookCallbackUrl: input.callback.url,
      webhookIntegrationId: credentialWitness.integrationId,
      webhookRegistrarKind: credentialWitness.kind,
      webhookCredentialWitness: credentialWitness,
      webhookInstalledGeneration: input.installedGeneration,
    });
  }

  async function tick(remoteId: string, hookId?: string) {
    const now = await dueWorkTime(owner.db);
    const [claimed] = await owner.db
      .update(projectHookCleanups)
      .set({
        claimToken: randomUUID(),
        claimUntil: new Date(now.getTime() + 180_000),
      })
      .where(
        and(
          eq(projectHookCleanups.remoteId, remoteId),
          isNull(projectHookCleanups.completedAt),
          hookId ? eq(projectHookCleanups.hookId, hookId) : undefined,
        ),
      )
      .returning();
    if (!claimed) throw new Error("Expected cleanup claim");
    const result = await service.worker.run(owner.db, claimed, now);
    await service.worker.complete(owner.db, claimed, result, now);
  }

  async function seedUnknownGitlabAttempt(input: RemoteHookCleanupTarget) {
    const id = randomUUID();
    const { target } = input;
    await owner.db.insert(projectWebhookRegistrations).values({
      id,
      projectId,
      remoteId: target.remoteId,
      forgeRepoId: target.forgeRepoId,
      repoUrl: target.repoUrl,
      provider: target.provider,
      callbackUrl: input.callback.url,
      credentialWitness,
      state: "unknown",
      providerDispatchStartedAt: dbNow(),
    });
    return id;
  }

  async function seedHardDeletion() {
    await owner.db
      .insert(hardDeletionRequests)
      .values({ id: projectId, kind: "project", projectId, accountId });
    await owner.db
      .update(projects)
      .set({ canvasDeletionStartedAt: dbNow() })
      .where(eq(projects.id, projectId));
    return { accountId, projectId, requestId: projectId };
  }

  const cleanupForA = () => eq(projectHookCleanups.remoteId, a.target.remoteId);
  const readCleanupForA = async () => {
    const [row] = await owner.db.select().from(projectHookCleanups).where(cleanupForA());
    return row;
  };
  const readDeletionRequest = async () => {
    const [row] = await owner.db
      .select()
      .from(hardDeletionRequests)
      .where(eq(hardDeletionRequests.id, projectId));
    return row;
  };

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "remote_hook_cleanup", schema: { kind: "app" } });
    owner = await env.session("cleanup actor");
    actor = await env.session("ingress actor");
    attempts = [];
    deleteError = null;
    failingRepository = null;
    recovered = null;
    await owner.db
      .insert(accounts)
      .values({ id: accountId, slug: accountId, createdAt: new Date() });
    await owner.db.insert(projects).values({ id: projectId, slug: projectId, accountId });
    await seedHook(a);
    await seedHook(b);
  }, 180_000);
  afterEach(async () => env.destroy());

  type Holder = "delivery" | "remote" | "account";
  const hold: Record<Holder, () => ReturnType<typeof holdLocks>> = {
    delivery: () => heldDelivery(actor, a.target),
    remote: () =>
      holdLocks(actor, (tx) =>
        tx.select().from(projectGitRemotes).where(eq(projectGitRemotes.id, "a")).for("update"),
      ),
    account: () => holdLocks(actor, (tx) => lockAccountDeletionAuthority(tx, accountId, "update")),
  };

  /** One claimed cleanup, by default of the installed hook. The answer sees its reservation. */
  async function claimInstalledDelete(answer: () => Promise<null>, target = a) {
    await owner.db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, "b"));
    await owner.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await service.recordTarget(tx, target);
    });
    const job = createRemoteHookCleanupJob(owner.db, service.worker);
    const send = vi.spyOn(dispatch, "send").mockImplementationOnce(async () => {
      await owner.db
        .update(projectHookCleanups)
        .set({ providerDispatchStartedAt: new Date(1), providerDispatchLeaseUntil: new Date(2) });
      return answer();
    });
    const claim = async () => {
      await owner.db
        .update(projectHookCleanups)
        .set({ dueAt: new Date(1), retryNotBefore: null })
        .where(isNull(projectHookCleanups.completedAt));
      const [item] = await job.claim(owner.db, { limit: 1 });
      if (!item) throw new Error("Missing due cleanup");
      return item;
    };
    return { job, send, claim, item: await claim() };
  }

  it.each(
    (["delivery", "remote"] as const).flatMap((holder) =>
      [false, true].map((takeover) => ({ holder, takeover })),
    ),
  )(
    "keeps a confirmed deletion while its repository is held by $holder (project deletion takes over: $takeover)",
    async ({ holder, takeover }) => {
      const held: ReturnType<typeof holdLocks>[] = [];
      const { job, send, claim, item } = await claimInstalledDelete(async () => {
        const blocker = hold[holder]();
        held.push(blocker);
        await blocker.ready;
        return null;
      });
      try {
        await job.complete(item, await job.run(item));
        expect(await readCleanupForA()).toMatchObject({
          outcome: "deleted",
          completedAt: null,
          claimToken: null,
          dueAt: expect.any(Date) as Date,
          retryAttempts: 0,
          retryLastError: null,
        });
      } finally {
        await held[0]?.end();
      }
      if (takeover) await service.teardownForDeletion(owner.db, await seedHardDeletion());
      else {
        const again = await claim();
        await job.complete(again, await job.run(again));
      }
      expect(await readCleanupForA()).toMatchObject({
        outcome: "deleted",
        completedAt: expect.any(Date) as Date,
        dueAt: null,
        retryAttempts: 0,
      });
      const [remote] = await owner.db.select().from(projectGitRemotes);
      expect(remote).toMatchObject({ id: "a", webhookId: null });
      expect(await owner.db.select().from(projectHookReconciles)).toHaveLength(takeover ? 0 : 1);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([false, true])(
    "retries a DELETE that was refused before its send after the claim expired (swept: %s)",
    async (swept) => {
      const { job, send, claim, item } = await claimInstalledDelete(async () => {
        await owner.db.update(projectHookCleanups).set({ claimUntil: new Date(3) });
        if (swept) expect(await job.claim(actor.db, { limit: 1 })).toEqual([]);
        expect((await readCleanupForA())?.retryLastError).toBe(
          swept ? "deletion_dispatch_unknown" : null,
        );
        throw Object.assign(new UnsentDispatchContentionError("remote hook dispatch", "55P03"), {
          mutationUnsent: true,
        });
      });
      const refused = await job.run(item);
      expect(refused).toMatchObject({ contention: true, preserveRetry: true });
      await job.complete(item, refused);
      expect(await readCleanupForA()).toMatchObject({
        completedAt: null,
        claimToken: null,
        claimUntil: null,
        dueAt: expect.any(Date) as Date,
        retryAttempts: 0,
        retryLastError: null,
      });
      const again = await claim();
      await job.complete(again, await job.run(again));
      expect(await readCleanupForA()).toMatchObject({ outcome: "deleted", dueAt: null });
      expect(send).toHaveBeenCalledTimes(2);
      expect(attempts).toHaveLength(1);
    },
  );

  it.each([
    { cause: undefined, holder: null },
    { cause: new RowLockBusyError("projects"), holder: null },
    { cause: new RowLockBusyError("projects"), holder: "remote" as const },
  ])(
    "never repeats a DELETE without a confirmed answer (cause: $cause.name, held: $holder)",
    async ({ cause, holder }) => {
      const held: ReturnType<typeof holdLocks>[] = [];
      const { job, send, item } = await claimInstalledDelete(async () => {
        if (holder) {
          const blocker = hold[holder]();
          held.push(blocker);
          await blocker.ready;
        }
        throw new GitProviderError("Outcome is unconfirmed", null, "ambiguous", { cause });
      });
      try {
        await job.complete(item, await job.run(item));
      } finally {
        await held[0]?.end();
      }
      expect(await readCleanupForA()).toMatchObject({
        outcome: null,
        completedAt: null,
        claimToken: null,
        dueAt: null,
        retryLastError: "deletion_dispatch_unknown",
      });
      expect(await job.claim(owner.db, { limit: 1 })).toEqual([]);
      expect(send).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { request: "DELETE", status: 429, code: "rate_limited", reason: "hook_rate_limited" },
    { request: "read before the DELETE", status: 404, code: "not_found" },
    { request: "registration lookup", status: 404, code: "not_found" },
  ] as const)(
    "charges a $request that the forge answered with $status while the account is held",
    async ({ request, status, code, ...expected }) => {
      const lookup = request === "registration lookup";
      const registrationId = lookup ? await seedUnknownGitlabAttempt(a) : undefined;
      const held: ReturnType<typeof holdLocks>[] = [];
      const { job, claim, item } = await claimInstalledDelete(
        async () => {
          const blocker = hold.account();
          held.push(blocker);
          await blocker.ready;
          throw new GitProviderError("Refused", status, code, {
            wireProvider: "gitlab",
            wireDetail: { httpStatus: status, providerClass: code },
            ...(request === "read before the DELETE" ? { mutationUnsent: true } : {}),
          });
        },
        registrationId
          ? {
              ...a,
              hookId: `registration:${registrationId}`,
              registrationId,
              installedGeneration: null,
            }
          : a,
      );
      const read = async () => {
        const [row] = await owner.db
          .select()
          .from(projectHookCleanups)
          .where(eq(projectHookCleanups.id, item.row.id));
        return row;
      };
      try {
        await job.complete(item, await job.run(item));
      } finally {
        await held[0]?.end();
      }
      const refused = await read();
      expect(refused).toMatchObject({
        outcome: null,
        completedAt: null,
        claimToken: null,
        retryAttempts: 1,
        retryFirstFailedAt: expect.any(Date) as Date,
        retryLastError: "reason" in expected ? expected.reason : "hook_cleanup_unconfirmed",
        retryNotBefore: expect.any(Date) as Date,
      });
      expect(refused?.dueAt).toEqual(refused?.retryNotBefore);
      recovered = "18";
      const again = await claim();
      await job.complete(again, await job.run(again));
      expect(await read()).toMatchObject({
        outcome: lookup ? "cancelled" : "deleted",
        dueAt: null,
      });
    },
  );

  it.each(["live", "expired", "retiring", "project", "account"])(
    "settles compensation and rearms only live attachments: %s",
    async (mode) => {
      const db = owner.db;
      await db
        .update(projectGitRemotes)
        .set({
          webhookId: null,
          webhookSecret: null,
          webhookCallbackUrl: null,
          webhookIntegrationId: null,
          webhookRegistrarKind: null,
          webhookCredentialWitness: null,
          webhookInstalledGeneration: null,
          state: mode === "retiring" ? "retiring" : "attached",
        })
        .where(eq(projectGitRemotes.id, "a"));
      await db.transaction(async (tx) => {
        await lockAccountDeletionAuthority(tx, accountId);
        await service.recordTarget(tx, { ...a, installedGeneration: null });
      });
      const job = createRemoteHookCleanupJob(db, service.worker);
      const [item] = await job.claim(db, { limit: 1 });
      if (!item) throw new Error("Missing compensation");
      const result = await job.run(item);
      await db.update(projectHookCleanups).set({
        providerDispatchStartedAt: new Date(1),
        providerDispatchLeaseUntil: new Date(2),
        ...(mode === "live" ? {} : { claimUntil: new Date(3) }),
      });
      if (mode !== "live") {
        expect(await job.claim(db, { limit: 1 })).toEqual([]);
        expect((await readCleanupForA())?.retryLastError).toBe("deletion_dispatch_unknown");
      }
      if (mode === "project") await seedHardDeletion();
      if (mode === "account") await db.update(accounts).set({ deletionStartedAt: dbNow() });
      await job.complete(item, result);
      expect(await readCleanupForA()).toMatchObject({ outcome: "deleted" });
      const demands = await db.select().from(projectHookReconciles);
      if (mode === "expired" || mode === "live")
        expect(demands).toMatchObject([{ remoteId: "a", dueAt: expect.any(Date) as Date }]);
      else expect(demands).toEqual([]);
      expect(attempts).toHaveLength(1);
    },
  );

  it.each([
    "unsent",
    "unknown",
    "reclaimed",
    "confirmed",
    "replaced-positive",
    "before-adoption",
    "before-clock",
    "before-clock-replaced",
  ])("checks delayed ordinary evidence after deletion adoption: %s", async (mode) => {
    const db = owner.db;
    await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, "b"));
    await db.transaction((tx) => service.beginRetirement(tx, a.target));
    const [claimed] = await db
      .update(projectHookCleanups)
      .set({ claimToken: randomUUID(), claimUntil: sql`clock_timestamp()+interval '3 minutes'` })
      .where(cleanupForA())
      .returning();
    if (!claimed) throw new Error("Missing ordinary claim");
    const now = await dueWorkTime(db);
    deleteError =
      mode !== "unsent" && mode !== "unknown" && mode !== "reclaimed"
        ? null
        : mode === "unknown"
          ? new Error("Lost reply")
          : new GitProviderError("Deletion in progress", null, "conflict", {
              mutationUnsent: true,
            });
    const result = await service.worker.run(db, claimed, now);
    deleteError = null;
    await db
      .update(projectHookCleanups)
      .set({
        claimUntil: new Date(3),
        providerDispatchStartedAt: new Date(1),
        providerDispatchLeaseUntil: new Date(2),
      })
      .where(cleanupForA());
    const early = mode.startsWith("before-clock");
    if (mode === "before-clock-replaced")
      await db.update(projectHookCleanups).set({ claimToken: randomUUID() }).where(cleanupForA());
    if (early) await service.worker.complete(db, claimed, result, now);
    const input = { ...(await seedHardDeletion()), deletionClaim: randomUUID() };
    await db
      .update(hardDeletionRequests)
      .set({
        claimToken: input.deletionClaim,
        claimUntil: sql`clock_timestamp()+interval '3 minutes'`,
      })
      .where(eq(hardDeletionRequests.id, projectId));
    if (mode === "before-adoption") {
      await service.worker.complete(db, claimed, result, now);
      expect((await db.select().from(projectGitRemotes))[0]?.webhookId).toBe(a.hookId);
    }
    const pass = () => service.teardownForDeletion(db, input);
    if (mode === "before-adoption" || mode === "before-clock") {
      expect((await pass()).settled).toBe(true);
      expect(attempts).toHaveLength(1);
      return;
    }
    await db
      .update(projectHookCleanups)
      .set({ providerDispatchLeaseUntil: sql`clock_timestamp()+interval '3 minutes'` })
      .where(cleanupForA());
    expect((await pass()).settled).toBe(false);
    await db
      .update(projectHookCleanups)
      .set({ providerDispatchLeaseUntil: new Date(2) })
      .where(cleanupForA());
    if (mode === "before-clock-replaced") {
      expect((await readCleanupForA())?.outcome).toBeNull();
      expect(attempts).toHaveLength(1);
      return;
    }
    expect(await readCleanupForA()).toMatchObject({
      deletionRequestId: projectId,
      claimToken: claimed.claimToken,
    });
    if (mode === "reclaimed" || mode === "replaced-positive")
      await db.update(projectHookCleanups).set({ claimToken: randomUUID() }).where(cleanupForA());
    const adopted = await readCleanupForA();
    await service.worker.complete(db, claimed, result, now);
    if (mode === "confirmed") {
      expect(await readCleanupForA()).toMatchObject({ outcome: "deleted", claimToken: null });
      expect((await db.select().from(projectGitRemotes))[0]?.webhookId).toBe(a.hookId);
      expect((await pass()).settled).toBe(true);
      expect(attempts).toHaveLength(1);
      return;
    }
    if (mode !== "unsent") {
      expect(await readCleanupForA()).toEqual(adopted);
      return;
    }
    expect(await readCleanupForA()).toMatchObject({
      deletionRequestId: projectId,
      claimToken: null,
      completedAt: null,
      outcome: null,
    });
    await db.update(projectHookCleanups).set({ retryNotBefore: null }).where(cleanupForA());
    expect((await pass()).settled).toBe(true);
    expect(await readCleanupForA()).toMatchObject({ outcome: "deleted" });
  });

  it.each(["takeover", "expiry", "unknown", "adopted", "adopted-unknown"])(
    "retains in-flight deletion proof across %s",
    async (mode) => {
      const db = owner.db;
      await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, "b"));
      await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.org" });
      await db.insert(members).values({
        id: "m",
        userId: "owner",
        organizationId: accountId,
        role: "owner",
        createdAt: new Date(),
      });
      const services = (connection: typeof db) =>
        createRemoteDeletion(connection, {
          pending: () => Promise.resolve(false),
          claim: () => Promise.resolve(null),
          reconcile: () => Promise.resolve(null),
          settle: () => Promise.resolve({ kind: "settled" as const }),
          settled: () => Promise.resolve(true),
        });
      const direct = services(db);
      const input = {
        actorUserId: "owner",
        forceAbandonSlackCanvases: false,
        forceAbandonSlackTokens: false,
      };
      const target = { kind: "project" as const, projectId, accountId };
      const next = mode === "expiry" ? target : { kind: "account" as const, accountId };
      const send = vi.spyOn(remoteHookDispatch, "send").mockImplementation(async () => {
        await actor.db
          .update(projectHookCleanups)
          .set({
            ...(mode.startsWith("adopted") ? { claimUntil: new Date(3) } : {}),
            providerDispatchStartedAt: new Date(Date.now() - 2000),
            providerDispatchLeaseUntil: sql`clock_timestamp()+interval '3 minutes'`,
          })
          .where(cleanupForA());
        if (mode.startsWith("adopted"))
          await actor.db
            .update(hardDeletionRequests)
            .set({ claimUntil: new Date(3) })
            .where(eq(hardDeletionRequests.id, projectId));
        if (mode !== "expiry")
          expect(await services(actor.db).remove({ ...input, target: next })).toEqual({
            status: "deleting",
          });
        if (mode.startsWith("adopted")) {
          // Scheduled takeover can replace the project's active Result card fence.
          const { job } = services(actor.db);
          await actor.db
            .update(hardDeletionRequests)
            .set({ dueAt: new Date(1), retryNotBefore: null })
            .where(eq(hardDeletionRequests.id, accountId));
          const [attempt] = await job.claim(actor.db, { limit: 1 });
          if (!attempt) throw new Error("Missing account takeover");
          await job.run(attempt);
        }
        await actor.db
          .update(hardDeletionRequests)
          .set({ claimUntil: new Date(Date.now() - 1) })
          .where(eq(hardDeletionRequests.id, projectId));
        if (mode.endsWith("unknown")) throw new Error("transport interrupted");
        return null;
      });
      try {
        expect(await direct.remove({ ...input, target })).toEqual({ status: "deleting" });
        if (mode.startsWith("adopted"))
          expect((await readCleanupForA())?.deletionRequestId).toBe(projectId);
        expect((await readCleanupForA())?.outcome).toBe(
          mode.endsWith("unknown") ? null : "deleted",
        );
        await db.update(hardDeletionRequests).set({ retryNotBefore: null });
        await db
          .update(projectHookCleanups)
          .set({ claimUntil: new Date(Date.now() - 1) })
          .where(sql`claim_token is not null`);
        await db.update(projectHookCleanups).set({ providerDispatchLeaseUntil: new Date(2) });
        expect(await direct.remove({ ...input, target: next })).toEqual({
          status: "deleted",
        });
        expect(send).toHaveBeenCalledTimes(1);
      } finally {
        send.mockRestore();
      }
    },
  );

  it.each([
    "interrupted",
    "transient",
    "unsent",
    "positive-before-adoption",
    "positive-delayed-consent",
    "positive-after-adoption",
  ])("resumes adopted ordinary %s only on exact evidence", async (mode) => {
    const db = owner.db;
    await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, "b"));
    await db.transaction((tx) => service.beginRetirement(tx, a.target));
    const [claimed] = await db
      .update(projectHookCleanups)
      .set({ claimToken: randomUUID(), claimUntil: dbNowPlus(sql`interval '3 minutes'`) })
      .returning();
    if (!claimed) throw new Error("Missing claim");
    const now = await dueWorkTime(db);
    const positive = mode.startsWith("positive");
    deleteError = positive
      ? null
      : new GitProviderError("Transient", 503, "transient", {
          mutationUnsent: mode === "unsent",
          wireProvider: "gitlab",
          wireDetail: { httpStatus: 503, providerClass: "transient" },
        });
    const result = await service.worker.run(db, claimed, now);
    await db
      .update(projectHookCleanups)
      .set({ providerDispatchStartedAt: new Date(1), providerDispatchLeaseUntil: new Date(2) });
    if (!positive && mode !== "interrupted")
      await service.worker.complete(db, claimed, result, now);
    await db.update(projectHookCleanups).set({
      claimUntil: positive || mode === "interrupted" ? new Date(3) : null,
      retryNotBefore: null,
    });
    await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.org" });
    await db.insert(members).values({
      id: "m",
      userId: "owner",
      organizationId: accountId,
      role: "owner",
      createdAt: new Date(),
    });
    const direct = createRemoteDeletion(db, {
      pending: () => Promise.resolve(false),
      claim: () => Promise.resolve(),
      async reconcile() {
        if (mode === "positive-before-adoption")
          await service.worker.complete(db, claimed, result, now);
      },
      settle: () => Promise.resolve({ kind: "settled" as const }),
      settled: () => Promise.resolve(true),
    });
    using send = vi.spyOn(remoteHookDispatch, "send").mockResolvedValue(null);
    const input = {
      actorUserId: "owner",
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
      target: { kind: "project" as const, projectId, accountId },
    };
    if (mode === "positive-delayed-consent") {
      using refusal = vi
        .spyOn(canvas, "cleanupProjectCanvasMirrors")
        .mockRejectedValueOnce(new canvas.CanvasCleanupError("permanent", "Consent required"));
      expect(await direct.remove(input)).toMatchObject({
        status: "blocked",
        reason: "canvas_cleanup_permanent",
      });
      expect(refusal).toHaveBeenCalledOnce();
      await service.worker.complete(db, claimed, result, now);
      expect(await readCleanupForA()).toMatchObject({
        outcome: "deleted",
        deletionRequestId: null,
      });
      await db
        .update(projectHookCleanups)
        .set({ createdAt: new Date(1), completedAt: new Date(4) });
      const expiry = createRemoteHookCleanupExpiryJob();
      expect(await expiry.claim(db, { limit: 1 })).toMatchObject({ worked: false });
      expect(await db.transaction((tx) => expireRemoteHookCleanup(tx, claimed.id, now))).toBe(
        false,
      );
      expect(await direct.remove({ ...input, forceAbandonSlackCanvases: true })).toEqual({
        status: "deleted",
      });
      expect(await db.select().from(projects)).toEqual([]);
      expect(attempts).toHaveLength(1);
      expect(send).not.toHaveBeenCalled();
      return;
    }
    if (mode !== "unsent" && mode !== "positive-before-adoption")
      await db
        .update(projectHookCleanups)
        .set({ providerDispatchLeaseUntil: sql`clock_timestamp()+interval '3 minutes'` });
    expect(await direct.remove(input)).toEqual({
      status: mode === "unsent" || mode === "positive-before-adoption" ? "deleted" : "deleting",
    });
    if (mode === "unsent") {
      expect(send).toHaveBeenCalledTimes(1);
      return;
    }
    await db.update(projectHookCleanups).set({ providerDispatchLeaseUntil: new Date(2) });
    if (mode === "positive-after-adoption") {
      expect((await readCleanupForA())?.deletionRequestId).toBeNull();
      await service.worker.complete(db, claimed, result, now);
    }
    if (!positive) {
      await db.update(hardDeletionRequests).set({ dueAt: new Date(1), retryNotBefore: null });
      const [job] = await direct.job.claim(db, { limit: 1 });
      if (!job) throw new Error("Expected resumed deletion");
      await direct.job.run(job);
      expect(Boolean(await readDeletionRequest())).toBe(false);
    }
    if (mode === "positive-after-adoption") {
      await db.update(hardDeletionRequests).set({ retryNotBefore: null });
      expect(await direct.remove(input)).toMatchObject({ status: "deleted" });
    }
    expect(await readDeletionRequest()).toBeUndefined();
    expect(attempts).toHaveLength(1);
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps a denied bot hook installed while a sibling with the same hook ID remains runnable", async () => {
    await owner.db.transaction((tx) => service.beginRetirement(tx, a.target));
    await owner.db.transaction((tx) => service.beginRetirement(tx, b.target));
    deleteError = new GitProviderError("denied", 403, "forbidden");
    await tick("a");
    const [failed] = await owner.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.remoteId, "a"));
    expect(failed).toMatchObject({
      completedAt: null,
      retryLastError: "hook_admin_denied",
      credentialWitness,
    });
    const [pointer] = await owner.db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, "a"));
    expect(pointer?.webhookId).toBe("17");

    deleteError = null;
    await tick("b");
    expect(attempts.map(({ operation }) => operation.expectedRepositoryId)).toEqual(["71", "72"]);
    expect(failed?.retryGaveUpAt).toBeInstanceOf(Date);
    expect(await owner.db.transaction((tx) => service.beginRetirement(tx, a.target))).toEqual({
      kind: "settled",
    });
    expect(attempts.map(({ fence }) => fence.credentialWitness.integrationId)).toEqual([
      "bot-original",
      "bot-original",
    ]);
  });

  it("retries a classified 403 throttle without abandoning the exact bot hook", async () => {
    const input = await seedHardDeletion();
    failingRepository = a.target.forgeRepoId;
    deleteError = new GitProviderRateLimitedError("throttled", 403);

    expect(await service.teardownForDeletion(owner.db, input)).toEqual({
      settled: false,
      notBefore: expect.any(Date) as Date,
    });
    expect(await readCleanupForA()).toMatchObject({
      credentialWitness,
      deletionRequestId: input.requestId,
      forgeRepoId: a.target.forgeRepoId,
      outcome: null,
      retryAttempts: 1,
      retryLastError: "hook_rate_limited",
      retryFirstFailedAt: expect.any(Date) as Date,
      retryNotBefore: expect.any(Date) as Date,
    });
    expect((await readDeletionRequest())?.abandonedHooks).toEqual([]);
    const [remote] = await owner.db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, a.target.remoteId));
    expect(remote?.webhookId).toBe(a.hookId);

    deleteError = null;
    await owner.db
      .update(projectHookCleanups)
      .set({ retryNotBefore: dbNowMinus(sql`interval '1 second'`) })
      .where(cleanupForA());
    expect(await service.teardownForDeletion(owner.db, input)).toEqual({
      settled: true,
      notBefore: null,
    });
    expect((await readCleanupForA())?.outcome).toBe("deleted");
    expect((await readDeletionRequest())?.abandonedHooks).toEqual([]);
    expect(attempts.at(-1)).toMatchObject({
      fence: { credentialWitness },
      operation: {
        type: "deleteWebhook",
        expectedRepositoryId: a.target.forgeRepoId,
        webhookId: a.hookId,
        webhookUrl: a.callback.url,
      },
    });
  });

  it("waits uncharged for compatible runtime wake and audits exact abandonment when unplaceable", async () => {
    const input = await seedHardDeletion();
    failingRepository = a.target.forgeRepoId;
    deleteError = new RuntimeRequiredError();
    await owner.db.insert(runtimes).values({
      id: "asleep",
      name: "asleep",
      accountId,
      apiKeyHash: "fixture",
      type: "unc_cloud",
      status: "idle",
      capabilities: [REPOSITORY_BOUND_HOOKS_CAPABILITY],
    });

    expect(await service.teardownForDeletion(owner.db, input)).toEqual({
      settled: false,
      notBefore: expect.any(Date) as Date,
    });
    expect(await readCleanupForA()).toMatchObject({
      retryAttempts: 0,
      retryFirstFailedAt: null,
      outcome: null,
    });
    await owner.db.update(runtimes).set({ capabilities: [] }).where(eq(runtimes.id, "asleep"));
    await owner.db
      .update(projectHookCleanups)
      .set({ retryNotBefore: dbNowMinus(sql`interval '1 second'`) })
      .where(cleanupForA());
    expect(await service.teardownForDeletion(owner.db, input)).toEqual({
      settled: false,
      notBefore: expect.any(Date) as Date,
    });
    expect(await readCleanupForA()).toMatchObject({
      retryAttempts: 1,
      retryFirstFailedAt: expect.any(Date) as Date,
      retryLastError: "hook_runtime_unavailable",
      outcome: null,
    });
    expect((await readDeletionRequest())?.abandonedHooks).toEqual([]);
    await owner.db
      .update(projectHookCleanups)
      .set({
        retryFirstFailedAt: dbNowMinus(sql`interval '25 hours'`),
        retryNotBefore: dbNowMinus(sql`interval '1 second'`),
      })
      .where(cleanupForA());

    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(true);
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(true);
    expect(await readCleanupForA()).toMatchObject({
      credentialWitness,
      deletionRequestId: input.requestId,
      forgeRepoId: a.target.forgeRepoId,
      hookId: a.hookId,
      outcome: "gave_up",
      orphanReportedAt: expect.any(Date) as Date,
    });
    expect((await readDeletionRequest())?.abandonedHooks).toEqual([
      {
        projectId,
        remoteId: a.target.remoteId,
        repoUrl: a.target.repoUrl,
        hookId: a.hookId,
        reason: "hook_runtime_unavailable",
        at: expect.any(String) as string,
      },
    ]);
    expect(attempts.map(({ operation }) => operation.expectedRepositoryId)).toEqual([
      a.target.forgeRepoId,
      b.target.forgeRepoId,
      a.target.forgeRepoId,
    ]);
    expect(await owner.db.transaction((tx) => service.settledForDeletion(tx, [projectId]))).toBe(
      true,
    );
  });

  it("uses the same project/remote owner locks to arbitrate failed receipt enqueue and retirement", async () => {
    const entered = barrier();
    const release = barrier();
    const producer = actor.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .for("no key update");
      await tx
        .select({ id: projectGitRemotes.id })
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, "a"))
        .for("no key update");
      await tx.insert(webhookDeliveries).values({
        id: "failed",
        scope: "remote",
        remoteId: "a",
        projectId,
        event: "push",
        deliveryId: "same",
        status: "failed",
        bodySha256: "1".repeat(64),
      });
      entered.release();
      await release.wait;
    });
    await entered.wait;
    const retire = owner.db.transaction((tx) => service.beginRetirement(tx, a.target));
    const drain = Promise.allSettled([producer, retire]);
    try {
      expect(await env.waitUntilBlocked(owner, { operation: retire })).toContain(actor.pid);
    } finally {
      release.release();
      await drain;
    }
    expect(await retire).toEqual({ kind: "pending", notBefore: null });
    const [unchanged] = await owner.db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, "a"));
    expect(unchanged?.state).toBe("attached");
    await owner.db.transaction((tx) => service.beginRetirement(tx, b.target));
    const [independent] = await owner.db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, "b"));
    expect(independent?.state).toBe("retiring");

    const replayEntered = barrier();
    const replayRelease = barrier();
    const replay = actor.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await tx
        .select({ id: projects.id })
        .from(projects)
        .where(eq(projects.id, projectId))
        .for("no key update");
      const [remote] = await tx
        .select({ state: projectGitRemotes.state })
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, "a"))
        .for("no key update");
      expect(remote?.state).toBe("attached");
      await tx
        .update(webhookDeliveries)
        .set({
          status: "done",
          lastError: null,
          completedAt: dbNow(),
        })
        .where(eq(webhookDeliveries.id, "failed"));
      replayEntered.release();
      await replayRelease.wait;
    });
    await replayEntered.wait;
    const afterReplay = owner.db.transaction((tx) => service.beginRetirement(tx, a.target));
    const replayDrain = Promise.allSettled([replay, afterReplay]);
    try {
      expect(await env.waitUntilBlocked(owner, { operation: afterReplay })).toContain(actor.pid);
    } finally {
      replayRelease.release();
      await replayDrain;
    }
    await replay;
    expect(await afterReplay).toEqual({ kind: "pending", notBefore: null });
    const [retiring] = await owner.db
      .select()
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, "a"));
    expect(retiring?.state).toBe("retiring");
  });

  it("refuses a retargeted physical hook and holds restoration until dispatch drains", async () => {
    await owner.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await service.recordTarget(tx, a);
    });
    await owner.db
      .update(projectHookCleanups)
      .set({
        providerDispatchStartedAt: dbNow(),
        providerDispatchLeaseUntil: dbNowPlus(sql`interval '10 seconds'`),
      })
      .where(eq(projectHookCleanups.remoteId, "a"));
    expect(await owner.db.transaction((tx) => cancelRestoredRemoteHookCleanup(tx, a))).toBe(false);
    await owner.db
      .update(projectHookCleanups)
      .set({ providerDispatchLeaseUntil: dbNowMinus(sql`interval '1 second'`) })
      .where(eq(projectHookCleanups.remoteId, "a"));
    deleteError = new GitProviderError(HOOK_CALLBACK_MISMATCH, null, "invalid", {
      mutationUnsent: true,
    });
    await tick("a");
    const [row] = await owner.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.remoteId, "a"));
    expect(row?.dueAt).toBeNull();
  });

  it("resumes retirement by polling after an interrupted registration lease expires", async () => {
    const attemptId = randomUUID();
    const ref = a.target;
    const [lease] = await owner.db
      .insert(projectWebhookRegistrations)
      .values({
        id: attemptId,
        projectId,
        remoteId: ref.remoteId,
        forgeRepoId: ref.forgeRepoId,
        repoUrl: ref.repoUrl,
        provider: ref.provider,
        callbackUrl: a.callback.url,
        credentialWitness,
        state: "creating",
        providerDispatchStartedAt: dbNow(),
        providerDispatchLeaseUntil: dbNowPlus(sql`interval '1 minute'`),
      })
      .returning({ until: projectWebhookRegistrations.providerDispatchLeaseUntil });
    const cleanupRows = () =>
      owner.db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.remoteId, ref.remoteId));

    await owner.db.transaction((tx) => service.retirementStatus(tx, ref));
    expect(await cleanupRows()).toEqual([]);
    await owner.db.transaction((tx) => service.beginRetirement(tx, ref));
    expect(await owner.db.transaction((tx) => service.retirementStatus(tx, ref))).toEqual({
      kind: "pending",
      notBefore: lease?.until,
    });
    expect(await cleanupRows()).toEqual([]);

    // The dispatcher disappears without settling the registration; only its lease expires.
    await owner.db
      .update(projectWebhookRegistrations)
      .set({ providerDispatchLeaseUntil: dbNowMinus(sql`interval '1 second'`) })
      .where(eq(projectWebhookRegistrations.id, attemptId));
    expect(await owner.db.transaction((tx) => service.retirementStatus(tx, ref))).toEqual({
      kind: "pending",
      notBefore: null,
    });
    await tick(ref.remoteId, a.hookId);
    await owner.db.transaction((tx) => service.retirementStatus(tx, ref));
    expect((await cleanupRows()).filter((row) => !row.completedAt)).toMatchObject([
      { registrationId: attemptId, hookId: `registration:${attemptId}` },
    ]);

    recovered = "39";
    await tick(ref.remoteId);
    expect(attempts.at(-1)?.operation).toMatchObject({
      type: "findWebhookRegistration",
      registrationId: attemptId,
    });
    expect(await owner.db.transaction((tx) => service.retirementStatus(tx, ref))).toEqual({
      kind: "pending",
      notBefore: null,
    });
    await tick(ref.remoteId, "39");
    expect(attempts.at(-1)?.operation).toMatchObject({
      type: "deleteWebhook",
      webhookId: "39",
      expectedRepositoryId: "71",
    });
    await owner.db.transaction(async (tx) => {
      expect(await service.retirementStatus(tx, ref)).toEqual({ kind: "settled" });
      await retireProjectRemote(tx, { ...ref, id: ref.remoteId }, "retired");
    });
    const [remote] = await owner.db
      .select({ state: projectGitRemotes.state })
      .from(projectGitRemotes)
      .where(eq(projectGitRemotes.id, ref.remoteId));
    expect(remote?.state).toBe("retired");
  });

  it("keeps retirement blocked when an unconfirmed GitLab create has no marker match", async () => {
    const attemptId = await seedUnknownGitlabAttempt(a);
    const marker = `registration:${attemptId}`;
    await owner.db.transaction((tx) => service.beginRetirement(tx, a.target));
    await tick(a.target.remoteId, a.hookId);
    await tick(a.target.remoteId, marker);

    const [row] = await owner.db
      .select()
      .from(projectHookCleanups)
      .where(
        and(
          eq(projectHookCleanups.remoteId, a.target.remoteId),
          eq(projectHookCleanups.hookId, marker),
        ),
      );
    expect(row).toMatchObject({
      completedAt: null,
      outcome: null,
      dueAt: null,
      registrationId: attemptId,
      retryLastError: "hook_registration_unconfirmed",
    });
    expect(await owner.db.transaction((tx) => service.retirementStatus(tx, a.target))).toEqual({
      kind: "settled",
    });
    expect(attempts.map(({ operation }) => operation.type)).toEqual([
      "deleteWebhook",
      "findWebhookRegistration",
    ]);
  });

  it.each(["marker", "runtime", "unknown", "denied", "certified"])(
    "parks %s custody without starving compensation and recovers by generation",
    async (mode) => {
      const db = owner.db;
      await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, "b"));
      await db.insert(users).values({ id: "owner", name: "Owner", email: "owner@example.org" });
      await db.insert(members).values({
        id: "m",
        userId: "owner",
        organizationId: accountId,
        role: "owner",
        createdAt: new Date(),
      });
      const input = { ...(await seedHardDeletion()), deletionClaim: randomUUID() };
      await db.update(hardDeletionRequests).set({
        claimToken: input.deletionClaim,
        claimUntil: sql`clock_timestamp()+interval '3 minutes'`,
      });
      if (mode === "marker") await seedUnknownGitlabAttempt(a);
      if (mode === "certified")
        deleteError = new GitProviderError("secret unavailable", null, "credential_key_retired", {
          mutationUnsent: true,
        });
      if (mode === "runtime") deleteError = new RuntimeRequiredError();
      if (mode === "denied")
        deleteError = new GitProviderError("denied", 403, "forbidden", {
          wireProvider: "gitlab",
          wireDetail: { httpStatus: 403, providerClass: "forbidden" },
        });
      const pass = () => service.teardownForDeletion(db, input);
      if (mode === "unknown") {
        await db.transaction((tx) => service.recordTarget(tx, a));
        await db.update(projectHookCleanups).set({
          providerDispatchStartedAt: new Date(1),
          providerDispatchLeaseUntil: new Date(2),
          claimToken: randomUUID(),
          claimUntil: new Date(3),
        });
      }
      await pass();
      if (mode === "certified")
        expect((await readCleanupForA())?.providerDispatchStartedAt).toEqual(new Date(1));
      if (mode === "runtime" || mode === "certified") {
        await db.update(projectHookCleanups).set({
          retryFirstFailedAt: dbNowMinus(sql`interval '25 hours'`),
          retryNotBefore: new Date(1),
        });
      }
      await pass();
      if (mode === "unknown") expect(attempts).toHaveLength(0);
      expect((await pass()).settled).toBe(true);
    },
  );

  it("audits an unconfirmed GitLab create on hard deletion rather than cancelling its marker", async () => {
    const attemptId = await seedUnknownGitlabAttempt(a);
    const marker = `registration:${attemptId}`;
    await owner.db
      .insert(hardDeletionRequests)
      .values({ id: projectId, kind: "project", projectId, accountId });
    await owner.db
      .update(projects)
      .set({ canvasDeletionStartedAt: dbNow() })
      .where(eq(projects.id, projectId));
    const input = { accountId, projectId, requestId: projectId };
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(false);
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(true);
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(true);
    const [row] = await owner.db
      .select()
      .from(projectHookCleanups)
      .where(
        and(
          eq(projectHookCleanups.remoteId, a.target.remoteId),
          eq(projectHookCleanups.hookId, marker),
        ),
      );
    expect(row).toMatchObject({
      outcome: "gave_up",
      deletionRequestId: projectId,
      registrationId: attemptId,
      retryLastError: "hook_registration_unconfirmed",
    });
    expect(row?.orphanReportedAt).toBeInstanceOf(Date);
    const [request] = await owner.db
      .select()
      .from(hardDeletionRequests)
      .where(eq(hardDeletionRequests.id, projectId));
    expect(request?.abandonedHooks).toMatchObject([
      {
        projectId,
        remoteId: a.target.remoteId,
        hookId: marker,
        repoUrl: a.target.repoUrl,
        reason: "Hook registration is unconfirmed: no exact marker found",
      },
    ]);
    expect(
      attempts.filter(({ operation }) => operation.type === "findWebhookRegistration"),
    ).toHaveLength(1);
    expect(await owner.db.transaction((tx) => service.settledForDeletion(tx, [projectId]))).toBe(
      true,
    );
  });

  it("transfers a reconcile restore attempt without granting restore authority to cleanup", async () => {
    const ref = { accountId, projectId, remoteId: "github" };
    const repoUrl = "https://github.com/group/repo";
    const callbackUrl = `https://unc.test/api/webhooks/${projectId}/${ref.remoteId}`;
    const pat = { ...credentialWitness, kind: "git_pat" as const, integrationId: "original-pat" };
    const attemptWitness = {
      ...pat,
      restore: { claimToken: randomUUID(), demandGeneration: 13, marker: "prior-app" },
    };
    await owner.db.insert(projectGitRemotes).values({
      id: ref.remoteId,
      accountId,
      projectId,
      name: ref.remoteId,
      repoUrl,
      repoUrlKey: "github.com/group/repo",
      defaultBranch: "main",
      gitProvider: "github",
      origin: "https://github.com",
      forgeRepoId: "73",
      state: "attached",
    });
    await owner.db.insert(projectWebhookRegistrations).values({
      id: randomUUID(),
      projectId,
      remoteId: ref.remoteId,
      forgeRepoId: "73",
      repoUrl,
      provider: "github",
      callbackUrl,
      credentialWitness: attemptWitness,
      state: "ready",
      webhookId: "47",
    });
    expect(await owner.db.transaction((tx) => service.beginRetirement(tx, ref))).toMatchObject({
      kind: "pending",
    });
    const [row] = await owner.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.remoteId, ref.remoteId));
    expect(row?.credentialWitness).toEqual(pat);
    await tick(ref.remoteId);
    expect(attempts.at(-1)?.fence.credentialWitness).toEqual(pat);
    expect(attempts.at(-1)?.operation).toMatchObject({
      type: "deleteWebhook",
      webhookId: "47",
      expectedRepositoryId: "73",
      webhookUrl: callbackUrl,
    });
  });

  it("hard deletion requires the exact live request and journals GitLab recovery before bound delete", async () => {
    const attemptId = randomUUID();
    await owner.db.insert(projectWebhookRegistrations).values({
      id: attemptId,
      projectId,
      remoteId: "a",
      forgeRepoId: "71",
      repoUrl: a.target.repoUrl,
      provider: "gitlab",
      callbackUrl: a.callback.url,
      credentialWitness,
      state: "unknown",
      providerDispatchLeaseUntil: dbNowPlus(sql`interval '1 minute'`),
    });
    await owner.db
      .insert(hardDeletionRequests)
      .values({ id: projectId, kind: "project", projectId, accountId });
    await expect(
      service.teardownForDeletion(owner.db, { accountId, projectId, requestId: projectId }),
    ).rejects.toThrow("exact live request");
    await owner.db
      .update(projects)
      .set({ canvasDeletionStartedAt: dbNow() })
      .where(eq(projects.id, projectId));
    await owner.db.insert(webhookDeliveries).values({
      id: "pending",
      scope: "remote",
      projectId,
      remoteId: "a",
      event: "push",
      deliveryId: "owned",
      status: "failed",
      bodySha256: "0".repeat(64),
    });
    const input = { accountId, projectId, requestId: projectId };
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(false);
    expect(await owner.db.transaction((tx) => remoteHooksSettledForDeletion(tx, [projectId]))).toBe(
      false,
    );
    const [delivery] = await owner.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.id, "pending"));
    expect(delivery?.lastError).toBe("deletion_cancelled");
    await owner.db
      .update(projectWebhookRegistrations)
      .set({ providerDispatchLeaseUntil: dbNowMinus(sql`interval '1 second'`) })
      .where(eq(projectWebhookRegistrations.id, attemptId));
    recovered = "39";
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(false);
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(false);
    expect(attempts.map(({ operation }) => operation.type).sort()).toEqual([
      "deleteWebhook",
      "deleteWebhook",
      "findWebhookRegistration",
    ]);
    expect(
      attempts.find((a) => a.operation.type === "findWebhookRegistration")?.operation,
    ).toMatchObject({
      type: "findWebhookRegistration",
      registrationId: attemptId,
      expectedRepositoryId: "71",
    });
    const [known] = await owner.db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.hookId, "39"));
    expect(known).toMatchObject({
      registrationId: null,
      deletionRequestId: projectId,
      callbackUrl: a.callback.url,
    });
    expect((await service.teardownForDeletion(owner.db, input)).settled).toBe(true);
    expect(attempts.at(-1)?.operation).toMatchObject({
      type: "deleteWebhook",
      webhookId: "39",
      expectedRepositoryId: "71",
    });
    expect(await owner.db.transaction((tx) => service.settledForDeletion(tx, [projectId]))).toBe(
      true,
    );
  });
});
