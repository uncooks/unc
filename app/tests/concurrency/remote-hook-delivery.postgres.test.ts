import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  accountIntegrations,
  accounts,
  projects,
  projectGitRemotes,
  webhookDeliveries,
  webhookInstallationTargets,
} from "@/server/db/schema";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  expireRemoteHookDeliveries,
  recoverRemoteHookDeliveries,
  remoteHookDelivery,
} from "@/server/git/remote-hook-delivery";
import { legacyOriginId } from "@/server/git/legacy-authority";
import type {
  RemoteHookConsumer,
  RemoteHookInstallationEnvelope,
  RemoteHookRetryEnvelope,
  RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { WebhookDeliveryConflictError } from "@/server/git/webhook-deliveries";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { must } from "../helpers/assert";

const accountId = "hook-account";
const now = () => new Date();
const generation = "00000000-0000-4000-8000-000000000033";
const hash = "a".repeat(64);

describePostgres("remote webhook transport", () => {
  let env: PostgresTestEnv;
  let first: PostgresSession;
  let second: PostgresSession;

  beforeEach(async () => {
    env = await createPostgresTestEnv({ label: "remote_hook_delivery", schema: { kind: "app" } });
    first = await env.session("first");
    second = await env.session("second");
    await first.db.insert(accounts).values({ id: accountId, slug: accountId, createdAt: now() });
  });

  afterEach(() => env.destroy());

  async function remote(
    projectId: string,
    remoteId: string,
    repo: string,
    provider: "github" | "gitlab" = "github",
    repoId = "100",
  ) {
    await first.db
      .insert(projects)
      .values({ id: projectId, accountId, slug: projectId })
      .onConflictDoNothing();
    const origin = provider === "github" ? "https://github.com" : "https://gitlab.com";
    const repoUrl = `${origin}/org/${repo}`;
    const target: RemoteHookTarget = {
      projectId,
      remoteId,
      accountId,
      repoUrl,
      origin,
      provider,
      forgeRepoId: repoId,
    };
    const isLegacy = legacyOriginId(target) === remoteId;
    const url = `https://unc.example/api/webhooks/${projectId}${isLegacy ? "" : `/${remoteId}`}`;
    await first.db.insert(projectGitRemotes).values({
      id: remoteId,
      projectId,
      accountId,
      repoUrl,
      origin,
      gitProvider: provider,
      forgeRepoId: repoId,
      defaultBranch: "main",
      name: `repo-${repo}`,
      repoUrlKey: new URL(repoUrl).host + new URL(repoUrl).pathname,
      state: "attached",
      webhookSecret: "opaque",
      webhookId: "1",
      webhookCallbackUrl: url,
      webhookRegistrarKind: "git_pat",
      webhookIntegrationId: "exact-registrar",
      webhookInstalledGeneration: generation,
      webhookCredentialWitness: {
        kind: "git_pat",
        integrationId: "exact-registrar",
        accessRevision: 0,
        lifecycleRevision: 0,
        slot: { secretId: "slot", updatedAt: now().toISOString(), kid: "key" },
      },
    });
    return { target, url, isLegacy };
  }

  function direct(
    row: Awaited<ReturnType<typeof remote>>,
    deliveryId = "same-id",
  ): RemoteHookRetryEnvelope {
    const { target, url, isLegacy } = row;
    return {
      version: 1,
      deliveryId,
      target,
      bodySha256: hash,
      event: "push",
      action: null,
      receivedAt: now().toISOString(),
      payload:
        target.provider === "github"
          ? { repository: { id: Number(target.forgeRepoId) } }
          : { project_id: Number(target.forgeRepoId) },
      source: {
        kind: "direct",
        hookId: "1",
        callback: { route: isLegacy ? "legacy" : "remote", url },
        installedGeneration: generation,
      },
    };
  }

  async function app(id = "installation", externalId = "42") {
    await first.db.insert(accountIntegrations).values({
      id,
      accountId,
      provider: "github_app",
      externalId,
      accessMode: "all_projects",
      displayName: "GitHub App",
      config: {
        targetLogin: "org",
        targetType: "Organization",
        repositorySelection: "selected",
        suspendedAt: null,
        boundByUserId: null,
        coverageSyncedAt: now().toISOString(),
        capabilities: {
          checkedAt: now().toISOString(),
          events: ["push"],
          appPermissions: null,
          permissions: { contents: "write", workflows: "write", metadata: "read" },
        },
      },
      coverage: [{ fullName: "org/shared", key: "org/shared", repoId: "100" }],
    });
  }

  function installation(
    deliveryId: string,
  ): RemoteHookInstallationEnvelope & { deliveryId: string } {
    return {
      version: 1,
      deliveryId,
      installationId: "42",
      event: "push",
      action: null,
      bodySha256: hash,
      payload: { installation: { id: 42 }, repository: { id: 100 } },
      receivedAt: now().toISOString(),
    };
  }

  function candidate(
    { installationId, ...envelope }: ReturnType<typeof installation>,
    target: RemoteHookTarget,
  ): RemoteHookRetryEnvelope {
    return {
      ...envelope,
      target,
      source: {
        kind: "installation",
        integrationId: "installation",
        installationId,
        lifecycleRevision: 0,
        accessRevision: 0,
      },
    };
  }

  const admit = (() => Promise.resolve("admitted")) satisfies RemoteHookConsumer;

  it("isolates matching direct IDs on GitHub and GitLab and rolls back a failed consumer", async () => {
    const original = legacyOriginId({ accountId, projectId: "p" });
    const github = await remote("p", original, "a");
    const gitlab = await remote("p", "r2", "b", "gitlab", "101");
    await first.db
      .update(projectGitRemotes)
      .set({ isDefault: true })
      .where(eq(projectGitRemotes.id, gitlab.target.remoteId));
    await first.db.insert(webhookDeliveries).values({
      id: "history",
      scope: "project",
      projectId: "p",
      deliveryId: "same-id",
      event: "push",
      bodySha256: hash,
      status: "done",
      completedAt: now(),
    });

    const fail: RemoteHookConsumer = async (tx) => {
      await tx.update(projects).set({ description: "not committed" }).where(eq(projects.id, "p"));
      throw new Error("consumer failed");
    };
    await expect(remoteHookDelivery.ingest(first.db, direct(github), fail)).rejects.toThrow(
      "consumer failed",
    );
    expect(
      await first.query<{ description: string | null }>(
        "SELECT description FROM projects WHERE id='p'",
      ),
    ).toEqual([{ description: null }]);
    expect(
      await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, github.target)),
    ).toBe(true);
    expect(
      await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, gitlab.target)),
    ).toBe(false);
    expect(await remoteHookDelivery.ingest(first.db, direct(gitlab), admit)).toBe("admitted");
    expect(await remoteHookDelivery.ingest(first.db, direct(github), admit)).toBe("admitted");
    expect(await remoteHookDelivery.ingest(first.db, direct(github), admit)).toBe("duplicate");
    await expect(
      remoteHookDelivery.ingest(first.db, { ...direct(github), bodySha256: "b".repeat(64) }, admit),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
  });

  it("replays direct evidence with the same automation winner, and never expands a null witness", async () => {
    const a = await remote("a", "ra", "shared");
    const fail: RemoteHookConsumer = () => Promise.reject(new Error("pause admission"));
    const noWinner = {
      ...direct(a, "no-winner"),
      automationWitness: {
        kind: "github_app",
        integrationId: "installation",
        installationId: "42",
        lifecycleRevision: 0,
        accessRevision: 0,
      },
    } satisfies RemoteHookRetryEnvelope;
    await expect(remoteHookDelivery.ingest(first.db, noWinner, fail)).rejects.toThrow(
      "pause admission",
    );
    await app();
    expect(
      await remoteHookDelivery.ingest(first.db, noWinner, (_, delivery) => {
        expect(delivery.input.automationWitness).toBeNull();
        expect(delivery.automation).toBeNull();
        return Promise.resolve("admitted");
      }),
    ).toBe("admitted");

    const same = direct(a, "same-winner");
    await expect(remoteHookDelivery.ingest(first.db, same, fail)).rejects.toThrow(
      "pause admission",
    );
    await first.db
      .update(accountIntegrations)
      .set({ lifecycleRevision: 4, accessRevision: 6 })
      .where(eq(accountIntegrations.id, "installation"));
    const [sameReceipt] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, same.deliveryId));
    const replayAt = must(sameReceipt?.nextAttemptAt, "same-winner replay");
    expect(
      await recoverRemoteHookDeliveries(
        first.db,
        (_, delivery) => {
          expect(delivery.input.automationWitness).toMatchObject({
            integrationId: "installation",
            lifecycleRevision: 0,
            accessRevision: 0,
          });
          expect(delivery.automation).toMatchObject({
            integrationId: "installation",
            lifecycleRevision: 4,
            accessRevision: 6,
          });
          return Promise.resolve("admitted");
        },
        { now: replayAt },
      ),
    ).toEqual({ retried: 1, failed: 0 });

    const lost = direct(a, "lost-winner");
    await expect(remoteHookDelivery.ingest(first.db, lost, fail)).rejects.toThrow(
      "pause admission",
    );
    await first.db.delete(accountIntegrations).where(eq(accountIntegrations.id, "installation"));
    await app("replacement", "43");
    const consumer = vi.fn(admit);
    expect(await remoteHookDelivery.ingest(first.db, lost, consumer)).toBe("rejected");
    expect(consumer).not.toHaveBeenCalled();
    const [rejected] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, lost.deliveryId));
    expect(rejected).toMatchObject({ status: "done", remoteOutcome: "rejected" });
    expect(rejected?.remoteRetry?.automationWitness?.integrationId).toBe("installation");
  });

  it("does not rediscover a completed historical installation delivery", async () => {
    const envelope = installation("legacy-installation-receipt");
    await first.db.insert(webhookDeliveries).values({
      id: "legacy-installation-receipt",
      scope: "installation",
      installationId: envelope.installationId,
      deliveryId: envelope.deliveryId,
      event: envelope.event,
      bodySha256: envelope.bodySha256,
      status: "done",
      completedAt: now(),
    });
    const discovery = vi.fn(() =>
      Promise.reject(new Error("completed receipt must not rediscover")),
    );
    const consumer = vi.fn(admit);
    expect(await remoteHookDelivery.fanout(first.db, envelope, discovery, consumer)).toBe(
      "duplicate",
    );
    await expect(
      remoteHookDelivery.fanout(first.db, { ...envelope, event: "different" }, discovery, consumer),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    expect(discovery).not.toHaveBeenCalled();
    expect(consumer).not.toHaveBeenCalled();
    const [receipt] = await first.db.select().from(webhookDeliveries);
    expect(receipt?.installationFanout).toBeNull();
    expect(await first.db.select().from(webhookInstallationTargets)).toEqual([]);
  });

  it("keeps the first recipients during backoff and refreshes the same winning source on resend", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const b = await remote("b", "rb", "shared");
    const envelope = installation("installation-delivery");
    const calls: string[] = [];
    await expect(
      remoteHookDelivery.fanout(
        first.db,
        envelope,
        [candidate(envelope, a.target), candidate(envelope, b.target)],
        (_, { input }) => {
          calls.push(input.target.remoteId);
          if (input.target.remoteId === "rb") return Promise.reject(new Error("target failed"));
          return Promise.resolve("admitted");
        },
      ),
    ).rejects.toThrow("target failed");
    expect(calls).toEqual(["ra", "rb"]);
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, a.target))).toBe(
      false,
    );
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, b.target))).toBe(
      true,
    );
    const [row] = await first.db.select().from(webhookDeliveries);
    const started = must(row?.retryFirstFailedAt, "bound failure");
    expect(
      await expireRemoteHookDeliveries(first.db, {
        now: new Date(started.getTime() + RETRY_GIVE_UP_MS - 1000),
      }),
    ).toBe(0);
    expect(await first.db.select().from(webhookInstallationTargets)).toHaveLength(2);

    await remote("new", "r-new", "shared");
    await first.db
      .update(accountIntegrations)
      .set({ lifecycleRevision: 4, accessRevision: 6 })
      .where(eq(accountIntegrations.id, "installation"));
    const discover = vi.fn(() => Promise.reject(new Error("redelivery must not rediscover")));
    const resumed: string[] = [];
    expect(
      await remoteHookDelivery.fanout(first.db, envelope, discover, (_, { input, automation }) => {
        resumed.push(input.target.remoteId);
        expect(automation).toMatchObject({
          kind: "github_app",
          integrationId: "installation",
          lifecycleRevision: 4,
          accessRevision: 6,
        });
        expect(input.source).toMatchObject({
          kind: "installation",
          lifecycleRevision: 4,
          accessRevision: 6,
        });
        return Promise.resolve("admitted");
      }),
    ).toBe("admitted");
    expect(discover).not.toHaveBeenCalled();
    expect(resumed).toEqual(["rb"]);
    const witness = must(
      (
        await first.db
          .select()
          .from(webhookInstallationTargets)
          .where(eq(webhookInstallationTargets.remoteId, "rb"))
      )[0],
      "saved target",
    );
    expect(witness.source.lifecycleRevision).toBe(0);
    expect(witness.sourceWitness?.lifecycleRevision).toBe(4);
  });

  it("compares immutable first inputs before a stale parent claim can be taken over", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const envelope = installation("first-input");
    const entered = barrier();
    const release = barrier();
    const delivery = remoteHookDelivery.fanout(
      first.db,
      envelope,
      [candidate(envelope, a.target)],
      async () => {
        entered.release();
        await release.wait;
        return "admitted";
      },
    );
    await entered.wait;
    try {
      const discover = vi.fn(() => Promise.resolve([]));
      await expect(
        remoteHookDelivery.fanout(second.db, { ...envelope, event: "different" }, discover, admit),
      ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
      expect(discover).not.toHaveBeenCalled();
    } finally {
      release.release();
      await delivery;
    }
  });

  it("rejects mismatched takeover before the first target and cancels only one initial recipient", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const b = await remote("b", "rb", "shared");
    const { deliveryId, ...envelope } = installation("expired-lease");
    await first.db.insert(webhookDeliveries).values({
      id: "bound-parent",
      scope: "installation",
      installationId: envelope.installationId,
      event: envelope.event,
      deliveryId,
      bodySha256: envelope.bodySha256,
      installationFanout: envelope,
      status: "claimed",
      claimToken: "abandoned",
      leaseUntil: new Date(0),
    });
    for (const { target } of [a, b]) {
      await first.db.insert(webhookInstallationTargets).values({
        receiptId: "bound-parent",
        installationId: envelope.installationId,
        accountId,
        projectId: target.projectId,
        remoteId: target.remoteId,
        target,
        source: {
          kind: "installation",
          installationId: envelope.installationId,
          integrationId: "installation",
          lifecycleRevision: 0,
          accessRevision: 0,
        },
      });
    }
    const seen: string[] = [];
    const consumer: RemoteHookConsumer = (_, { input }) => {
      seen.push(input.target.remoteId);
      return Promise.resolve("admitted");
    };
    const discover = vi.fn(() => Promise.reject(new Error("first binding already stored")));
    await expect(
      remoteHookDelivery.fanout(
        second.db,
        { ...envelope, deliveryId, bodySha256: "b".repeat(64) },
        discover,
        consumer,
      ),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    expect(seen).toEqual([]);

    await first.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await tx
        .update(projects)
        .set({ canvasDeletionStartedAt: now() })
        .where(eq(projects.id, a.target.projectId));
      await remoteHookDelivery.cancelForDeletion(tx, a.target);
      expect(await remoteHookDelivery.hasPending(tx, a.target)).toBe(false);
      expect(await remoteHookDelivery.hasPending(tx, b.target)).toBe(true);
    });
    await first.db.delete(projects).where(eq(projects.id, a.target.projectId));
    expect(
      await remoteHookDelivery.fanout(second.db, { ...envelope, deliveryId }, discover, consumer),
    ).toBe("admitted");
    expect(discover).not.toHaveBeenCalled();
    expect(seen).toEqual(["rb"]);
    expect(
      await first.query<{ remote_id: string; outcome: string; project_id: string | null }>(
        "SELECT remote_id, outcome, project_id FROM webhook_installation_targets ORDER BY remote_id",
      ),
    ).toEqual([
      { remote_id: "ra", outcome: "deletion_cancelled", project_id: null },
      { remote_id: "rb", outcome: "admitted", project_id: "b" },
    ]);
  });

  it("rejects a revoked original installation without substitution, and exhausts only due work", async () => {
    await app();
    const a = await remote("a", "ra", "shared");
    const fail: RemoteHookConsumer = () => Promise.reject(new Error("retry me"));
    const revoked = installation("revoke");
    await expect(
      remoteHookDelivery.fanout(first.db, revoked, [candidate(revoked, a.target)], fail),
    ).rejects.toThrow("retry me");
    await first.db
      .update(accountIntegrations)
      .set({ coverage: [], lifecycleRevision: 1 })
      .where(eq(accountIntegrations.id, "installation"));
    const never = vi.fn(admit);
    expect(await remoteHookDelivery.fanout(first.db, revoked, [], never)).toBe("rejected");
    expect(await remoteHookDelivery.fanout(first.db, revoked, [], never)).toBe("rejected");
    expect(never).not.toHaveBeenCalled();
    expect((await first.db.select().from(webhookInstallationTargets))[0]?.outcome).toBe("rejected");

    const b = await remote("b", "rb", "other", "gitlab", "105");
    await first.db
      .update(accountIntegrations)
      .set({
        coverage: [{ fullName: "org/shared", key: "org/shared", repoId: "100" }],
        lifecycleRevision: 2,
      })
      .where(eq(accountIntegrations.id, "installation"));
    const stranded = installation("stranded");
    await expect(
      remoteHookDelivery.fanout(first.db, stranded, [candidate(stranded, a.target)], fail),
    ).rejects.toThrow("retry me");
    await expect(remoteHookDelivery.ingest(first.db, direct(b), fail)).rejects.toThrow("retry me");
    const [row] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, "stranded"));
    const started = must(row?.retryFirstFailedAt, "failed installation");
    const deadline = new Date(started.getTime() + RETRY_GIVE_UP_MS);
    await first.db
      .update(webhookDeliveries)
      .set({ nextAttemptAt: new Date(deadline.getTime() + 1000) })
      .where(eq(webhookDeliveries.deliveryId, "same-id"));

    expect(await recoverRemoteHookDeliveries(first.db, never, { now: deadline })).toEqual({
      retried: 1,
      failed: 0,
    });
    expect(never).not.toHaveBeenCalled();
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, a.target))).toBe(
      false,
    );
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, b.target))).toBe(
      true,
    );
    expect(await expireRemoteHookDeliveries(first.db, { now: deadline })).toBe(1); // only the earlier terminal delivery
    const [terminal] = await first.db
      .select()
      .from(webhookDeliveries)
      .where(eq(webhookDeliveries.deliveryId, "stranded"));
    expect(terminal?.remoteOutcome).toBe("exhausted");
    expect(await remoteHookDelivery.fanout(first.db, stranded, [], never)).toBe("rejected");
  });

  it("holds the remote retirement fence through replay, then rejects late enqueue", async () => {
    const a = await remote("a", "ra", "one");
    const payload = direct(a);
    await expect(
      remoteHookDelivery.ingest(first.db, payload, () => Promise.reject(new Error("first failed"))),
    ).rejects.toThrow("first failed");
    const [row] = await first.db.select().from(webhookDeliveries);
    const replayAt = must(row?.nextAttemptAt, "scheduled replay");
    const entered = barrier();
    const release = barrier();
    const replay = recoverRemoteHookDeliveries(
      first.db,
      async () => {
        entered.release();
        await release.wait;
        return "admitted";
      },
      { now: replayAt },
    );
    await entered.wait;
    const retiring = second.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      expect(await remoteHookDelivery.hasPending(tx, a.target)).toBe(false);
      await tx
        .update(projectGitRemotes)
        .set({ state: "retiring" })
        .where(eq(projectGitRemotes.id, a.target.remoteId));
    });
    try {
      await env.waitUntilBlockedBy([second], first);
    } finally {
      release.release();
    }
    expect(await replay).toEqual({ retried: 1, failed: 0 });
    await retiring;
    const never = vi.fn(admit);
    expect(await remoteHookDelivery.ingest(first.db, direct(a, "late-delivery"), never)).toBe(
      "rejected",
    );
    expect(never).not.toHaveBeenCalled();
    expect(await first.db.select().from(webhookDeliveries)).toHaveLength(1);
  });

  it("serializes receipt admission with retirement and cancels only the deleted remote's work", async () => {
    const a = await remote("a", "ra", "one");
    const b = await remote("b", "rb", "two", "gitlab", "101");
    const entered = barrier();
    const release = barrier();
    const delivery = remoteHookDelivery.ingest(first.db, direct(a), async () => {
      entered.release();
      await release.wait;
      throw new Error("failed under owner lock");
    });
    const failed = expect(delivery).rejects.toThrow("failed under owner lock");
    await entered.wait;
    const retiring = second.db.transaction((tx) => remoteHookDelivery.hasPending(tx, a.target));
    try {
      await env.waitUntilBlockedBy([second], first);
    } finally {
      release.release();
    }
    await failed;
    expect(await retiring).toBe(true);
    await expect(
      remoteHookDelivery.ingest(first.db, direct(b), () =>
        Promise.reject(new Error("second failed")),
      ),
    ).rejects.toThrow("second failed");
    await first.db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, accountId);
      await tx
        .update(projects)
        .set({ canvasDeletionStartedAt: now() })
        .where(eq(projects.id, a.target.projectId));
      await remoteHookDelivery.cancelForDeletion(tx, a.target);
      expect(await remoteHookDelivery.hasPending(tx, a.target)).toBe(false);
    });
    expect(await remoteHookDelivery.ingest(first.db, direct(a), admit)).toBe("rejected");
    expect(await first.db.transaction((tx) => remoteHookDelivery.hasPending(tx, b.target))).toBe(
      true,
    );
  });
});
