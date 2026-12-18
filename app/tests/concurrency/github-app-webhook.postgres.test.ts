import { createRemoteGithubAppInstallationReceiver } from "@/server/git/github-app/remote-webhook-fanout";
import { createForgeRemoteIngress } from "@/server/integrations/forge/remote-ingress";
import {
  accountGithubAppRouter,
  setAccountGithubAppDepsForTests,
} from "@/server/trpc/routers/account-github-app";
import { credentialAccountTokenRef } from "@/server/app-secrets/credential-accounts";
import { processIntegrationDelivery } from "@/server/integrations/routing/processor";
import { provisionTestAccountKeys, seedProjectGitToken } from "../helpers/secrets";
import * as connections from "@/server/git/connection";
import * as forgeAuthority from "@/server/integrations/forge/authority";
import type { ForgeFrozenAuthority } from "@/server/integrations/forge/contracts";
import { lockForgeStateAuthorities } from "@/server/integrations/forge/state-facts";
import { seedGitlabBot } from "../helpers/fake-gitlab-bot";
import { forgeGithubComment } from "../helpers/forge-routing";
import * as forgeIngress from "@/server/integrations/forge/ingress";
import type { CoverageFence } from "@/lib/connection-label";
import { githubWebhookPayload, gitlabWebhookPayload } from "../helpers/fake-forge-webhooks";
import * as webhookIngest from "@/server/git/webhook-ingest";
import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encryptAppSecret, encryptGithubAppSecret } from "@/server/app-secrets";
import { InAppForgeTokenMinter } from "@/server/git/forge-token-minter";
import type { AppDb } from "@/server/db/client";
import { handleGithubAppWebhook } from "@/server/git/github-app/app-webhook";
import {
  handleGithubAppSetupCallback,
  startGithubAppInstall,
} from "@/server/git/github-app/install";
import {
  finishWithoutEffect,
  processInstallationDelivery,
} from "@/server/git/github-app/installation-lifecycle";
import { syncInstallation } from "@/server/git/github-app/installation-sync";
import { insertProjectRemote, readProjectRemote } from "@/server/git/project-remotes";
import { instanceSettings, projects } from "@/server/db/schema";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { createGithubAppInstallationReconcileJob } from "@/server/scheduler/due-work-jobs";
import {
  claimWebhookDelivery,
  WebhookDeliveryConflictError,
  finishWebhookDelivery,
  type IncomingWebhookDelivery,
  WEBHOOK_CLAIM_LEASE_MS,
} from "@/server/git/webhook-deliveries";
import {
  claimWebhookRecoveries,
  registerWebhookRedeliverer,
  runWebhookRecoveryBatch,
} from "@/server/git/webhook-delivery-recovery";
import {
  createFakeGithubApp,
  fakeStoredGithubApp,
  FAKE_GITHUB_APP_CREDENTIALS,
  FAKE_GITHUB_API,
  stubFakeGithubAppEnv,
  type FakeGithubApp,
} from "../helpers/fake-github-app";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  gateBeforeCommit,
  instrumentPostgresPool,
  settleState,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

const SECRET = "webhook-secret";
const ACCESS_REF = credentialAccountTokenRef("access_token_ciphertext", {
  userId: "gh-user",
  providerId: "github",
  accountId: "1001",
});
const A = { id: 7, fullName: "acme/api" };
const B = { id: 8, fullName: "acme/web" };
const C = { id: 9, fullName: "acme/docs" };

function signed(payload: object) {
  const body = JSON.stringify(payload);
  return {
    body,
    signature: `sha256=${createHmac("sha256", SECRET).update(body).digest("hex")}`,
    sha: createHash("sha256").update(body).digest("hex"),
  };
}

function lifecycle(action: string, extra: object = {}) {
  return signed({ action, installation: { id: 42 }, ...extra });
}

function incoming(
  deliveryId: string,
  sha: string,
  event = "installation",
): IncomingWebhookDelivery {
  return {
    scope: "installation",
    installationId: "42",
    projectId: null,
    deliveryId,
    bodySha256: sha,
    event,
    action: null,
  };
}

describePostgres("GitHub App webhook receipts and installation sync", () => {
  let env: PostgresTestEnv;
  let keeper: PostgresSession;
  let first: PostgresSession;
  let second: PostgresSession;
  let third: PostgresSession;
  let github: FakeGithubApp;
  let unregister: (() => void)[] = [];

  const db = (session: { db: AppDb }): AppDb => session.db;

  async function deliver(
    session: { db: AppDb },
    message: ReturnType<typeof signed>,
    headers: { event: string; id: string },
    syncHooks?: Parameters<typeof syncInstallation>[1]["hooks"],
    native = false,
  ) {
    return handleGithubAppWebhook(
      new Request("https://unc.test/api/webhooks/github-app", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-github-event": headers.event,
          "x-github-delivery": headers.id,
          "x-hub-signature-256": message.signature,
        },
        body: message.body,
      }),
      {
        db: db(session),
        syncHooks,
        receiveInstallation: native
          ? createRemoteGithubAppInstallationReceiver({ consumer: createForgeRemoteIngress() })
          : undefined,
        github: github.deps,
        loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
      },
    );
  }

  async function installationRow() {
    const [row] = await env.readCommitted<{
      lifecycle_revision: number;
      coverage: { repoId: string }[];
      suspended_at: string | null;
      health_error: string | null;
    }>(
      `SELECT lifecycle_revision, coverage, config->>'suspendedAt' AS suspended_at, health_error
       FROM account_integrations WHERE provider = 'github_app'`,
    );
    return row;
  }

  const coverageIds = async () =>
    ((await installationRow())?.coverage ?? []).map((entry) => Number(entry.repoId));

  async function reconcileState() {
    const [row] = await env.readCommitted<{ generation: string; reconciled_generation: string }>(
      `SELECT generation::text, reconciled_generation::text
       FROM github_app_installation_reconciles WHERE installation_id = '42'`,
    );
    return row
      ? { generation: Number(row.generation), reconciled: Number(row.reconciled_generation) }
      : null;
  }

  async function runReconcileJob(session: PostgresSession) {
    const job = createGithubAppInstallationReconcileJob(db(session), { github: github.deps });
    const items = await job.claim(db(session), { limit: 10 });
    for (const item of items) await executeDueWorkItem(job, item);
    return items.map((item) => item.row.installationId);
  }

  const installationFetches = () =>
    github.requests.filter((request) => request.path === "/app/installations/42").length;

  async function bindSeed() {
    const outcome = await syncInstallation(db(keeper), {
      installationId: 42,
      trigger: "bind",
      bind: { accountId: "gh-account", userId: "gh-user" },
      github: github.deps,
    });
    expect(outcome.kind).toBe("bound");
  }

  function context(database: AppDb) {
    const userId = "gh-user",
      accountId = "gh-account",
      createdAt = new Date();
    return {
      db: database,
      session: {
        session: {
          id: "s",
          userId,
          activeOrganizationId: accountId,
          token: "test",
          expiresAt: new Date(Date.now() + 86400000),
          createdAt,
          updatedAt: createdAt,
        },
        user: {
          id: userId,
          email: "gh@example.test",
          emailVerified: true,
          name: "GH User",
          image: null,
          createdAt,
          updatedAt: createdAt,
        },
      },
    };
  }
  async function selected() {
    const [row] = await keeper.query<{ id: string }>(
      "select id from account_integrations where external_id='42'",
    );
    if (!row) throw Error("missing installation");
    return { integrationId: row.id };
  }
  describe("installation demand boundary", () => {
    const signal = (id: string) => deliver(keeper, lifecycle("added"), { event: "ping", id });
    const snapshot = () =>
      keeper.query("select * from github_app_installation_reconciles order by installation_id");
    const job = () => createGithubAppInstallationReconcileJob(db(first), { github: github.deps });
    async function claimed() {
      const worker = job();
      const [item] = await worker.claim(db(first), { limit: 1 });
      if (!item) throw Error("missing installation claim");
      return { worker, item };
    }
    const zero = (session: { db: AppDb }, id: string, event = "push") =>
      deliver(
        session,
        lifecycle("push", { repository: { id: 7, full_name: "acme/api" } }),
        { id, event },
        undefined,
        true,
      );
    it("refreshes only an exact zero-target duplicate on its original incarnation", async () => {
      await bindSeed();
      for (const id of ["old", "historical"]) expect((await zero(first, id)).status).toBe(200);
      const before = await reconcileState();
      if (!before) throw Error("missing demand");
      expect((await zero(first, "old")).status).toBe(200);
      expect((await reconcileState())?.generation).toBe(before.generation + 1);
      await keeper.query(
        "update webhook_deliveries set retry_payload=null where delivery_id='historical'",
      );
      const unchanged = await snapshot();
      expect((await zero(first, "old", "installation")).status).toBe(409);
      expect((await zero(first, "historical")).status).toBe(200);
      expect(await snapshot()).toEqual(unchanged);
      await bindSeed();
      const rebound = await snapshot();
      await zero(first, "old");
      expect(await snapshot()).toEqual(rebound);
    });
    it.each(["Remove", "bind"] as const)(
      "retries cleanly behind uncommitted %s",
      async (action) => {
        if (action === "Remove") await bindSeed();
        const gate = gateBeforeCommit(first, [], action === "bind" ? "kind" : undefined);
        const operation =
          action === "Remove"
            ? accountGithubAppRouter.createCaller(context(gate.db)).remove(await selected())
            : syncInstallation(gate.db, {
                installationId: 42,
                trigger: "bind",
                bind: { accountId: "gh-account", userId: "gh-user" },
                github: github.deps,
              });
        await Promise.race([gate.entered, operation]);
        const before = await snapshot();
        const request = zero(second, "race");
        try {
          if (action === "Remove") expect((await request).status).toBe(500);
          else
            expect(await env.waitUntilBlocked(second, { operation: request })).toContain(first.pid);
          expect(await snapshot()).toEqual(before);
          expect(await keeper.query("select * from webhook_deliveries")).toHaveLength(0);
        } finally {
          gate.release();
        }
        await operation;
        expect((await request).status).toBe(500);
        expect((await zero(second, "race")).status).toBe(200);
        expect(await keeper.query("select status from webhook_deliveries")).toHaveLength(1);
        const state = await reconcileState();
        if (!state) throw Error("missing demand");
        expect(state.generation).toBe(state.reconciled + 1);
      },
    );
    it.each(["Remove", "bind"] as const)(
      "commits signed intake before %s and retires only that generation",
      async (action) => {
        if (action === "Remove") await bindSeed();
        const gate = gateBeforeCommit(first, [], "kind");
        const request = zero({ db: gate.db }, "race");
        await Promise.race([gate.entered, request]);
        const operation =
          action === "Remove"
            ? accountGithubAppRouter.createCaller(context(second.db)).remove(await selected())
            : syncInstallation(second.db, {
                installationId: 42,
                trigger: "bind",
                bind: { accountId: "gh-account", userId: "gh-user" },
                github: github.deps,
              });
        try {
          expect(await env.waitUntilBlocked(second, { operation })).toContain(first.pid);
        } finally {
          gate.release();
        }
        expect((await request).status).toBe(200);
        await operation;
        expect(await runReconcileJob(third)).toEqual([]);
        const before = await snapshot();
        expect((await zero(second, "race")).status).toBe(200);
        expect(await snapshot()).toEqual(before);
      },
    );
    it.each([true, false])(
      "rejects manual refresh after same-ID reconnect (failure=%s)",
      async (failure) => {
        await bindSeed();
        const caller = accountGithubAppRouter.createCaller(context(first.db));
        const input = await selected();
        setAccountGithubAppDepsForTests(github.deps);
        const entered = barrier(),
          release = barrier();
        let pause = true;
        github.setIntercept(async ({ path }) => {
          if (pause && path === lookup) {
            pause = false;
            entered.release();
            await release.wait;
            if (failure) return new Response("{}", { status: 503 });
          }
          return undefined;
        });
        try {
          const pending = caller.refreshCoverage(input);
          await Promise.race([entered.wait, pending]);
          await bindSeed();
          const state = await snapshot(),
            row = await installationRow(),
            causes = await mandatoryCauses();
          release.release();
          await expect(pending).rejects.toThrow("integration_not_found");
          expect(await snapshot()).toEqual(state);
          expect(await installationRow()).toEqual(row);
          expect(await mandatoryCauses()).toEqual(causes);
          expect((await caller.refreshCoverage(input)).repoCount).toBe(2);
        } finally {
          release.release();
          setAccountGithubAppDepsForTests(null);
        }
      },
    );
    it("leaves all fresh demand on bounded reconnect exhaustion", async () => {
      await bindSeed();
      let reads = 0;
      const before = await reconcileState();
      if (!before) throw Error("missing demand");
      await expect(
        syncInstallation(first.db, {
          installationId: 42,
          trigger: "bind",
          bind: { accountId: "gh-account", userId: "gh-user" },
          github: github.deps,
          hooks: {
            afterFetch: async () => {
              expect((await zero(second, "advance-" + String(++reads))).status).toBe(200);
            },
          },
        }),
      ).rejects.toMatchObject({ reason: "conflict" });
      expect(reads).toBe(3);
      expect(await reconcileState()).toEqual({
        generation: before.generation + 3,
        reconciled: before.reconciled,
      });
      expect(await runReconcileJob(third)).toEqual(["42"]);
    });
    it("admits permission refresh only against the locked, current installation", async () => {
      const { createRemoteAutomation } = await import("@/server/git/remote-automation");
      const permissions = createRemoteAutomation(second.db).jobs.permissions;
      const refresh = () => permissions.claim(second.db, { limit: 1 });
      await bindSeed();
      await keeper.query(
        "update account_integrations set config=config-'capabilities';update github_app_installation_reconciles set updated_at=now()-interval '1 hour'",
      );
      const gate = gateBeforeCommit(first, [], "kind");
      const operation = syncInstallation(gate.db, {
        installationId: 42,
        trigger: "bind",
        bind: { accountId: "gh-account", userId: "gh-user" },
        github: github.deps,
      });
      try {
        await Promise.race([gate.entered, operation]);
        expect(await refresh()).toEqual({ worked: false });
      } finally {
        gate.release();
      }
      await operation;
      expect(await refresh()).toEqual({ worked: false });
      await keeper.query(
        "update account_integrations set config=config-'capabilities';update github_app_installation_reconciles set updated_at=now()-interval '1 hour'",
      );
      expect(await refresh()).toEqual({ worked: true });
      expect(await runReconcileJob(third)).toEqual(["42"]);
    });
    it("does not start a provider read with an expired, unchanged token", async () => {
      await bindSeed();
      await signal("expire");
      const { worker, item } = await claimed();
      await keeper.query(
        "update github_app_installation_reconciles set claim_until=clock_timestamp()-interval '1 second'",
      );
      const before = await snapshot(),
        count = github.requests.length;
      await worker.complete(item, await worker.run(item));
      expect(await snapshot()).toEqual(before);
      expect(github.requests).toHaveLength(count);
    });
    it.each(["current", "rebound", "removed"] as const)(
      "fences a delayed operation probe at the %s installation",
      async (mode) => {
        const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
        const { GithubAppApiError } = await import("@/server/git/github-app/client");
        const { probeGithubInstallationOperation } =
          await import("@/server/git/github-app/coverage-source");
        await seedTargetFence();
        const original = await freeze("b-target");
        const entered = barrier(),
          release = barrier();
        vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementationOnce(
          async () => {
            entered.release();
            await release.wait;
            throw new GithubAppApiError("mint", 422);
          },
        );
        const operation = probeGithubInstallationOperation(first.db, original, "readCommitChecks");
        await Promise.race([entered.wait, operation]);
        if (mode === "removed")
          await accountGithubAppRouter.createCaller(context(second.db)).remove(await selected());
        if (mode !== "current") await bindSeed();
        const before = await snapshot();
        release.release();
        await expect(operation).rejects.toThrow();
        if (mode === "current") {
          expect(await snapshot()).not.toEqual(before);
          expect(await runReconcileJob(third)).toEqual(["42"]);
        } else expect(await snapshot()).toEqual(before);
      },
    );
    it.each(["current", "rebound"] as const)(
      "checks the %s binding at the branch permission diagnostic send",
      async (mode) => {
        await seedTargetFence();
        const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
        const { GithubAppTokenRefusedError } = await import("@/server/git/errors");
        const { probeGithubInstallationOperation } =
          await import("@/server/git/github-app/coverage-source");
        const entered = barrier(),
          resume = barrier();
        const minter = getForgeTokenMinter();
        vi.spyOn(minter, "mintInstallationToken").mockImplementation(
          github.minter.mintInstallationToken.bind(github.minter),
        );
        vi.spyOn(minter, "getInstallation").mockImplementationOnce(async (...args) => {
          entered.release();
          await resume.wait;
          return github.minter.getInstallation(...args);
        });
        github.setIntercept(({ path, body }) =>
          path === "/app/installations/42/access_tokens" && body.includes("administration")
            ? new Response("{}", { status: 422 })
            : undefined,
        );
        const operation = probeGithubInstallationOperation(
          first.db,
          await freeze("b-target"),
          "branch_rules",
        );
        try {
          await Promise.race([entered.wait, operation]);
          if (mode === "rebound") await bindSeed();
          const reads = installationFetches(),
            state = await snapshot();
          resume.release();
          await expect(operation).rejects.toBeInstanceOf(
            mode === "rebound" ? connections.CoverageChangedError : GithubAppTokenRefusedError,
          );
          expect(installationFetches()).toBe(reads + (mode === "current" ? 1 : 0));
          expect(await snapshot()).toEqual(state);
        } finally {
          resume.release();
        }
      },
    );
    it("keeps an in-flight refused mint separate from the new credential epoch", async () => {
      await seedTargetFence();
      const { getForgeTokenMinter } = await import("@/server/git/forge-token-minter");
      const { probeGithubInstallationOperation: probe } =
        await import("@/server/git/github-app/coverage-source");
      vi.spyOn(getForgeTokenMinter(), "mintInstallationToken").mockImplementation(
        github.minter.mintInstallationToken.bind(github.minter),
      );
      const entered = barrier(),
        resume = barrier();
      let probes = 0;
      github.setIntercept(async (request) => {
        if (
          request.path === "/app/installations/42/access_tokens" &&
          request.body.includes("checks") &&
          ++probes === 1
        ) {
          entered.release();
          await resume.wait;
          return new Response("{}", { status: 422 });
        }
        return undefined;
      });
      const old = probe(first.db, await freeze("b-target"), "readCommitChecks");
      try {
        await Promise.race([entered.wait, old]);
        await bindSeed();
        const state = await snapshot();
        const join = barrier();
        const { InstallationTokenCache } =
          await import("@/server/git/github-app/installation-token-cache");
        const cache = vi.spyOn(InstallationTokenCache.prototype, "mint");
        cache.mockImplementationOnce(function (
          this: InstanceType<typeof InstallationTokenCache>,
          ...args
        ) {
          cache.mockRestore();
          const result = this.mint(...args);
          join.release();
          return result;
        });
        const fresh = probe(second.db, await freeze("b-target"), "readCommitChecks");
        await Promise.race([join.wait, fresh]);
        resume.release();
        expect((await Promise.allSettled([old, fresh])).map((r) => r.status)).toEqual([
          "rejected",
          "fulfilled",
        ]);
        expect(probes).toBe(2);
        expect(await snapshot()).toEqual(state);
      } finally {
        resume.release();
      }
    });
    it("stops pagination when the first page returns after reconnect", async () => {
      await bindSeed();
      github.setPageSize(1);
      const entered = barrier(),
        resume = barrier();
      let pause = true;
      github.setIntercept(async ({ path }) => {
        if (pause && path === "/installation/repositories") {
          pause = false;
          entered.release();
          await resume.wait;
        }
        return undefined;
      });
      await signal("pages");
      const { worker, item } = await claimed();
      const run = worker.run(item);
      await Promise.race([entered.wait, run]);
      await bindSeed();
      const requests = github.requests.length,
        before = await snapshot();
      resume.release();
      await worker.complete(item, await run);
      expect(github.requests).toHaveLength(requests);
      expect(await snapshot()).toEqual(before);
    });
    it("refetches when signed demand follows the final page and never transfers the job", async () => {
      await bindSeed();
      github.installations.get(42)?.repos.splice(1, 1);
      const fetched = barrier(),
        resume = barrier();
      let reads = 0;
      const bind = syncInstallation(db(first), {
        installationId: 42,
        trigger: "bind",
        bind: { accountId: "gh-account", userId: "gh-user" },
        github: github.deps,
        hooks: {
          afterFetch: async () => {
            if (++reads === 1) {
              fetched.release();
              await resume.wait;
            }
          },
        },
      });
      await fetched.wait;
      github.installations.get(42)?.repos.push(B);
      const held = barrier(),
        release = barrier();
      const pending = deliver(
        second,
        lifecycle("added", { repositories_added: [B] }),
        { id: "grant", event: "installation_repositories" },
        {
          afterSnapshot: async () => {
            held.release();
            await release.wait;
          },
        },
      );
      await held.wait;
      const receipt = () =>
        keeper.query("select * from webhook_deliveries where delivery_id='grant'");
      const before = await receipt();
      expect(before).toMatchObject([{ status: "claimed", retry_attempts: 0 }]);
      resume.release();
      try {
        expect((await bind).kind).toBe("bound");
        expect(reads).toBe(2);
        expect(await coverageIds()).toEqual([A.id, B.id]);
      } finally {
        release.release();
      }
      const calls = github.requests.length;
      expect((await pending).status).toBe(202);
      expect(await receipt()).toEqual(before);
      expect(await runReconcileJob(third)).toEqual([]);
      expect(github.requests).toHaveLength(calls);
      await signal("fresh");
      expect(await runReconcileJob(third)).toEqual(["42"]);
    });

    it("retires exact App claims at mounted zero-project account cascade, not before", async () => {
      await bindSeed();
      await signal("before-delete");
      const { worker, item } = await claimed();
      await keeper.query(
        `insert into github_app_installation_reconciles(installation_id,generation,due_at) values ('999',1,now()+interval '1 day')`,
      );
      const before = await snapshot();
      const entered = barrier(),
        resume = barrier();
      let pause = true;
      github.setIntercept(async ({ path }) => {
        if (pause && path === lookup) {
          pause = false;
          entered.release();
          await resume.wait;
          return new Response("{}", { status: 503 });
        }
        return undefined;
      });
      const work = worker.run(item);
      await entered.wait;
      const { accountRouter } = await import("@/server/trpc/routers/account");
      const accountId = "gh-account",
        userId = "gh-user";
      const caller = accountRouter.createCaller(context(second.db));
      await keeper.query(`create function deny_delete() returns trigger language plpgsql as $$begin raise exception 'rollback account cascade';end$$;
        create trigger deny_delete before delete on accounts for each row execute function deny_delete()`);
      try {
        await expect(caller.delete({ accountId })).rejects.toThrow();
        expect(await snapshot()).toEqual(before);
        expect(await installationRow()).toBeDefined();
        await keeper.query("drop trigger deny_delete on accounts");
        expect(await caller.delete({ accountId })).toEqual({ status: "deleted" });
        expect(await installationRow()).toBeUndefined();
        expect((await snapshot())[1]).toEqual(before[1]);
        expect(await runReconcileJob(third)).toEqual([]);
        await keeper.query(
          "insert into accounts(id,slug,created_at) values ('replacement','replacement',now())",
        );
        await syncInstallation(db(keeper), {
          installationId: 42,
          trigger: "bind",
          bind: { accountId: "replacement", userId },
          github: github.deps,
        });
        await signal("after-delete");
      } finally {
        resume.release();
      }
      const fresh = await snapshot();
      await worker.complete(item, await work);
      expect(await snapshot()).toEqual(fresh);
      expect(await runReconcileJob(third)).toEqual(["42"]);
    });
    it.each(["failed", "expired"] as const)(
      "retains immutable proof across %s claim and same-id reconnect",
      async (kind) => {
        await bindSeed();
        const body = lifecycle("suspend");
        const send = (id: string) => deliver(second, body, { id, event: "installation" });
        for (const id of ["live", "stale"]) {
          await claimWebhookDelivery(db(first), incoming(id, body.sha));
        }
        const proof = () =>
          keeper.query(
            "select delivery_id,retry_payload from webhook_deliveries order by delivery_id",
          );
        const original = await proof();
        await keeper.query(
          kind === "failed"
            ? "update webhook_deliveries set status='failed',claim_token=null,lease_until=null"
            : "update webhook_deliveries set lease_until=now()-interval '1 second'",
        );
        expect((await send("live")).status).toBe(200);
        expect(await proof()).toEqual(original);
        await bindSeed();
        const before = await snapshot(),
          count = github.requests.length;
        await send("stale");
        await send("live");
        expect(await snapshot()).toEqual(before);
        expect(await proof()).toEqual(original);
        expect(github.requests).toHaveLength(count);
      },
    );

    it.each(["before run", "after lookup", "before completion"] as const)(
      "stops an old claim %s",
      async (phase) => {
        await bindSeed();
        await signal("old");
        const { worker, item } = await claimed();
        const entered = barrier(),
          resume = barrier();
        let pause = phase === "after lookup";
        github.setIntercept(async ({ path }) => {
          if (pause && path === lookup) {
            pause = false;
            entered.release();
            await resume.wait;
          }
          return undefined;
        });
        const pending = phase === "before run" ? null : worker.run(item);
        if (phase === "after lookup") await entered.wait;
        if (phase === "before completion") await pending;
        await bindSeed();
        expect(await runReconcileJob(third)).toEqual([]);
        await signal("new");
        const before = await snapshot(),
          count = github.requests.length;
        resume.release();
        const result = await (pending ?? worker.run(item));
        await worker.complete(item, result);
        expect(await snapshot()).toEqual(before);
        expect(github.requests).toHaveLength(count);
        expect(await runReconcileJob(third)).toEqual(["42"]);
      },
    );

    it.each([true, false])(
      "rejects completion after a lease expires while waiting without takeover (failure=%s)",
      async (failure) => {
        await bindSeed();
        await signal("lease");
        if (failure)
          github.setIntercept(({ path }) =>
            path === lookup ? new Response("{}", { status: 503 }) : undefined,
          );
        const { worker, item } = await claimed();
        const result = await worker.run(item);
        expect("retryable" in result).toBe(failure);
        const causes = await mandatoryCauses();
        await second.query("begin");
        await second.query(
          "update github_app_installation_reconciles set claim_until=clock_timestamp()-interval '1 second'",
        );
        const expected = await second.query("select * from github_app_installation_reconciles");
        const finishing = worker.complete(item, result);
        try {
          expect(await env.waitUntilBlocked(first, { operation: finishing })).toContain(second.pid);
        } finally {
          await second.query("commit");
        }
        await finishing;
        expect(await snapshot()).toEqual(expected);
        expect(await mandatoryCauses()).toEqual(causes);
      },
    );
  });
  async function leaseClock() {
    await keeper.query(`create schema inline_clock;
      create sequence inline_clock.offset_ms;
      create function inline_clock.clock_timestamp() returns timestamptz language sql as
        $$ select pg_catalog.clock_timestamp()+last_value*interval '1 millisecond' from inline_clock.offset_ms $$`);
    await first.query("set search_path to inline_clock, public, pg_catalog");
    return async (offset = WEBHOOK_CLAIM_LEASE_MS + 1000) => {
      await keeper.query("select setval('inline_clock.offset_ms', $1)", [offset]);
    };
  }

  it.each(["success", "failure", "partial"])(
    "expires signed inline %s during the final owner wait without takeover",
    async (mode) => {
      const remote = mode === "partial" ? await pinAppRoute() : null;
      await bindSeed();
      const expire = await leaseClock();
      if (mode === "partial") {
        github.install(42, { repos: [{ ...A, id: 21 }, B] });
        github.setPageSize(1);
        github.setIntercept(({ path, search }) =>
          path === "/installation/repositories" && search.get("page") === "2"
            ? new Response("{}", { status: 503 })
            : undefined,
        );
      } else if (mode === "failure")
        github.setIntercept(({ path }) =>
          path === lookup ? new Response("{}", { status: 503 }) : undefined,
        );
      else github.install(42, { repos: [C] });
      const message = lifecycle("added"),
        headers = { id: "inline-expiry", event: "installation" };
      const before = await installationRow(),
        causes = await mandatoryCauses();
      const receipt = () =>
        keeper.query("select * from webhook_deliveries where delivery_id='inline-expiry'");
      const demand = () => keeper.query("select * from github_app_installation_reconciles");
      await second.query("begin");
      const running = deliver(
        first,
        message,
        headers,
        {
          afterSnapshot: async () => {
            await second.query(
              mode === "partial"
                ? "select id from project_git_remotes for update"
                : "select installation_id from github_app_installation_reconciles for update",
            );
          },
        },
        true,
      );
      let admitted, pending;
      try {
        expect(await env.waitUntilBlocked(first, { operation: running })).toContain(second.pid);
        admitted = await receipt();
        pending = await demand();
        await expire();
      } finally {
        await second.query("rollback");
      }
      expect((await running).status).toBe(202);
      expect(await receipt()).toEqual(admitted);
      expect(await demand()).toEqual(pending);
      expect(await installationRow()).toEqual(before);
      expect(await mandatoryCauses()).toEqual(causes);
      if (remote) expect((await remote())?.repositoryConflictRevision).toBeNull();
      await first.query("reset search_path");
      await keeper.query(
        "update webhook_deliveries set lease_until=now()-interval '1 second' where delivery_id='inline-expiry'",
      );
      github.setIntercept(() => undefined);
      expect((await deliver(first, message, headers, undefined, true)).status).toBe(200);
      expect(await receipt()).toMatchObject([{ status: "done" }]);
    },
  );

  it("keeps an observed failure when inline success clearance waits past the receipt deadline", async () => {
    await storedInstallation();
    await seedLookupFailure();
    const before = await mandatoryCauses();
    const expire = await leaseClock();
    const publication = gateBeforeCommit(first, [], "kind");
    const attempt = inline("late-clear", publication.db);
    try {
      await publication.entered;
      await second.query("begin");
      await second.query("select id from external_failure_causes for update");
      publication.release();
      expect(await env.waitUntilBlocked(first, { operation: attempt })).toContain(second.pid);
      await expire();
    } finally {
      publication.release();
      await second.query("rollback");
    }
    expect(await attempt).toBe("done");
    expect(await mandatoryCauses()).toEqual(before);
  });

  async function metadataBarrier(operation: string) {
    await storedInstallation();
    github.setIntercept(({ path }) =>
      path === "/app" ? new Response("{}", { status: 503 }) : undefined,
    );
    expect(await inline("seed-metadata")).toBe("done");
    const cause = () =>
      keeper.query(
        "select * from external_failure_causes where work_kind='github_app_installation:getApp'",
      );
    const before = await cause();
    expect(before).toMatchObject([{ failure_count: 1, http_status: 503 }]);
    const expire = await leaseClock();
    github.setIntercept(async ({ path }) => {
      if (path !== "/app") return undefined;
      await second.query("begin");
      await second.query(
        "select id from external_failure_causes where work_kind='github_app_installation:getApp' for update",
      );
      return operation === "clear" ? metadata() : new Response("{}", { status: 403 });
    });
    return { cause, before, expire };
  }

  async function expireScheduledWrite(expire: (offset: number) => Promise<void>) {
    await demand();
    const claim = () =>
      keeper.query<{ claim_token: string | null; claim_until: Date | null }>(
        "select * from github_app_installation_reconciles",
      );
    const binding = await installationRow();
    const running = scheduled();
    let admitted;
    try {
      expect(await env.waitUntilBlocked(first, { operation: running })).toContain(second.pid);
      admitted = await claim();
      expect(admitted).toHaveLength(1);
      expect(admitted[0]?.claim_token).toBeTypeOf("string");
      expect(admitted[0]?.claim_until).toBeInstanceOf(Date);
      await expire(3600000);
    } finally {
      await second.query("rollback");
    }
    await (await running).complete();
    expect(await claim()).toEqual(admitted);
    expect(await installationRow()).toEqual(binding);
    await first.query("reset search_path");
    // The first sweep charges the expired lease; the next one admits the retry.
    const job = createGithubAppInstallationReconcileJob(db(first), { github: github.deps });
    const now = new Date(Date.now() + 3600000);
    expect(await job.claim(db(first), { limit: 1, now })).toEqual([]);
    expect(await claim()).toMatchObject([{ claim_token: null, retry_last_error: "lease_expired" }]);
    return async () => {
      await (await scheduled(new Date(now.getTime() + 300_000))).complete();
      expect(await claim()).toMatchObject([{ claim_token: null }]);
    };
  }

  it.each(["full", "partial"] as const)(
    "rolls back scheduled %s repository observations when the attachment wait outlives the claim",
    async (mode) => {
      const remote = await pinAppRoute();
      await bindSeed();
      github.install(42, { repos: [{ ...A, id: 21 }, B] });
      if (mode === "partial") {
        github.setPageSize(1);
        github.setIntercept(({ path, search }) =>
          path === "/installation/repositories" && search.get("page") === "2"
            ? new Response("{}", { status: 503 })
            : undefined,
        );
      }
      const expire = await leaseClock();
      const causes = await mandatoryCauses();
      expect((await remote())?.repositoryConflictRevision).toBeNull();
      await second.query("begin");
      await second.query("select id from project_git_remotes for update");
      const retry = await expireScheduledWrite(expire);
      expect((await remote())?.repositoryConflictRevision).toBeNull();
      expect(await mandatoryCauses()).toEqual(causes);
      await retry();
      expect((await remote())?.repositoryConflictRevision).toEqual(expect.any(String));
      expect(await coverageIds()).toEqual(mode === "full" ? [21, B.id] : [A.id, B.id]);
    },
  );

  it.each(["success", "failure"] as const)(
    "rolls back scheduled %s when change publication waits past the claim",
    async (mode) => {
      await bindSeed();
      github.install(42, { repos: [C] });
      if (mode === "failure")
        github.setIntercept(({ path }) =>
          path === lookup ? new Response("{}", { status: 503 }) : undefined,
        );
      const events = () => keeper.query("select id from integration_change_events order by id");
      const before = await events(),
        causes = await mandatoryCauses();
      const expire = await leaseClock();
      await second.query("begin");
      await second.query("lock table integration_change_events in share mode");
      const retry = await expireScheduledWrite(expire);
      expect(await events()).toEqual(before);
      expect(await mandatoryCauses()).toEqual(causes);
      await retry();
      expect(await events()).toHaveLength(before.length + 1);
      if (mode === "failure") expect((await installationRow())?.health_error).toBe("sync_failed");
      else expect(await coverageIds()).toEqual([C.id]);
    },
  );

  it.each(["clear", "record"])(
    "rolls back optional getApp %s after scheduled expiry during the cause wait",
    async (operation) => {
      const { cause, before, expire } = await metadataBarrier(operation);
      const retry = await expireScheduledWrite(expire);
      expect(await cause()).toEqual(before);
      github.setIntercept(({ path }) => (path === "/app" ? metadata() : undefined));
      await retry();
      expect(await cause()).toMatchObject([{ failure_count: 0 }]);
    },
  );

  it.each(["clear", "record"])(
    "rolls back optional getApp %s after signed inline expiry during the cause wait",
    async (operation) => {
      const { cause, before, expire } = await metadataBarrier(operation);
      const message = lifecycle("added"),
        headers = { id: "late-metadata", event: "installation" };
      const receipt = () =>
        keeper.query("select * from webhook_deliveries where delivery_id='late-metadata'");
      const binding = await installationRow();
      const running = deliver(first, message, headers, undefined, true);
      let admitted;
      try {
        expect(await env.waitUntilBlocked(first, { operation: running })).toContain(second.pid);
        admitted = await receipt();
        expect(admitted).toMatchObject([{ status: "claimed" }]);
        await expire();
      } finally {
        await second.query("rollback");
      }
      expect((await running).status).toBe(202);
      expect(await receipt()).toEqual(admitted);
      expect(await cause()).toEqual(before);
      expect(await installationRow()).toEqual(binding);
      await first.query("reset search_path");
      await keeper.query(
        "update webhook_deliveries set lease_until=now()-interval '1 second' where delivery_id='late-metadata'",
      );
      github.setIntercept(({ path }) => (path === "/app" ? metadata() : undefined));
      expect((await deliver(first, message, headers, undefined, true)).status).toBe(200);
      expect(await cause()).toMatchObject([{ failure_count: 0 }]);
    },
  );

  async function pinAppRoute() {
    const owner = { accountId: "gh-account", projectId: "gh-remote-project" };
    await db(keeper)
      .insert(projects)
      .values({ accountId: owner.accountId, id: owner.projectId, slug: "gh-remote" });
    const remote = await db(keeper).transaction((tx) =>
      insertProjectRemote(tx, {
        ...owner,
        repoUrl: `https://github.com/${A.fullName}`,
        origin: "https://github.com",
        gitProvider: "github",
        forgeRepoId: String(A.id),
        defaultBranch: "main",
        state: "attached",
      }),
    );
    return () => readProjectRemote(db(keeper), { ...owner, id: remote.id });
  }

  it("settles earlier pages on partial refresh without publishing coverage", async () => {
    const remote = await pinAppRoute();
    await bindSeed();
    github.install(42, { repos: [{ ...A, id: 21 }, B] });
    github.setPageSize(1);
    github.setIntercept((request) =>
      request.path === "/installation/repositories" && request.search.get("page") === "2"
        ? new Response("{}", { status: 503 })
        : undefined,
    );
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "refresh",
        github: github.deps,
      }),
    ).rejects.toMatchObject({ reason: "github" });
    expect((await remote())?.repositoryConflictRevision).toEqual(expect.any(String));
    expect(await coverageIds()).toEqual([A.id, B.id]);
  });

  it("settles a partial rebind only through the existing account binding", async () => {
    const remote = await pinAppRoute();
    await bindSeed();
    github.install(42, { repos: [{ ...A, id: 21 }, B] });
    github.setPageSize(1);
    github.setIntercept((request) =>
      request.path === "/installation/repositories" && request.search.get("page") === "2"
        ? new Response("{}", { status: 503 })
        : undefined,
    );
    const authorize = vi.fn(() => Promise.resolve());
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "bind",
        github: github.deps,
        bind: { accountId: "another-account", userId: "gh-user", authorize },
      }),
    ).resolves.toEqual({ kind: "bound_elsewhere" });
    expect(await remote()).toMatchObject({ repositoryConflictRevision: null });
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "bind",
        github: github.deps,
        bind: { accountId: "gh-account", userId: "gh-user", authorize },
      }),
    ).rejects.toMatchObject({ reason: "github" });
    expect(authorize).not.toHaveBeenCalled();
    expect((await remote())?.repositoryConflictRevision).toEqual(expect.any(String));
    expect(await coverageIds()).toEqual([A.id, B.id]);
  });

  it("does not settle a first bind whose authorization is rejected", async () => {
    const remote = await pinAppRoute();
    github.install(42, { repos: [{ ...A, id: 21 }] });
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "bind",
        github: github.deps,
        bind: {
          accountId: "gh-account",
          userId: "gh-user",
          authorize: () => Promise.reject(new Error("Bind rejected")),
        },
      }),
    ).rejects.toThrow("Bind rejected");
    expect(await remote()).toMatchObject({ repositoryConflictRevision: null });
    expect(await installationRow()).toBeUndefined();
  });

  it("records a complete App observation despite an intervening publication and failed retry", async () => {
    const remote = await pinAppRoute();
    await bindSeed();
    await keeper.query(
      "UPDATE account_integrations SET access_mode='selected_projects', access_revision=access_revision+1",
    );
    github.install(42, { repos: [{ ...A, id: 21 }] });
    const fetched = barrier();
    const release = barrier();
    const slow = syncInstallation(db(first), {
      installationId: 42,
      trigger: "refresh",
      github: github.deps,
      hooks: {
        afterFetch: async () => {
          fetched.release();
          await release.wait;
        },
      },
    });
    const refused = expect(slow).rejects.toMatchObject({ reason: "github" });
    try {
      await fetched.wait;
      github.install(42, { repos: [A, C] });
      await syncInstallation(db(second), {
        installationId: 42,
        trigger: "refresh",
        github: github.deps,
      });
      github.setIntercept((request) =>
        request.path === "/installation/repositories"
          ? new Response("{}", { status: 503 })
          : undefined,
      );
    } finally {
      release.release();
    }
    await refused;
    expect((await remote())?.repositoryConflictRevision).toEqual(expect.any(String));
    expect(await coverageIds()).toEqual([A.id, C.id]);
  });

  it("does not settle App observations from a replaced issuer generation", async () => {
    const remote = await pinAppRoute();
    await bindSeed();
    github.install(42, { repos: [{ ...A, id: 21 }] });
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "refresh",
        github: github.deps,
        hooks: {
          afterFetch: () => {
            vi.stubEnv("GITHUB_APP_ID", "41999");
            return Promise.resolve();
          },
        },
      }),
    ).rejects.toMatchObject({ reason: "conflict" });
    expect(await remote()).toMatchObject({ repositoryConflictRevision: null });
    expect(await coverageIds()).toEqual([A.id, B.id]);
  });

  it("publishes a matching pinned route without marking it", async () => {
    const remote = await pinAppRoute();
    await bindSeed();
    github.install(42, { repos: [A, C] });
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "refresh",
        github: github.deps,
      }),
    ).resolves.toMatchObject({ kind: "synced" });
    expect(await remote()).toMatchObject({ repositoryConflictRevision: null });
    expect(await coverageIds()).toEqual([A.id, C.id]);
  });

  it("releases a candidate filtered by concurrent detach before locking reconcile", async () => {
    await pinAppRoute();
    await bindSeed();
    await second.query("BEGIN");
    await second.query("UPDATE project_git_remotes SET state='retired', is_default=false");
    await third.query("BEGIN");
    await third.query("SELECT * FROM github_app_installation_reconciles FOR UPDATE");
    const sync = syncInstallation(db(first), {
      installationId: 42,
      trigger: "refresh",
      github: github.deps,
    });
    const settled = Promise.allSettled([sync]);
    try {
      await env.waitUntilBlockedBy([first], second);
      await second.query("COMMIT");
      await env.waitUntilBlockedBy([first], third);
      expect(
        await keeper.query("SELECT id FROM project_git_remotes FOR UPDATE NOWAIT"),
      ).toHaveLength(1);
    } finally {
      await second.query("ROLLBACK");
      await third.query("ROLLBACK");
      await settled;
    }
    expect(await sync).toMatchObject({ kind: "synced" });
  });

  const removeIssuer = "DELETE FROM instance_settings WHERE key='github_app'";
  const lookup = "/app/installations/42";
  const mandatoryCauses = () =>
    keeper.query(
      "SELECT work_kind, failure_count, episode, http_status, blocked_at IS NOT NULL AS blocked FROM external_failure_causes WHERE work_kind IN ('github_app_installation:getInstallation','github_app_installation:listRepositories') ORDER BY work_kind",
    );
  const metadata = () =>
    Response.json({
      id: FAKE_GITHUB_APP_CREDENTIALS.appId,
      slug: "unc-test",
      name: "unc",
      html_url: "https://github.com/apps/unc-test",
      owner: null,
      permissions: {},
      events: ["push"],
    });
  async function storedInstallation() {
    github.setIntercept(({ path }) => (path === "/app" ? metadata() : undefined));
    await bindSeed();
    vi.unstubAllEnvs();
    const app = FAKE_GITHUB_APP_CREDENTIALS;
    const value = {
      ...fakeStoredGithubApp("gh-user"),
      clientSecretCiphertext: encryptGithubAppSecret("clientSecret", app.clientSecret),
      privateKeyCiphertext: encryptGithubAppSecret("privateKey", app.privateKey),
    };
    const restore = () => db(keeper).insert(instanceSettings).values({ key: "github_app", value });
    await restore();
    github.deps.minter = new InAppForgeTokenMinter({
      db: db(first),
      fetch: github.fetch,
      apiOrigin: FAKE_GITHUB_API,
    });
    return restore;
  }

  async function inline(id: string, connection = db(first)) {
    const claim = await claimWebhookDelivery(db(keeper), incoming(id, lifecycle("added").sha));
    if (claim.kind !== "claimed") throw new Error("expected a claim");
    return processInstallationDelivery(connection, {
      claim,
      installationId: 42,
      event: "installation",
      github: github.deps,
    });
  }

  async function seedLookupFailure() {
    github.setIntercept(({ path }) =>
      path === lookup ? new Response("{}", { status: 503 }) : undefined,
    );
    expect(await inline("seed")).toBe("failed");
    expect(await mandatoryCauses()).toMatchObject([
      { failure_count: 1, episode: 0, http_status: 503 },
    ]);
    github.setIntercept(({ path }) => (path === "/app" ? metadata() : undefined));
  }

  async function scheduled(now = new Date(Date.now() + 300_000)) {
    const job = createGithubAppInstallationReconcileJob(db(first), { github: github.deps });
    const [item] = await job.claim(db(first), { limit: 1, now });
    if (!item) throw new Error("missing pending installation");
    const result = await job.run(item);
    return { result, complete: () => job.complete(item, result) };
  }

  it.each(["removal", "settlement"])("serializes mandatory denial (%s first)", async (winner) => {
    const restore = await storedInstallation();
    github.setIntercept(async ({ path }) => {
      if (path !== lookup) return undefined;
      await second.query("BEGIN");
      await second.query(
        "SELECT pg_advisory_xact_lock(hashtextextended('github_app_installation|42',0))",
      );
      if (winner === "removal") await second.query(removeIssuer);
      return new Response("{}", { status: 403 });
    });
    const attempt = inline("denied");
    const settled = Promise.allSettled([attempt]);
    let deletion: ReturnType<PostgresSession["query"]> | undefined;
    try {
      expect(await env.waitUntilBlocked(first, { operation: attempt })).toContain(second.pid);
      if (winner === "settlement") {
        deletion = third.query(removeIssuer);
        expect(await env.waitUntilBlocked(third, { operation: deletion })).toContain(first.pid);
      }
    } finally {
      await second.query("COMMIT");
      await settled;
      await deletion;
    }
    expect(await attempt).toBe("failed");
    if (winner === "settlement") {
      expect(await mandatoryCauses()).toMatchObject([{ blocked: true, http_status: 403 }]);
      return;
    }
    await restore();
    github.setIntercept(({ path }) => (path === "/app" ? metadata() : undefined));
    const before = installationFetches();
    expect(await inline("restored")).toBe("done");
    expect({
      causes: await mandatoryCauses(),
      requests: installationFetches() - before,
      health: (await installationRow())?.health_error,
    }).toEqual({ causes: [], requests: 1, health: null });
  });

  it("preserves a mandatory episode on scheduled issuer conflict", async () => {
    await storedInstallation();
    await seedLookupFailure();
    const before = await mandatoryCauses();
    github.setIntercept(async ({ path }) => {
      if (path !== "/app") return undefined;
      await keeper.query(removeIssuer);
      return metadata();
    });
    const attempt = await scheduled();
    await attempt.complete();
    expect(
      await keeper.query("SELECT retry_last_error FROM github_app_installation_reconciles"),
    ).toEqual([{ retry_last_error: "sync_conflict" }]);
    expect(await mandatoryCauses()).toEqual(before);
  });

  async function demand() {
    await keeper.query(
      "UPDATE github_app_installation_reconciles SET generation=generation+1, due_at=now()",
    );
  }

  it.each([
    ["record", "removal"],
    ["clear", "removal"],
    ["record", "settlement"],
    ["clear", "settlement"],
    ["record", "takeover"],
  ])("fences scheduled mandatory %s at completion (%s)", async (operation, winner) => {
    await storedInstallation();
    if (operation === "clear") await seedLookupFailure();
    else {
      await demand();
      github.setIntercept(({ path }) =>
        path === lookup ? new Response("{}", { status: 403 }) : undefined,
      );
    }
    const before = await mandatoryCauses();
    const sends = installationFetches();
    const attempt = await scheduled();
    expect(installationFetches() - sends).toBe(1);
    expect("retryable" in attempt.result).toBe(operation === "record");
    if (winner === "takeover") {
      await keeper.query("UPDATE github_app_installation_reconciles SET claim_token='replacement'");
      await attempt.complete();
      expect(await mandatoryCauses()).toEqual(before);
      expect(
        await keeper.query("SELECT claim_token FROM github_app_installation_reconciles"),
      ).toEqual([{ claim_token: "replacement" }]);
    } else if (winner === "removal") {
      await keeper.query(removeIssuer);
      await attempt.complete();
      expect(await mandatoryCauses()).toEqual(before);
      if (operation === "record")
        expect(
          await keeper.query(
            "SELECT retry_last_error, retry_gave_up_at, retry_first_failed_at, retry_attempts FROM github_app_installation_reconciles",
          ),
        ).toEqual([
          {
            retry_last_error: "sync_conflict",
            retry_gave_up_at: null,
            retry_first_failed_at: null,
            retry_attempts: 0,
          },
        ]);
    } else {
      await second.query("BEGIN");
      await second.query("SELECT id FROM account_integrations FOR UPDATE");
      const completion = attempt.complete();
      const settled = Promise.allSettled([completion]);
      let deletion: ReturnType<PostgresSession["query"]> | undefined;
      try {
        expect(await env.waitUntilBlocked(first, { operation: completion })).toContain(second.pid);
        await keeper.query(
          "SELECT installation_id FROM github_app_installation_reconciles FOR UPDATE NOWAIT",
        );
        deletion = third.query(removeIssuer);
        expect(await env.waitUntilBlocked(third, { operation: deletion })).toContain(first.pid);
      } finally {
        await second.query("ROLLBACK");
        await settled;
        await deletion;
      }
      await completion;
      expect(await mandatoryCauses()).toMatchObject([
        operation === "record"
          ? { blocked: true, http_status: 403 }
          : { failure_count: 0, episode: 1 },
      ]);
    }
  });

  it.each(["removal", "settlement"])(
    "fences inline mandatory clear after publication (%s first)",
    async (winner) => {
      await storedInstallation();
      await seedLookupFailure();
      const before = await mandatoryCauses();
      const publication = gateBeforeCommit(first, [], "kind");
      const attempt = inline("clear", publication.db);
      const settled = Promise.allSettled([attempt]);
      let deletion: ReturnType<PostgresSession["query"]> | undefined;
      try {
        await Promise.race([
          publication.entered,
          attempt.then(() => {
            throw new Error("publication skipped");
          }),
        ]);
        if (winner === "settlement") {
          await second.query("BEGIN");
          await second.query("SELECT id FROM external_failure_causes FOR UPDATE");
          publication.release();
          expect(await env.waitUntilBlocked(first, { operation: attempt })).toContain(second.pid);
        }
        deletion = third.query(removeIssuer);
        expect(await env.waitUntilBlocked(third, { operation: deletion })).toContain(first.pid);
      } finally {
        publication.release();
        await second.query("ROLLBACK");
        await deletion;
        await settled;
      }
      expect(await attempt).toBe("done");
      expect(await mandatoryCauses()).toMatchObject(
        winner === "removal" ? before : [{ failure_count: 0, episode: 1 }],
      );
    },
  );

  it("rearms missing issuer without exhausting pending reconciliation", async () => {
    const restore = await storedInstallation();
    await demand();
    await keeper.query(removeIssuer);
    const start = Date.now() + 1000;
    const sends = installationFetches();
    for (const now of [start, start + 25 * 3600000]) {
      const attempt = await scheduled(new Date(now));
      await attempt.complete();
      expect(
        await keeper.query(
          "SELECT retry_attempts, retry_first_failed_at, retry_gave_up_at, retry_last_error, due_at FROM github_app_installation_reconciles",
        ),
      ).toEqual([
        {
          retry_attempts: 0,
          retry_first_failed_at: null,
          retry_gave_up_at: null,
          retry_last_error: "sync_conflict",
          due_at: new Date(now + 60000),
        },
      ]);
    }
    expect(installationFetches()).toBe(sends);
    await restore();
    const retry = await scheduled(new Date(start + 26 * 3600000));
    await retry.complete();
    expect(installationFetches()).toBe(sends + 1);
    expect((await installationRow())?.health_error).toBeNull();
  });

  it.each(["once", "exhausted"])(
    "closes scheduled coverage before charging a denial when the outbox fails (%s)",
    async (failure) => {
      await storedInstallation();
      await demand();
      await keeper.query(`
        CREATE SEQUENCE close_attempts;
        CREATE FUNCTION abort_closure() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
          IF nextval('close_attempts') = 1 OR TG_ARGV[0] = 'exhausted' THEN
            RAISE serialization_failure;
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER abort_closure BEFORE INSERT ON integration_change_events
          FOR EACH ROW WHEN (NEW.kind = 'sync_failed')
          EXECUTE FUNCTION abort_closure('${failure}');
      `);
      github.setIntercept(({ path }) =>
        path === lookup ? new Response("{}", { status: 403 }) : undefined,
      );
      const failures = () =>
        keeper.query("SELECT kind FROM integration_change_events WHERE kind='sync_failed'");
      const sends = installationFetches();
      const job = createGithubAppInstallationReconcileJob(db(first), { github: github.deps });
      const [item] = await job.claim(db(first), { limit: 1 });
      if (!item) throw new Error("missing pending installation");
      await executeDueWorkItem(job, item);
      expect(installationFetches() - sends).toBe(1);
      if (failure === "once") {
        expect(await keeper.query("SELECT last_value::int FROM close_attempts")).toEqual([
          { last_value: 2 },
        ]);
        expect((await installationRow())?.health_error).toBe("sync_failed");
        expect(await failures()).toEqual([{ kind: "sync_failed" }]);
        expect(await mandatoryCauses()).toMatchObject([
          {
            work_kind: "github_app_installation:getInstallation",
            failure_count: 1,
            blocked: true,
            http_status: 403,
          },
        ]);
        expect(
          await keeper.query(
            "SELECT due_at, retry_gave_up_at IS NOT NULL AS parked FROM github_app_installation_reconciles",
          ),
        ).toEqual([{ due_at: null, parked: true }]);
        return;
      }

      expect(await keeper.query("SELECT last_value > 1 AS retried FROM close_attempts")).toEqual([
        { retried: true },
      ]);
      expect(await mandatoryCauses()).toEqual([]);
      expect(await failures()).toEqual([]);
      expect(
        await keeper.query(
          "SELECT claim_token, retry_gave_up_at, retry_attempts, retry_first_failed_at, due_at IS NOT NULL AS armed FROM github_app_installation_reconciles",
        ),
      ).toEqual([
        {
          claim_token: null,
          retry_gave_up_at: null,
          retry_attempts: 0,
          retry_first_failed_at: null,
          armed: true,
        },
      ]);
      await keeper.query("DROP TRIGGER abort_closure ON integration_change_events");
      github.setIntercept(({ path }) => (path === "/app" ? metadata() : undefined));
      github.install(42, { repos: [C] });
      const recovery = await scheduled();
      await recovery.complete();
      expect(installationFetches() - sends).toBe(2);
      expect(await coverageIds()).toEqual([C.id]);
      expect((await installationRow())?.health_error).toBeNull();
      expect(await mandatoryCauses()).toEqual([]);
    },
  );

  it.each(["inline", "scheduled", "metadata"])(
    "retries %s settlement with one provider send",
    async (mode) => {
      await storedInstallation();
      await keeper.query(`
      CREATE SEQUENCE fail_once;
      CREATE FUNCTION retry_once() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('fail_once')=1 THEN RAISE serialization_failure; END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER retry_once BEFORE INSERT ON external_failure_causes FOR EACH ROW EXECUTE FUNCTION retry_once();
    `);
      const path = mode === "metadata" ? "/app" : lookup;
      const sends = () => github.requests.filter((request) => request.path === path).length;
      const before = sends();
      github.setIntercept((request) =>
        request.path === path ? new Response("{}", { status: 503 }) : undefined,
      );
      if (mode === "scheduled") {
        await demand();
        await (await scheduled()).complete();
      } else expect(await inline("retry")).toBe(mode === "metadata" ? "done" : "failed");
      expect(sends() - before).toBe(1);
      expect(await keeper.query("SELECT last_value::int FROM fail_once")).toEqual([
        { last_value: 2 },
      ]);
      expect(await keeper.query("SELECT failure_count FROM external_failure_causes")).toEqual([
        { failure_count: 1 },
      ]);
    },
  );

  it.each(["partial", "held"])(
    "keeps authoritative mandatory evidence on %s fetch",
    async (mode) => {
      await storedInstallation();
      await seedLookupFailure();
      let lists = 0;
      github.setIntercept(async ({ path }) => {
        if (path === "/app") return metadata();
        if (path !== "/installation/repositories") return undefined;
        lists++;
        if (mode === "partial" || lists === 2) return new Response("{}", { status: 503 });
        await keeper.query("UPDATE account_integrations SET config=config-'capabilities'");
        return undefined;
      });
      expect(await inline("list")).toBe(mode === "partial" ? "failed" : "done");
      expect(lists).toBe(mode === "partial" ? 1 : 2);
      expect(await mandatoryCauses()).toMatchObject([
        { failure_count: 0, episode: 1 },
        ...(mode === "partial"
          ? [{ work_kind: "github_app_installation:listRepositories", failure_count: 1 }]
          : []),
      ]);
    },
  );

  it.each([
    ["record", "removal"],
    ["clear", "removal"],
    ["record", "settlement"],
    ["clear", "settlement"],
  ] as const)(
    "serializes metadata %s with issuer deletion (%s first)",
    async (operation, winner) => {
      await bindSeed();
      vi.unstubAllEnvs();
      const app = FAKE_GITHUB_APP_CREDENTIALS;
      await db(keeper)
        .insert(instanceSettings)
        .values({
          key: "github_app",
          value: {
            ...fakeStoredGithubApp("gh-user"),
            clientSecretCiphertext: encryptGithubAppSecret("clientSecret", app.clientSecret),
            privateKeyCiphertext: encryptGithubAppSecret("privateKey", app.privateKey),
          },
        });
      const githubDeps = {
        ...github.deps,
        minter: new InAppForgeTokenMinter({
          db: db(first),
          fetch: github.fetch,
          apiOrigin: FAKE_GITHUB_API,
        }),
      };
      let deletion: ReturnType<PostgresSession["query"]> | undefined;
      const sync = () =>
        syncInstallation(db(first), {
          installationId: 42,
          trigger: "lifecycle",
          github: githubDeps,
          // Order the separate coverage publication after the queued deletion commits.
          hooks: {
            afterFetch: async () => {
              await deletion;
            },
          },
        });
      const causes = () =>
        keeper.query(
          "SELECT failure_count, http_status, blocked_at IS NOT NULL AS blocked FROM external_failure_causes WHERE work_kind='github_app_installation:getApp'",
        );
      if (operation === "clear") {
        // A transient failure leaves the next metadata read eligible to clear it.
        github.setIntercept(({ path }) =>
          path === "/app" ? new Response("{}", { status: 503 }) : undefined,
        );
        expect(await sync()).toMatchObject({ kind: "synced" });
        expect(await causes()).toEqual([{ failure_count: 1, http_status: 503, blocked: false }]);
      }
      const before = await causes();
      const remove = "DELETE FROM instance_settings WHERE key='github_app'";
      github.install(42, { repos: [C] });
      github.setIntercept(async ({ path }) => {
        if (path !== "/app") return undefined;
        // Park the mutation after admission and credential loading, while the response is in flight.
        await second.query("BEGIN");
        await second.query(
          winner === "removal"
            ? remove
            : operation === "record"
              ? "SELECT id FROM account_integrations FOR UPDATE"
              : "SELECT id FROM external_failure_causes FOR UPDATE",
        );
        return operation === "record"
          ? new Response("{}", { status: 403 })
          : Response.json({
              id: app.appId,
              slug: app.slug,
              name: "unc",
              html_url: "https://github.com/apps/unc-test",
              owner: null,
              permissions: {},
              events: ["push"],
            });
      });
      const attempt = sync();
      const settled = Promise.allSettled([attempt]);
      try {
        expect(await env.waitUntilBlocked(first, { operation: attempt })).toContain(second.pid);
        const [activity] = await keeper.query<{ query: string }>(
          "SELECT query FROM pg_stat_activity WHERE pid=$1",
          [first.pid],
        );
        const waitingQuery = activity?.query.replace(/\s+/g, " ");
        if (winner === "removal") {
          expect(waitingQuery).toMatch(/instance_settings.*for share/i);
          await second.query("COMMIT");
        } else {
          expect(waitingQuery).toMatch(
            operation === "record"
              ? /account_integrations.*for key share/i
              : /external_failure_causes.*for update/i,
          );
          deletion = third.query(remove);
          expect(await env.waitUntilBlocked(third, { operation: deletion })).toContain(first.pid);
          expect(await causes()).toEqual(before);
        }
      } finally {
        await second.query("ROLLBACK");
        await deletion;
        await settled;
      }
      await expect(attempt).rejects.toMatchObject({ reason: "conflict" });
      expect(await coverageIds()).toEqual([A.id, B.id]);
      if (winner === "removal") expect(await causes()).toEqual(before);
      else if (operation === "record")
        expect(await causes()).toEqual([{ failure_count: 1, http_status: 403, blocked: true }]);
      else expect(await causes()).toMatchObject([{ failure_count: 0, blocked: false }]);
    },
  );

  it("retains the veto but refuses publication after stored issuer removal", async () => {
    vi.unstubAllEnvs();
    await db(keeper)
      .insert(instanceSettings)
      .values({
        key: "github_app",
        value: fakeStoredGithubApp("gh-user"),
      });
    const remote = await pinAppRoute();
    await bindSeed();
    github.install(42, { repos: [{ ...A, id: 21 }] });
    const before = installationFetches();
    const sequence = () =>
      keeper.query("SELECT reconcile_seq FROM github_app_installation_reconciles");
    const prior = await sequence();
    const remove = vi.fn(async () => {
      expect((await remote())?.repositoryConflictRevision).toEqual(expect.any(String));
      await second.query("DELETE FROM instance_settings WHERE key='github_app'");
    });
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "lifecycle",
        github: github.deps,
        hooks: { afterSettlement: remove },
      }),
    ).rejects.toMatchObject({ reason: "conflict" });
    expect(remove).toHaveBeenCalledOnce();
    expect((await remote())?.repositoryConflictRevision).toEqual(expect.any(String));
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect(await sequence()).toEqual(prior);
    expect(installationFetches() - before).toBe(1);
  });

  it.each([false, true])(
    "rechecks held coverage after diagnostic refetch fails (revoked=%s)",
    async (revoked) => {
      await bindSeed();
      github.install(42, { repos: [C] });
      const before = installationFetches();
      const sync = syncInstallation(db(first), {
        installationId: 42,
        trigger: "refresh",
        github: github.deps,
        hooks: {
          afterFetch: async () => {
            await second.query("UPDATE account_integrations SET config = config - 'capabilities'");
            github.setIntercept((request) => {
              if (request.path !== "/app/installations/42") return undefined;
              if (revoked) vi.unstubAllEnvs();
              return new Response("{}", { status: 503 });
            });
          },
        },
      });
      if (revoked) await expect(sync).rejects.toMatchObject({ reason: "conflict" });
      else await expect(sync).resolves.toMatchObject({ kind: "synced" });
      expect(installationFetches() - before).toBe(2);
      expect(await coverageIds()).toEqual(revoked ? [A.id, B.id] : [C.id]);
    },
  );

  it("treats a removed account as a stale suspended fetch and reconciles without an issuer", async () => {
    await bindSeed();
    github.install(42, { suspendedAt: new Date().toISOString() });
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "refresh",
        github: github.deps,
        hooks: {
          afterFetch: async () => {
            await second.query("DELETE FROM accounts WHERE id='gh-account'");
            vi.unstubAllEnvs();
          },
        },
      }),
    ).resolves.toEqual({ kind: "no_row" });
    await expect(
      syncInstallation(db(first), {
        installationId: 42,
        trigger: "lifecycle",
        github: github.deps,
      }),
    ).resolves.toEqual({ kind: "no_row" });
  });

  beforeEach(async () => {
    stubFakeGithubAppEnv(vi.stubEnv);
    env = await createPostgresTestEnv({ label: "github_app_webhook", schema: { kind: "app" } });
    keeper = await env.session("seed and reads");
    first = await env.session("first actor");
    second = await env.session("second actor");
    third = await env.session("third actor");
    await keeper.query(`
      INSERT INTO users (id,name,email,email_verified) VALUES ('gh-user','GH User','gh@example.test',true);
      INSERT INTO accounts (id,slug,created_at) VALUES ('gh-account','gh-account',now());
      INSERT INTO members (id,user_id,organization_id,role,created_at)
        VALUES ('gh-member','gh-user','gh-account','owner',now());
    `);
    github = createFakeGithubApp();
    github.install(42, { login: "acme", repos: [A, B] });
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  }, 180_000);

  afterEach(async () => {
    for (const stop of unregister) stop();
    unregister = [];
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await env.destroy();
  });

  async function seedTargetFence() {
    await bindSeed();
    await keeper.query(`INSERT INTO projects (id,slug,account_id,repo_url,default_branch,git_provider,forge_repo_id)
      SELECT id,id,'gh-account','https://github.com/acme/api','main','github','7'
      FROM unnest(ARRAY['a-sibling','b-target']) AS id`);
    const [fence] = await keeper.query<CoverageFence>(
      `UPDATE account_integrations SET access_mode='selected_projects', access_revision=access_revision+1
       WHERE provider='github_app' RETURNING id AS "integrationId", access_revision AS "accessRevision", lifecycle_revision AS "lifecycleRevision"`,
    );
    if (!fence) throw new Error("missing installation");
    await keeper.query(
      `INSERT INTO account_integration_projects (account_id,account_integration_id,project_id)
      SELECT account_id,$1,id FROM projects WHERE account_id='gh-account'`,
      [fence.integrationId],
    );
    return fence;
  }

  async function freeze(projectId: string, repo = A) {
    const authority = await forgeAuthority.freezeForgeConnection(keeper.db, {
      accountId: "gh-account",
      projectId,
      provider: "github",
      repository: {
        host: "github.com",
        id: String(repo.id),
        fullPath: repo.fullName,
        url: `https://github.com/${repo.fullName}`,
      },
    });
    if (!authority) throw new Error(`Missing Forge authority for ${projectId}`);
    return authority;
  }

  async function recordStateRevalidation(authorities: ForgeFrozenAuthority[]) {
    const observed = instrumentPostgresPool(first.db.$client);
    observed.start();
    try {
      const locked = await first.db.transaction((tx) => lockForgeStateAuthorities(tx, authorities));
      const prefix = observed.queries.findIndex(
        (q) => q.sql.includes('from "projects"') && /for no key update$/i.test(q.sql),
      );
      expect(prefix).toBeGreaterThanOrEqual(0);
      expect(observed.queries[prefix]?.sql).not.toContain("ranked");
      return {
        ids: locked.map((row) => row.id),
        statements: observed.queries.slice(prefix + 1).filter((q) => q.kind === "statement"),
      };
    } finally {
      observed.restore();
    }
  }

  it("resolves every held state project once, including beside a stale PAT authority", async () => {
    const fence = await seedTargetFence();
    const installation = await freeze("a-sibling");
    expect(installation.config.via).toBe("installation");
    await keeper.query(`INSERT INTO projects (id,slug,account_id,repo_url,default_branch,git_provider,forge_repo_id)
      VALUES ('c-pat','c-pat','gh-account','https://github.com/acme/api','main','github','7')`);
    await provisionTestAccountKeys(keeper.db, "gh-account");
    await seedProjectGitToken(keeper.db, { accountId: "gh-account", projectId: "c-pat" });
    const pat = await freeze("c-pat");
    expect(pat.config.via).toBe("pat");

    const check = async (authorities: ForgeFrozenAuthority[], ids: string[], secrets: number) => {
      const result = await recordStateRevalidation(authorities);
      expect(result.ids).toEqual(ids);
      expect(result.statements).toHaveLength(secrets + 1);
      expect(
        result.statements
          .slice(0, -1)
          .every((q) => q.sql.includes('from "secrets"') && q.sql.endsWith("for share")),
      ).toBe(true);
      expect(result.statements.at(-1)?.sql).toContain("SELECT tg.idx");
    };
    await check([installation], ["a-sibling", "b-target"], 0);
    await check([pat], ["c-pat"], 1);
    await check([installation, pat, pat], ["a-sibling", "b-target", "c-pat"], 1);
    await check([{ ...installation, lifecycleRevision: -1 }, pat], ["c-pat"], 1);
    await check([installation, { ...pat, secretUpdatedAt: null }], ["a-sibling", "b-target"], 0);
    await keeper.query(
      "DELETE FROM account_integration_projects WHERE account_integration_id=$1 AND project_id='b-target'",
      [fence.integrationId],
    );
    await check([installation], ["a-sibling"], 0);
    await keeper.query("UPDATE projects SET forge_repo_id='999' WHERE id='c-pat'");
    await check([installation, pat], ["a-sibling"], 0);
  });

  it("admits webhook transport without ranking the ownership row, but refuses checkout-blocked state work", async () => {
    const fence = await seedTargetFence();
    const authority = await freeze("b-target");
    await keeper.query(`INSERT INTO project_branch_rules
      (project_id,repo_url,git_provider,branch,requires_signed_commits,checked_at)
      SELECT id,repo_url,git_provider,default_branch,true,now() FROM projects WHERE id='b-target'`);
    const observed = instrumentPostgresPool(first.db.$client);
    observed.start();
    try {
      expect((await webhookIngest.ingestProjectWebhook(first.db, ciInput(fence))).outcome).toBe(
        "done",
      );
      const lock = observed.queries.find((q) =>
        q.sql.includes('order by "projects"."id" asc for share'),
      );
      expect(lock).toBeDefined();
      expect(lock?.sql).not.toContain("ranked");
    } finally {
      observed.restore();
    }
    expect((await recordStateRevalidation([authority])).ids).toEqual(["a-sibling"]);
  });

  it("observes an unrelated installation's coverage change at the batch connection read", async () => {
    await seedTargetFence();
    await keeper.query(`UPDATE projects SET repo_url='https://github.com/acme/web', forge_repo_id='8'
      WHERE id='b-target'`);
    const a = await freeze("a-sibling");
    const b = await freeze("b-target", B);
    await keeper.query(`INSERT INTO account_integrations
      (id,account_id,provider,external_id,display_name,access_mode,config,coverage)
      SELECT 'other-app',account_id,provider,'43','Other installation','all_projects',config,'[]'::jsonb
      FROM account_integrations WHERE external_id='42'`);
    const initial = await recordStateRevalidation([a, b]);
    expect(initial.ids).toEqual(["a-sibling", "b-target"]);
    expect(initial.statements).toHaveLength(1);
    const resolve = connections.resolveProjectConnections;
    let changed = false;
    const observe = vi
      .spyOn(connections, "resolveProjectConnections")
      .mockImplementationOnce(async (tx, projects) => {
        expect(projects.map((project) => project.id)).toEqual(["a-sibling", "b-target"]);
        await second.query(
          "UPDATE account_integrations SET coverage=$1::jsonb WHERE id='other-app'",
          [JSON.stringify([{ repoId: "8", fullName: "acme/web", key: "acme/web" }])],
        );
        changed = true;
        return resolve(tx, projects);
      });
    try {
      expect((await recordStateRevalidation([a, b])).ids).toEqual(["a-sibling"]);
      expect(changed).toBe(true);
    } finally {
      observe.mockRestore();
    }
  });

  function ciInput(
    fence: CoverageFence,
    checkRunId = 201,
  ): webhookIngest.ProjectWebhookIngestInput {
    const payload = githubWebhookPayload("check_run", { checkRunId });
    return {
      project: {
        id: "b-target",
        accountId: "gh-account",
        repoUrl: "https://github.com/acme/api",
        gitProvider: "github",
        forgeRepoId: "7",
        candidateRepoId: "7",
      },
      route: "app",
      event: "check_run",
      deliveryId: `ci-${String(checkRunId)}`,
      payload,
      payloadHash: signed(payload).sha,
      fence,
    };
  }

  const storedFacts = () =>
    env.readCommitted<{ occurrence_id: string }>(
      "SELECT occurrence_id FROM integration_inbox WHERE event_class='provider_state_fact' ORDER BY occurrence_id",
    );

  it("admits independent CI facts beside a runtime-owned project reader but fences project edits", async () => {
    const fence = await seedTargetFence();
    await keeper.query(`INSERT INTO runtimes (id,account_id,name,api_key_hash,status)
      VALUES ('rt','gh-account','rt','hash','offline')`);
    await second.query("SET lock_timeout='2s'");
    const gate = gateBeforeCommit(first, [], "outcome");
    const parked = webhookIngest.ingestProjectWebhook(gate.db, ciInput(fence));
    const observed = Promise.allSettled([parked]);
    try {
      await Promise.race([gate.entered, parked]);
      expect(
        (await webhookIngest.ingestProjectWebhook(second.db, ciInput(fence, 202))).outcome,
      ).toBe("done");
      expect(await storedFacts()).toHaveLength(1);
      await second.query("BEGIN");
      try {
        expect(await second.query("SELECT id FROM runtimes WHERE id='rt' FOR SHARE")).toHaveLength(
          1,
        );
        expect(
          await second.query("SELECT id FROM projects WHERE id='b-target' FOR SHARE NOWAIT"),
        ).toHaveLength(1);
      } finally {
        await second.query("ROLLBACK");
      }
      const edit = third.query("UPDATE projects SET default_branch='next' WHERE id='b-target'");
      const drained = Promise.allSettled([edit]);
      try {
        expect(await env.waitUntilBlocked(third, { operation: edit })).toContain(first.pid);
      } finally {
        gate.release();
        await drained;
      }
      await edit;
      expect((await parked).outcome).toBe("done");
      expect(new Set((await storedFacts()).map((row) => row.occurrence_id)).size).toBe(2);
    } finally {
      gate.release();
      await observed;
    }
  });

  it.each(["project", "grant"] as const)(
    "admits the target CI fact while only its sibling %s is write-locked",
    async (row) => {
      const fence = await seedTargetFence();
      await first.query("BEGIN");
      try {
        await first.query(
          row === "project"
            ? "SELECT id FROM projects WHERE id='a-sibling' FOR NO KEY UPDATE"
            : "SELECT project_id FROM account_integration_projects WHERE project_id='a-sibling' FOR UPDATE",
        );
        await second.query("SET lock_timeout='2s'");
        expect((await webhookIngest.ingestProjectWebhook(second.db, ciInput(fence))).outcome).toBe(
          "done",
        );
        expect(await storedFacts()).toHaveLength(1);
      } finally {
        await first.query("ROLLBACK");
      }
    },
  );

  it("queues on a revoked target grant and rejects the stale CI fact", async () => {
    const fence = await seedTargetFence();
    await first.query("BEGIN");
    await first.query("DELETE FROM account_integration_projects WHERE project_id='b-target'");
    const ingest = webhookIngest.ingestProjectWebhook(second.db, ciInput(fence));
    const drained = Promise.allSettled([ingest]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: ingest })).toContain(first.pid);
    } finally {
      await first.query("COMMIT");
      await drained;
    }
    expect((await ingest).outcome).toBe("rejected");
    expect(await storedFacts()).toHaveLength(0);
  });

  it("rediscovers the full sorted batch when a lower-ID sibling attaches during comment admission", async () => {
    const input = {
      ...ciInput(await seedTargetFence()),
      event: "issue_comment",
      payload: forgeGithubComment(),
      appSlug: "unc",
    };
    await keeper.query(
      "UPDATE projects SET forge_repo_id='9', repo_url='https://github.com/acme/docs' WHERE id='a-sibling'",
    );
    const prepare = vi.spyOn(forgeIngress, "prepareForgeIngress");
    await first.query("BEGIN");
    await first.query("SELECT id FROM projects WHERE id='b-target' FOR NO KEY UPDATE");
    const ingest = webhookIngest.ingestProjectWebhook(second.db, input);
    const drained = Promise.allSettled([ingest]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: ingest })).toContain(first.pid);
      await keeper.query(
        "UPDATE projects SET forge_repo_id='7', repo_url='https://github.com/acme/api' WHERE id='a-sibling'",
      );
    } finally {
      await first.query("ROLLBACK");
      await drained;
    }
    expect((await ingest).outcome).toBe("done");
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(await env.readCommitted("SELECT id FROM integration_inbox")).toHaveLength(1);
  });

  it("prelocks a repointed canonical comment owner before the HTTP target", async () => {
    const input = {
      ...ciInput(await seedTargetFence()),
      event: "issue_comment",
      payload: forgeGithubComment(),
      appSlug: "unc",
    };
    // Only the sibling is bound when the comment first selects its destination.
    await keeper.query(
      "UPDATE projects SET repo_url='https://github.com/acme/docs',forge_repo_id='9' WHERE id='b-target'",
    );
    const original = { ...input, project: { ...input.project, id: "a-sibling" } };
    expect((await webhookIngest.ingestProjectWebhook(first.db, original)).outcome).toBe("done");
    expect(
      await env.readCommitted("SELECT create_project_id FROM integration_inbox_deliveries"),
    ).toEqual([{ create_project_id: "a-sibling" }]);
    await keeper.query(
      "UPDATE projects SET repo_url='https://github.com/acme/api',forge_repo_id='7' WHERE id='b-target'",
    );
    await keeper.query(
      "UPDATE projects SET repo_url='https://github.com/acme/docs',forge_repo_id='9' WHERE id='a-sibling'",
    );
    const edit = {
      ...input,
      payload: { ...forgeGithubComment("edited body"), action: "edited" },
      deliveryId: "edited-comment",
    };
    await first.query("BEGIN");
    await first.query("SELECT id FROM projects WHERE id='a-sibling' FOR NO KEY UPDATE");
    const ingest = webhookIngest.ingestProjectWebhook(second.db, edit);
    const drained = Promise.allSettled([ingest]);
    try {
      expect(await env.waitUntilBlocked(second, { operation: ingest })).toContain(first.pid);
      expect(
        await third.query("SELECT id FROM projects WHERE id='b-target' FOR NO KEY UPDATE NOWAIT"),
      ).toHaveLength(1);
    } finally {
      await first.query("ROLLBACK");
      await drained;
    }
    expect((await ingest).outcome).toBe("done");
    expect(
      await env.readCommitted("SELECT create_project_id FROM integration_inbox_deliveries"),
    ).toEqual([{ create_project_id: "a-sibling" }, { create_project_id: "a-sibling" }]);
  });

  it.each(["ambiguous", "repoint"] as const)(
    "revalidates project URL facts with an eligible sibling when target becomes %s",
    async (change) => {
      const repoUrl = "https://gitlab.test/acme/api";
      await keeper.query(
        `INSERT INTO projects (id,slug,account_id,repo_url,default_branch,git_provider,forge_repo_id)
      SELECT id,id,'gh-account',$1,'main','gitlab','7' FROM unnest(ARRAY['a-sibling','b-target']) AS id`,
        [repoUrl],
      );
      const bot = {
        accountId: "gh-account",
        host: "gitlab.test",
        memberships: [{ kind: "group" as const, path: "acme", accessLevel: 30 }],
      };
      await provisionTestAccountKeys(keeper.db, "gh-account");
      await seedGitlabBot(keeper.db, bot);
      const input: webhookIngest.ProjectWebhookIngestInput = {
        project: {
          id: "b-target",
          accountId: "gh-account",
          gitProvider: "gitlab",
          repoUrl,
          forgeRepoId: "7",
        },
        route: "project",
        event: "Pipeline Hook",
        payload: gitlabWebhookPayload("Pipeline Hook"),
        deliveryId: "pipeline",
        payloadHash: "a".repeat(64),
      };
      const forge = await forgeIngress.prepareForgeIngress(first.db, input);
      expect(forge.occurrences).toHaveLength(1);
      if (change === "ambiguous") {
        await seedGitlabBot(keeper.db, { ...bot, botUserId: "902", grants: ["b-target"] });
        expect((await forgeIngress.prepareForgeIngress(first.db, input)).authority).toBeNull();
      } else
        await keeper.query(
          "UPDATE projects SET forge_repo_id='9', repo_url='https://gitlab.test/acme/docs' WHERE id='b-target'",
        );
      expect(
        (
          await first.db.transaction((tx) =>
            webhookIngest.ingestInTransaction(tx, input, { forge }),
          )
        ).outcome,
      ).toBe(change === "ambiguous" ? "done" : "rejected");
      expect(await storedFacts()).toHaveLength(change === "ambiguous" ? 1 : 0);
    },
  );

  it.each(["revoke", "repoint"] as const)(
    "revalidates App fan-out after %s commits between selection and ingest",
    async (change) => {
      await bindSeed();
      await keeper.query(`INSERT INTO projects (id,slug,account_id,repo_url,default_branch,git_provider,forge_repo_id)
      VALUES ('fanout-project','fanout-project','gh-account','https://github.com/acme/api','main','github','7')`);
      const selected = barrier();
      const release = barrier();
      const ingest = webhookIngest.ingestProjectWebhook;
      vi.spyOn(webhookIngest, "ingestProjectWebhook").mockImplementation(
        async (connection, input) => {
          selected.release();
          await release.wait;
          return ingest(connection, input);
        },
      );
      const request = deliver(first, signed(githubWebhookPayload("pull_request")), {
        event: "pull_request",
        id: `fanout-${change}`,
      });
      const observed = Promise.allSettled([request]);
      try {
        await selected.wait;
        if (change === "revoke") {
          await second.query(
            `UPDATE account_integrations SET access_mode = 'selected_projects', access_revision = access_revision + 1 WHERE provider = 'github_app'`,
          );
        } else {
          await second.query(
            `UPDATE projects SET repo_url = 'https://github.com/acme/docs', forge_repo_id = '9' WHERE id = 'fanout-project'`,
          );
        }
        release.release();
        expect((await request).status).toBe(200);
        expect(await env.readCommitted("SELECT * FROM pr_reconciles")).toEqual([]);
        expect(
          await env.readCommitted(
            `SELECT * FROM integration_subjects WHERE connection_key = 'project:fanout-project'`,
          ),
        ).toEqual([]);
        expect(
          await env.readCommitted(
            `SELECT scope, status FROM webhook_deliveries WHERE delivery_id = $1 ORDER BY scope`,
            [`fanout-${change}`],
          ),
        ).toEqual([{ scope: "installation", status: "done" }]);
        expect(await env.readCommitted("SELECT id FROM integration_inbox")).toEqual([]);
        expect(await env.readCommitted("SELECT id FROM integration_inbox_deliveries")).toEqual([]);
      } finally {
        release.release();
        await observed;
      }
    },
  );

  it("runs at most four project ingests at once", async () => {
    await bindSeed();
    await keeper.query(`INSERT INTO projects (id,slug,account_id,repo_url,default_branch,git_provider,forge_repo_id)
      SELECT 'fanout-' || n, 'fanout-' || n, 'gh-account', 'https://github.com/acme/api', 'main', 'github', '7' FROM generate_series(1,6) n`);
    const full = barrier();
    const release = barrier();
    const ingest = webhookIngest.ingestProjectWebhook;
    let active = 0;
    let maximum = 0;
    const calls = vi
      .spyOn(webhookIngest, "ingestProjectWebhook")
      .mockImplementation(async (connection, input) => {
        active += 1;
        maximum = Math.max(maximum, active);
        if (active === 4) full.release();
        await release.wait;
        try {
          return await ingest(connection, input);
        } finally {
          active -= 1;
        }
      });
    const request = deliver(first, signed(githubWebhookPayload("pull_request")), {
      event: "pull_request",
      id: "fanout-four",
    });
    const observed = Promise.allSettled([request]);
    try {
      await full.wait;
      expect(calls).toHaveBeenCalledTimes(4);
      release.release();
      expect((await request).status).toBe(200);
      expect(calls).toHaveBeenCalledTimes(6);
      expect(maximum).toBe(4);
      // Transport only admits normalized facts. Run the real fact processor before
      // checking the authoritative reconciliation demand.
      const facts = await env.readCommitted<{
        id: string;
        inbox_id: string;
        receipt_id: string;
      }>(
        `SELECT delivery.id, inbox.id AS inbox_id, delivery.receipt_id
       FROM integration_inbox_deliveries delivery
       JOIN integration_inbox inbox ON inbox.id = delivery.inbox_id
       WHERE inbox.event_class = 'provider_state_fact'
       ORDER BY inbox.connection_key`,
      );
      expect(facts).toHaveLength(1);
      const [fact] = facts;
      if (!fact) throw new Error("Missing admitted state fact");
      await processIntegrationDelivery(keeper.db, fact.id);
      expect(
        await env.readCommitted(
          "SELECT event_class, decision, reason FROM integration_receipts WHERE id = $1",
          [fact.receipt_id],
        ),
      ).toEqual([
        { event_class: "provider_state_fact", decision: "action", reason: "state_fact_recorded" },
      ]);
      expect(await env.readCommitted("SELECT id FROM integration_inbox_deliveries")).toEqual([]);
      expect(
        await env.readCommitted("SELECT id FROM integration_inbox WHERE id = $1", [fact.inbox_id]),
      ).toEqual([]);
      expect(
        await env.readCommitted(
          "SELECT project_id, generation::integer AS generation FROM pr_reconciles ORDER BY project_id",
        ),
      ).toEqual(
        Array.from({ length: 6 }, (_, i) => ({
          project_id: `fanout-${String(i + 1)}`,
          generation: 1,
        })),
      );
      expect(
        await env.readCommitted(
          `SELECT count(*)::int AS n FROM webhook_deliveries WHERE scope = 'project' AND status = 'done'`,
        ),
      ).toEqual([{ n: 0 }]);
      expect(
        await env.readCommitted(
          "SELECT scope, status FROM webhook_deliveries WHERE delivery_id = 'fanout-four'",
        ),
      ).toEqual([{ scope: "installation", status: "done" }]);
    } finally {
      release.release();
      await observed;
    }
  });

  // https://docs.gitlab.com/user/project/integrations/webhooks/#delivery-headers
  it("rejects a conflicting project body after waiting for the original receipt commit", async () => {
    await keeper.query(`INSERT INTO projects (id,slug,account_id,repo_url,default_branch,git_provider)
      VALUES ('collision-project','collision-project','gh-account','https://gitlab.com/acme/api','main','gitlab')`);
    const original: IncomingWebhookDelivery = {
      scope: "project",
      projectId: "collision-project",
      installationId: null,
      deliveryId: "message-42",
      bodySha256: "a".repeat(64),
      event: "Push Hook",
      action: null,
    };
    const gated = gateBeforeCommit(first);
    const winner = claimWebhookDelivery(gated.db, original);
    await gated.entered;
    const loser = claimWebhookDelivery(db(second), { ...original, bodySha256: "b".repeat(64) });
    const rejected = expect(loser).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    await env.waitUntilBlocked(second);
    gated.release();
    const claimed = await winner;
    expect(claimed.kind).toBe("claimed");
    if (claimed.kind !== "claimed") throw new Error("Missing original claim");
    await rejected;
    await db(keeper).transaction((tx) =>
      finishWebhookDelivery(tx, claimed.receiptId, claimed.claimToken),
    );
    expect(await claimWebhookDelivery(db(third), original)).toEqual({ kind: "duplicate" });
    await expect(
      claimWebhookDelivery(db(second), { ...original, event: "Job Hook" }),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    await expect(
      claimWebhookDelivery(db(second), { ...original, bodySha256: "b".repeat(64) }),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    await keeper.query(
      `UPDATE webhook_deliveries SET status = 'failed' WHERE delivery_id = 'message-42'`,
    );
    await expect(
      claimWebhookDelivery(db(second), { ...original, bodySha256: "b".repeat(64) }),
    ).rejects.toBeInstanceOf(WebhookDeliveryConflictError);
    expect(
      await env.readCommitted(
        `SELECT body_sha256, event, status FROM webhook_deliveries WHERE delivery_id = 'message-42'`,
      ),
    ).toEqual([{ body_sha256: "a".repeat(64), event: "Push Hook", status: "failed" }]);
  });

  it("lets one of two concurrent claims win and reports a live lease as in_progress", async () => {
    const message = lifecycle("suspend");
    const gated = gateBeforeCommit(first);
    const winner = claimWebhookDelivery(gated.db, incoming("race-1", message.sha));
    await gated.entered;
    const loser = claimWebhookDelivery(db(second), incoming("race-1", message.sha));
    await env.waitUntilBlocked(second);
    gated.release();
    expect((await winner).kind).toBe("claimed");
    expect(await loser).toEqual({ kind: "in_progress" });
    expect(
      await env.readCommitted("SELECT status FROM webhook_deliveries WHERE delivery_id = 'race-1'"),
    ).toEqual([{ status: "claimed" }]);
  });

  it("orders a signed lifecycle retry behind publication before touching the same receipt", async () => {
    await bindSeed();
    github.install(42, { repos: [] });
    const message = lifecycle("added");
    const headers = { event: "installation", id: "inline-duplicate" };
    await second.query("begin");
    const original = deliver(
      first,
      message,
      headers,
      {
        afterFetch: async () => {
          await second.query(
            "select id from webhook_deliveries where delivery_id='inline-duplicate' for update",
          );
        },
      },
      true,
    );
    let retry;
    try {
      expect(await env.waitUntilBlocked(first, { operation: original })).toContain(second.pid);
      retry = deliver(third, message, headers, undefined, true);
      expect(await env.waitUntilBlocked(third, { operation: retry })).toContain(first.pid);
      const [waiting] = await keeper.query<{ query: string }>(
        "select query from pg_stat_activity where pid=$1",
        [third.pid],
      );
      expect(waiting?.query).toMatch(/account_integrations[\s\S]*for key share/i);
    } finally {
      await second.query("rollback");
    }
    expect((await original).status).toBe(200);
    expect(await (await retry).json()).toEqual({ status: "duplicate" });
    expect(await coverageIds()).toEqual([]);
    expect(await keeper.query("select status from webhook_deliveries")).toEqual([
      { status: "done" },
    ]);
  });

  it("applies one effect for two concurrent deliveries of one id", async () => {
    await bindSeed();
    github.installations.get(42)?.repos.splice(1, 1);
    const message = lifecycle("removed", { repositories_removed: [B] });
    const held = barrier();
    const fetched = barrier();
    const slow = handleGithubAppWebhook(
      new Request("https://unc.test/api/webhooks/github-app", {
        method: "POST",
        headers: {
          "x-github-event": "installation_repositories",
          "x-github-delivery": "dup-1",
          "x-hub-signature-256": message.signature,
        },
        body: message.body,
      }),
      {
        db: db(first),
        github: github.deps,
        loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
        syncHooks: {
          afterFetch: async () => {
            fetched.release();
            await held.wait;
          },
        },
      },
    );
    await fetched.wait;
    const fast = await deliver(second, message, {
      event: "installation_repositories",
      id: "dup-1",
    });
    expect(fast.status).toBe(202);
    held.release();
    expect((await slow).status).toBe(200);
    expect(await coverageIds()).toEqual([A.id]);
    expect(
      await env.readCommitted(
        "SELECT kind FROM integration_change_events WHERE kind = 'lifecycle'",
      ),
    ).toHaveLength(1);
    const again = await deliver(second, message, {
      event: "installation_repositories",
      id: "dup-1",
    });
    expect(await again.json()).toEqual({ status: "duplicate" });
  });

  it("ignores a changed header and keeps an exact replay bump during a stale read", async () => {
    await bindSeed();
    const message = lifecycle("removed", { repositories_removed: [B] });
    const held = barrier();
    const fetched = barrier();
    const slow = handleGithubAppWebhook(
      new Request("https://unc.test/api/webhooks/github-app", {
        method: "POST",
        headers: {
          "x-github-event": "installation_repositories",
          "x-github-delivery": "live-1",
          "x-hub-signature-256": message.signature,
        },
        body: message.body,
      }),
      {
        db: db(first),
        github: github.deps,
        loadCredentials: () => Promise.resolve(FAKE_GITHUB_APP_CREDENTIALS),
        syncHooks: {
          afterFetch: async () => {
            fetched.release();
            await held.wait;
          },
        },
      },
    );
    await fetched.wait;
    github.installations.get(42)?.repos.splice(1, 1);
    const replay = await deliver(second, message, { event: "ping", id: "live-1" });
    expect(replay.status).toBe(202);
    expect(await reconcileState()).toEqual({ generation: 1, reconciled: 0 });
    expect(
      (await deliver(second, message, { event: "installation_repositories", id: "live-1" })).status,
    ).toBe(202);
    held.release();
    expect((await slow).status).toBe(200);
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect(await reconcileState()).toEqual({ generation: 2, reconciled: 1 });

    expect(await runReconcileJob(third)).toEqual(["42"]);
    expect(await coverageIds()).toEqual([A.id]);
    expect(await reconcileState()).toEqual({ generation: 2, reconciled: 2 });
  });

  it("keeps a bump that waits on the reconcile row behind a committing reconcile", async () => {
    await bindSeed();
    expect((await deliver(keeper, lifecycle("removed"), { event: "ping", id: "p-1" })).status).toBe(
      200,
    );
    // Admission commits before provider I/O; hold the reconciliation write transaction.
    const gated = gateBeforeCommit(first, [], "kind");
    const reconcile = syncInstallation(gated.db, {
      installationId: 42,
      trigger: "lifecycle",
      github: github.deps,
    });
    await gated.entered;
    github.installations.get(42)?.repos.splice(1, 1);
    const bump = deliver(second, lifecycle("removed"), { event: "ping", id: "p-2" });
    await env.waitUntilBlocked(second);
    gated.release();
    expect((await reconcile).kind).toBe("synced");
    expect((await bump).status).toBe(200);
    expect(await coverageIds()).toEqual([A.id, B.id]);
    expect(await reconcileState()).toEqual({ generation: 2, reconciled: 1 });

    expect(await runReconcileJob(third)).toEqual(["42"]);
    expect(await coverageIds()).toEqual([A.id]);
    expect(await reconcileState()).toEqual({ generation: 2, reconciled: 2 });
  });

  it("takes over expired and failed claims and fences the stale claimer", async () => {
    const message = lifecycle("suspend");
    const stale = await claimWebhookDelivery(db(first), incoming("lease-1", message.sha));
    if (stale.kind !== "claimed") throw new Error("expected a claim");
    await keeper.query(
      `UPDATE webhook_deliveries SET lease_until = now() - interval '1 second' WHERE delivery_id = 'lease-1'`,
    );
    const takeover = await claimWebhookDelivery(db(second), incoming("lease-1", message.sha));
    expect(takeover).toMatchObject({ kind: "claimed", reason: "retry" });
    expect(await finishWithoutEffect(db(first), stale.receiptId, stale.claimToken)).toBe(
      "lost_claim",
    );
    if (takeover.kind !== "claimed") throw new Error("expected a takeover");
    await keeper.query(
      `UPDATE webhook_deliveries SET status = 'failed', claim_token = NULL, lease_until = NULL
       WHERE delivery_id = 'lease-1'`,
    );
    const retry = await claimWebhookDelivery(db(third), incoming("lease-1", message.sha));
    expect(retry).toMatchObject({ kind: "claimed", reason: "retry" });
    expect(await finishWithoutEffect(db(second), takeover.receiptId, takeover.claimToken)).toBe(
      "lost_claim",
    );
    if (retry.kind !== "claimed") throw new Error("expected a retry claim");
    expect(await finishWithoutEffect(db(third), retry.receiptId, retry.claimToken)).toBe("done");
  });

  it("makes bind wait on the advisory lock behind a lifecycle effect and refetch", async () => {
    // Keep optional metadata diagnostics independent of this lock witness.
    github.setIntercept((request) =>
      request.path === "/app"
        ? Response.json({
            id: 4242,
            slug: "unc-test",
            name: "unc-test",
            html_url: "https://github.com/apps/unc-test",
            owner: null,
            permissions: {},
            events: [],
          })
        : undefined,
    );
    await bindSeed();
    github.installations.get(42)?.repos.push(C);
    const message = lifecycle("added", { repositories_added: [C] });
    const claim = await claimWebhookDelivery(
      db(keeper),
      incoming("lock-1", message.sha, "installation_repositories"),
    );
    if (claim.kind !== "claimed") throw new Error("expected a claim");
    // Park the installation commit, not an independent diagnostic cause write.
    const gated = gateBeforeCommit(first, [], "kind");
    const effect = processInstallationDelivery(gated.db, {
      claim,
      installationId: 42,
      event: "installation_repositories",
      github: github.deps,
    });
    await gated.entered;
    const fetchesBefore = installationFetches();
    const bind = syncInstallation(db(second), {
      installationId: 42,
      trigger: "bind",
      bind: { accountId: "gh-account", userId: "gh-user" },
      github: github.deps,
    });
    try {
      await env.waitUntilBlockedBy([second], first);
      const [waiting] = await env.readCommitted<{ query: string }>(
        "SELECT query FROM pg_stat_activity WHERE pid = $1",
        [second.pid],
      );
      expect(waiting?.query).toContain("pg_advisory_xact_lock(hashtextextended($1, 0))");
      expect(await settleState(bind)).toBe("pending");
    } finally {
      gated.release();
      await Promise.allSettled([effect, bind]);
    }
    expect(await effect).toBe("done");
    expect((await bind).kind).toBe("bound");
    expect(installationFetches() - fetchesBefore).toBe(2);
    expect(await coverageIds()).toEqual([A.id, C.id, B.id]);
  });

  it("ends suspended when bind holds a pre-suspend fetch while suspend commits", async () => {
    await bindSeed();
    const held = barrier();
    const fetched = barrier();
    let attempts = 0;
    const bind = syncInstallation(db(first), {
      installationId: 42,
      trigger: "bind",
      bind: { accountId: "gh-account", userId: "gh-user" },
      github: github.deps,
      hooks: {
        afterFetch: async () => {
          attempts += 1;
          if (attempts > 1) return;
          fetched.release();
          await held.wait;
        },
      },
    });
    await fetched.wait;
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    installation.suspendedAt = "2026-10-19T00:00:00Z";
    expect(
      (await deliver(second, lifecycle("suspend"), { event: "installation", id: "s-1" })).status,
    ).toBe(200);
    held.release();
    expect((await bind).kind).toBe("bound");
    expect(attempts).toBe(2);
    expect((await installationRow())?.suspended_at).toBe("2026-10-19T00:00:00Z");
  });

  async function bindThroughCallback(
    session: PostgresSession,
    syncHooks?: Parameters<typeof handleGithubAppSetupCallback>[0]["syncHooks"],
  ) {
    await keeper.query(
      `INSERT INTO credential_accounts (id,user_id,provider_id,account_id,oauth_client_id,access_token_ciphertext,scope,created_at,updated_at)
       VALUES ('gh-link','gh-user','github','1001',$1,$2,'',now(),now()) ON CONFLICT (id) DO NOTHING`,
      [FAKE_GITHUB_APP_CREDENTIALS.clientId, encryptAppSecret(ACCESS_REF, "gho_owner")],
    );
    github.userTokens.set("gho_owner", [42]);
    const url = await startGithubAppInstall(db(session), {
      accountId: "gh-account",
      userId: "gh-user",
      sessionId: "gh-session",
      slug: "unc-test",
    });
    return handleGithubAppSetupCallback({
      db: db(session),
      session: { userId: "gh-user", sessionId: "gh-session" },
      installationId: "42",
      setupAction: "install",
      state: new URL(url).searchParams.get("state"),
      github: github.deps,
      syncHooks,
    });
  }

  it("binds GitHub's fresh state when unsuspend commits after the listing and before the snapshot", async () => {
    await bindSeed();
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    installation.suspendedAt = "2026-10-19T00:00:00Z";
    await deliver(second, lifecycle("suspend"), { event: "installation", id: "pre-1" });
    expect((await installationRow())?.suspended_at).not.toBeNull();
    let unsuspended = false;
    github.setIntercept(async (request) => {
      if (request.path !== "/user/installations" || unsuspended) return undefined;
      unsuspended = true;
      installation.suspendedAt = null;
      installation.repos = [A, C];
      expect(
        (await deliver(second, lifecycle("unsuspend"), { event: "installation", id: "un-1" }))
          .status,
      ).toBe(200);
      return undefined;
    });
    expect(await bindThroughCallback(first)).toContain("githubApp=installed");
    expect((await installationRow())?.suspended_at).toBeNull();
    expect(await coverageIds()).toEqual([A.id, C.id]);
  });

  it("binds GitHub's fresh state when unsuspend commits during the bind fetch", async () => {
    await bindSeed();
    const installation = github.installations.get(42);
    if (!installation) throw new Error("fake installation missing");
    installation.suspendedAt = "2026-10-19T00:00:00Z";
    await deliver(second, lifecycle("suspend"), { event: "installation", id: "pre-2" });
    let snapshotTaken = false;
    let flipped = false;
    github.setIntercept(async (request) => {
      if (request.path !== "/app/installations/42" || !snapshotTaken || flipped) return undefined;
      flipped = true;
      // Bind reads the suspended state; the unsuspend commits before bind writes.
      const stale = new Response(
        JSON.stringify({
          id: 42,
          account: { login: "acme", type: "Organization" },
          target_type: "Organization",
          repository_selection: "all",
          suspended_at: installation.suspendedAt,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
      installation.suspendedAt = null;
      installation.repos = [A, C];
      expect(
        (await deliver(second, lifecycle("unsuspend"), { event: "installation", id: "un-2" }))
          .status,
      ).toBe(200);
      return stale;
    });
    expect(
      await bindThroughCallback(first, {
        afterSnapshot: () => {
          snapshotTaken = true;
          return Promise.resolve();
        },
      }),
    ).toContain("githubApp=installed");
    expect(flipped).toBe(true);
    expect((await installationRow())?.suspended_at).toBeNull();
    expect(await coverageIds()).toEqual([A.id, C.id]);
  });

  it.each(["unbound", "reconnect"] as const)(
    "rejects scalar selection after a %s claim crosses a bind",
    async (mode) => {
      if (mode === "reconnect") await seedTargetFence();
      const before = barrier(),
        resume = barrier();
      const gated = new Proxy(first.db, {
        get(source, key, receiver): AppDb[keyof AppDb] {
          if (key !== "transaction")
            return Reflect.get(source, key, receiver) as AppDb[keyof AppDb];
          return async <T>(body: (tx: never) => Promise<T>) => {
            const result = await first.db.transaction((tx) => body(tx as never));
            if (result && typeof result === "object" && "receiptId" in result) {
              before.release();
              await resume.wait;
            }
            return result;
          };
        },
      });
      const raw = signed({ ...githubWebhookPayload("check_run"), installation: { id: 42 } });
      const run = deliver({ db: gated }, raw, { event: "check_run", id: "original" });
      try {
        await Promise.race([before.wait, run]);
        if (mode === "unbound") await seedTargetFence();
        else await bindSeed();
      } finally {
        resume.release();
      }
      expect((await run).status).toBe(200);
      expect(await storedFacts()).toEqual([]);
      expect((await deliver(first, raw, { event: "check_run", id: "current" })).status).toBe(200);
      expect(await storedFacts()).toHaveLength(1);
    },
  );

  it("skips both expiry and recovery claims while reconnect owns the binding", async () => {
    await bindSeed();
    unregister.push(registerWebhookRedeliverer("installation", () => Promise.resolve(new Map())));
    for (const id of ["expired", "failed"])
      await claimWebhookDelivery(keeper.db, incoming(id, lifecycle("x").sha, "push"));
    await keeper.query(`
      update webhook_deliveries set lease_until=now()-interval '1 second' where delivery_id='expired';
      update webhook_deliveries set status='failed',claim_token=null,lease_until=null,
        next_attempt_at=now(),retry_attempts=1,retry_first_failed_at=now() where delivery_id='failed';
    `);
    const receipts = () => keeper.query("select * from webhook_deliveries order by delivery_id");
    const before = await receipts();
    expect(before).toHaveLength(2);
    const gate = gateBeforeCommit(first, [], "kind");
    const reconnect = syncInstallation(gate.db, {
      installationId: 42,
      trigger: "bind",
      bind: { accountId: "gh-account", userId: "gh-user" },
      github: github.deps,
    });
    try {
      await Promise.race([gate.entered, reconnect]);
      expect(await claimWebhookRecoveries(second.db)).toEqual([]);
      expect(await receipts()).toEqual(before);
    } finally {
      gate.release();
    }
    expect((await reconnect).kind).toBe("bound");
    expect(await claimWebhookRecoveries(second.db)).toEqual([]);
    expect(await receipts()).toEqual(before);
  });

  async function afterHealthyAdmission(op: string, act: () => Promise<void>) {
    const retry = await import("@/server/git/forge-retry");
    const admit = retry.forgeDueAdmission;
    let fired = false;
    const spy = vi.spyOn(retry, "forgeDueAdmission").mockImplementation(async (...args) => {
      const result = await admit(...args);
      if (!fired && args[4] === op && result && !result.blocked && !result.pendingUnblock) {
        fired = true;
        await act();
      }
      return result;
    });
    return () => {
      spy.mockRestore();
      expect(fired).toBe(true);
    };
  }

  it.each([
    "historical",
    "before claim",
    "before run",
    "after list",
    "after post",
    "remove list",
    "remove post",
  ] as const)("fences scalar App redelivery %s", async (mode) => {
    await bindSeed();
    const { createAppHookRedeliverer } = await import("@/server/git/github-app/hook-redelivery");
    unregister.push(
      registerWebhookRedeliverer(
        "installation",
        createAppHookRedeliverer({ db: first.db, minter: github.minter }),
      ),
    );
    const guid = "original";
    await claimWebhookDelivery(keeper.db, incoming(guid, lifecycle("x").sha, "push"));
    await keeper.query(
      "update webhook_deliveries set status='failed',claim_token=null,lease_until=null,next_attempt_at=now(),retry_attempts=1,retry_first_failed_at=now()",
    );
    if (mode === "historical")
      await keeper.query("update webhook_deliveries set retry_payload=null");
    if (mode === "before claim") await bindSeed();
    const batches = await claimWebhookRecoveries(first.db);
    if (mode === "historical" || mode === "before claim") {
      expect(batches).toEqual([]);
      return;
    }
    const batch = batches[0];
    if (!batch) throw Error("missing batch");
    github.hookDeliveries.push({
      id: 42,
      guid,
      deliveredAt: new Date().toISOString(),
      event: "push",
      action: "",
      installationId: 42,
    });
    const receipt = () => keeper.query("select * from webhook_deliveries");
    const prior = await receipt();
    let calls = 0;
    github.setIntercept(async ({ path }) => {
      if (!path.startsWith("/app/hook/deliveries")) return;
      calls++;
      if (mode === "after list" && calls === 1) await bindSeed();
      if (mode === "after post" && calls === 2) {
        await bindSeed();
        return new Response("{}", { status: 403 });
      }
      return undefined;
    });
    const verify = mode.startsWith("remove")
      ? await afterHealthyAdmission(
          mode === "remove list" ? "getDelivery" : "redeliver",
          async () => {
            await accountGithubAppRouter.createCaller(context(third.db)).remove(await selected());
          },
        )
      : null;
    if (mode === "before run") await bindSeed();
    await runWebhookRecoveryBatch(second.db, batch);
    verify?.();
    expect(calls).toBe(
      mode === "before run" || mode === "remove list"
        ? 0
        : mode === "after list" || mode === "remove post"
          ? 1
          : 2,
    );
    expect(await receipt()).toEqual(prior);
    expect(
      await keeper.query(
        "select work_kind from external_failure_causes where work_kind like 'github_app_hook_redelivery:%'",
      ),
    ).toEqual([]);
  });

  it.each(["list", "post", "clear", "record"] as const)(
    "rolls back expired App recovery at the observed cause wait (%s)",
    async (phase) => {
      await bindSeed();
      const expire = await leaseClock();
      const { createAppHookRedeliverer } = await import("@/server/git/github-app/hook-redelivery");
      const redeliver = createAppHookRedeliverer({ db: first.db, minter: github.minter });
      const settle = phase === "clear" || phase === "record";
      const holdCause = async () => {
        expect(
          await second.query(
            "select id from external_failure_causes where work_kind like 'github_app_hook_redelivery:%' for update",
          ),
        ).toHaveLength(1);
      };
      let seed = true;
      unregister.push(
        registerWebhookRedeliverer("installation", async (rows, context) => {
          const result = await redeliver(rows, context);
          if (!seed && settle) await holdCause();
          return result;
        }),
      );
      const guid = "lease";
      await claimWebhookDelivery(keeper.db, incoming(guid, lifecycle("x").sha, "push"));
      await keeper.query(
        "update webhook_deliveries set status='failed',claim_token=null,lease_until=null,retry_attempts=1,retry_first_failed_at=now()",
      );
      const claim = async () => {
        await keeper.query("update webhook_deliveries set next_attempt_at=to_timestamp(1)");
        const [batch] = await claimWebhookRecoveries(first.db);
        if (!batch) throw Error("missing batch");
        return batch;
      };
      github.hookDeliveries.push({
        id: 42,
        guid,
        deliveredAt: new Date().toISOString(),
        event: "push",
        action: "",
        installationId: 42,
      });
      const calls: string[] = [];
      github.setIntercept(({ path, method }) => {
        if (!path.startsWith("/app/hook/deliveries")) return;
        calls.push(method);
        if ((seed || phase === "record") && method === (phase === "post" ? "POST" : "GET"))
          return new Response("{}", { status: 503 });
        return undefined;
      });
      await runWebhookRecoveryBatch(first.db, await claim());
      const cause = () =>
        keeper.query(
          "select * from external_failure_causes where work_kind like 'github_app_hook_redelivery:%'",
        );
      expect(await cause()).toMatchObject([{ failure_count: 1 }]);
      seed = false;
      calls.length = 0;
      const batch = await claim();
      const receipt = () => keeper.query("select * from webhook_deliveries");
      const before = await receipt(),
        evidence = await cause();
      await second.query("begin");
      if (!settle) await holdCause();
      const running = runWebhookRecoveryBatch(first.db, batch);
      try {
        expect(await env.waitUntilBlocked(first, { operation: running })).toContain(second.pid);
        await expire();
      } finally {
        await second.query("rollback");
      }
      await running;
      expect(calls).toEqual(phase === "list" ? [] : phase === "clear" ? ["GET", "POST"] : ["GET"]);
      expect(await receipt()).toEqual(before);
      expect(await cause()).toEqual(evidence);
    },
  );

  it.each(["list", "post", "selected list", "selected post"])(
    "isolates installation recovery takeover before %s",
    async (phase) => {
      await bindSeed();
      await keeper.query(
        "insert into accounts(id,slug,created_at) values ('other','other',now()); insert into members(id,user_id,organization_id,role,created_at) values ('other-member','gh-user','other','owner',now())",
      );
      github.install(43, { login: "other", repos: [B] });
      await syncInstallation(keeper.db, {
        installationId: 43,
        trigger: "bind",
        bind: { accountId: "other", userId: "gh-user" },
        github: github.deps,
      });
      const { createAppHookRedeliverer } = await import("@/server/git/github-app/hook-redelivery");
      unregister.push(
        registerWebhookRedeliverer(
          "installation",
          createAppHookRedeliverer({ db: first.db, minter: github.minter }),
        ),
      );
      const original = signed({ installation: { id: 42 } });
      for (const id of [42, 43]) {
        const guid = "takeover-" + id;
        await claimWebhookDelivery(keeper.db, {
          ...incoming(guid, signed({ installation: { id } }).sha, "push"),
          installationId: String(id),
        });
        github.hookDeliveries.push({
          id,
          guid,
          deliveredAt: new Date().toISOString(),
          event: "push",
          action: "",
          installationId: id,
        });
      }
      await keeper.query(
        "update webhook_deliveries set status='failed',claim_token=null,lease_until=null,next_attempt_at=now()-case when installation_id='42' then interval '2 seconds' else interval '1 second' end,retry_attempts=1,retry_first_failed_at=now()",
      );
      const [batch] = await claimWebhookRecoveries(first.db);
      if (!batch) throw Error("missing batch");
      expect(batch.rows.map((row) => row.installationId)).toEqual(["42", "43"]);
      const takeover = () => deliver(third, original, { id: "takeover-42", event: "push" });
      let lists = 0;
      github.setIntercept(async ({ path }) => {
        if (path === "/app/hook/deliveries" && ++lists === 1 && phase === "post")
          expect((await takeover()).status).toBe(200);
        return undefined;
      });
      const verify = phase.startsWith("selected")
        ? await afterHealthyAdmission(
            phase === "selected list" ? "getDelivery" : "redeliver",
            async () => {
              expect((await takeover()).status).toBe(200);
            },
          )
        : null;
      if (phase === "list") expect((await takeover()).status).toBe(200);
      await runWebhookRecoveryBatch(second.db, batch);
      verify?.();
      expect(lists).toBe(phase.endsWith("list") ? 1 : 2);
      expect(github.redeliveries).toEqual([43]);
      expect(
        await keeper.query(
          "select status,redelivery_requested_at is not null requested from webhook_deliveries order by installation_id",
        ),
      ).toEqual([
        { status: "done", requested: false },
        { status: "failed", requested: true },
      ]);
    },
  );

  it("fences recovery and webhook claims against each other", async () => {
    await bindSeed();
    const redelivered: string[] = [];
    unregister.push(
      registerWebhookRedeliverer("installation", (rows) => {
        for (const row of rows) redelivered.push(row.deliveryId);
        return Promise.resolve(new Map(rows.map((row) => [row.id, "requested" as const])));
      }),
    );
    const message = lifecycle("suspend");
    const claim = await claimWebhookDelivery(db(keeper), incoming("rec-1", message.sha));
    if (claim.kind !== "claimed") throw new Error("expected a claim");
    await keeper.query(
      `UPDATE webhook_deliveries SET status = 'failed', claim_token = NULL, lease_until = NULL,
         next_attempt_at = now() - interval '1 second', retry_attempts = 1, retry_first_failed_at = now()
       WHERE delivery_id = 'rec-1'`,
    );

    // Recovery holds its claim transaction; the webhook claim waits on the row.
    const gated = gateBeforeCommit(first);
    const recovery = claimWebhookRecoveries(gated.db);
    await gated.entered;
    const webhook = deliver(second, message, { event: "installation", id: "rec-1" });
    await env.waitUntilBlocked(second);
    gated.release();
    const batches = await recovery;
    expect((await webhook).status).toBe(200);
    for (const batch of batches) await runWebhookRecoveryBatch(db(first), batch);
    expect(redelivered).toEqual(["rec-1"]);
    expect(
      await env.readCommitted(
        `SELECT status, recovery_claim_token, redelivery_requested_at, next_attempt_at
         FROM webhook_deliveries WHERE delivery_id = 'rec-1'`,
      ),
    ).toEqual([
      {
        status: "done",
        recovery_claim_token: null,
        redelivery_requested_at: null,
        next_attempt_at: null,
      },
    ]);

    // A webhook claim holding the row makes recovery skip it without waiting.
    await keeper.query(
      `UPDATE webhook_deliveries SET status = 'failed', completed_at = NULL,
         next_attempt_at = now() - interval '1 second', retry_attempts = 1, retry_first_failed_at = now()
       WHERE delivery_id = 'rec-1'`,
    );
    const claimGate = gateBeforeCommit(second);
    const held = claimWebhookDelivery(claimGate.db, incoming("rec-1", message.sha));
    await claimGate.entered;
    expect(await claimWebhookRecoveries(db(third))).toEqual([]);
    claimGate.release();
    expect(await held).toMatchObject({ kind: "claimed", reason: "retry" });
    expect(
      await claimWebhookRecoveries(db(third), {
        now: new Date(Date.now() + WEBHOOK_CLAIM_LEASE_MS - 60_000),
      }),
    ).toEqual([]);
  });
});
