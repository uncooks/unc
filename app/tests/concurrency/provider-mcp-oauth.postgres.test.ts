import { hasRuntimeDueWork, isRuntimeQuiet } from "@/server/runtime/idle";
import { gateMcpRefresh } from "@/server/engine/mcp-refresh-failure";
import {
  externalCauseGate,
  externalFailureReport,
  recordExternalFailure,
} from "@/server/external-failure";
import { users, members, externalFailureCauses } from "@/server/db/schema";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { ulid } from "ulid";
import { createMcpOAuthRefreshRetryJob } from "@/server/engine/mcp-oauth-refresh-retry";
import { executeDueWorkItem } from "@/server/scheduler/due-work";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import { randomUUID } from "node:crypto";
import {
  provisionTestAccountKeysForPostgres,
  seedMcpSecrets,
  sealTestSecret,
} from "../helpers/secrets";
import { getEnvelope, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { mcpSecretBinding, type SealedEnvelope } from "@/lib/sealed-secret";
import { and, eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  accountKeys,
  accountIntegrationProjects,
  accountIntegrations,
  agents,
  integrationOauthTokens,
  runtimes,
} from "@/server/db/schema";
import { refreshMcpOAuth } from "@/server/engine/mcp-oauth-refresh";
import { handleMcpCredentialsStale } from "@/server/engine/mcp-credentials-stale";
import { resolveAccessibleIntegration } from "@/server/integrations/access";
import { sendRuntimeCommand, CommandAckRejectedError } from "@/server/runtime/commands";
import type { McpOAuthRefreshResult } from "@/server/runtime/protocol";
import { nextMcpConfigRevision } from "@/server/runtime/mcp-config-revision";
import { onMcpCredentialsChanged } from "@/server/mcp/live-config";
import { createTestRuntime, connectTestRuntime } from "../helpers/runtime-fixtures";
import { scaffoldTask } from "../helpers/fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import {
  barrier,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";

vi.mock("@/server/runtime/commands", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});
vi.mock("@/server/mcp/live-config", () => ({
  onMcpCredentialsChanged: vi.fn().mockResolvedValue(undefined),
}));

const target = { integrationId: "mcp-race-installation", projectId: "mcp-race-project" };
const serverUrl = "https://mcp.example.test/api";

describePostgres("runtime MCP OAuth refresh concurrency", () => {
  let env: PostgresTestEnv;
  let actor: PostgresSession;
  let mutator: PostgresSession;
  let originalEnvelopes: Record<string, SealedEnvelope>;
  let result: McpOAuthRefreshResult;
  let runtimeId: string;

  beforeEach(async () => {
    vi.clearAllMocks();
    env = await createPostgresTestEnv({ label: "provider_mcp_oauth", schema: { kind: "app" } });
    actor = await env.session("MCP OAuth refresh actor");
    mutator = await env.session("MCP integration mutator");
    await actor.query(`
      INSERT INTO accounts (id, slug, created_at) VALUES ('mcp-race-account', 'mcp-race-account', now());
      INSERT INTO projects (id, slug, account_id) VALUES ('mcp-race-project', 'mcp-race-project', 'mcp-race-account');
      INSERT INTO account_integrations (id, account_id, provider, access_mode, lifecycle_revision, access_revision, display_name, alias, url, auth_type, oauth_client_id, mcp_transport)
      VALUES ('mcp-race-installation', 'mcp-race-account', 'mcp', 'selected_projects', 7, 11, 'MCP race', 'mcp-race', '${serverUrl}', 'oauth', 'mcp-client', 'http');
      INSERT INTO account_integration_projects (account_integration_id, account_id, project_id) VALUES ('mcp-race-installation', 'mcp-race-account', 'mcp-race-project');
      INSERT INTO integration_oauth_tokens (id, account_id, provider, account_integration_id, expires_at, token_endpoint, credential_revision, updated_at)
      VALUES ('mcp-race-token', 'mcp-race-account', 'mcp', 'mcp-race-installation', now() + interval '1 minute', 'https://mcp.example.test/oauth/token', 2, now());
    `);
    await provisionTestAccountKeysForPostgres(actor, "mcp-race-account");
    const sealed = await seedMcpSecrets(actor.db, {
      accountId: "mcp-race-account",
      integrationId: target.integrationId,
      accessToken: "old-access-token",
      refreshToken: "old-refresh-token",
    });
    originalEnvelopes = Object.fromEntries(
      Object.entries(sealed).map(([name, value]) => [name, value.envelope]),
    );
    const access = await sealTestSecret(
      actor.db,
      "mcp-race-account",
      "new-access-token",
      mcpSecretBinding("mcp-oauth-access", serverUrl),
    );
    const refresh = await sealTestSecret(
      actor.db,
      "mcp-race-account",
      "new-refresh-token",
      mcpSecretBinding("mcp-oauth-refresh", serverUrl),
    );
    result = {
      ok: true,
      value: {
        accessToken: access.envelope,
        refreshToken: refresh.envelope,
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
    };
    ({ runtimeId } = await createTestRuntime(actor.db, {
      accountId: "mcp-race-account",
    }));
    await connectTestRuntime(actor.db, runtimeId);
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => ({
      ...(await acceptRuntimeCommand(...args)),
      result,
    }));
  }, 180_000);

  afterEach(async () => {
    await env.destroy();
  });

  async function holdRefresh() {
    const entered = barrier();
    const release = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      entered.release();
      await release.wait;
      return { ...ack, result };
    });
    const work = refreshMcpOAuth(actor.db, target);
    await entered.wait;
    return { work, release };
  }

  async function expectOriginalCredentials() {
    for (const name of [SECRET_NAMES.mcpOauthAccessToken, SECRET_NAMES.mcpOauthRefreshToken]) {
      expect(
        await getEnvelope(mutator.db, { scope: "account", scopeId: target.integrationId, name }),
      ).toEqual(originalEnvelopes[name]);
    }
    const stored = await env.readCommitted<{ ciphertext: string }>(
      `SELECT ciphertext FROM secrets WHERE scope_id = 'mcp-race-installation'`,
    );
    expect(stored).toHaveLength(2);
    expect(JSON.stringify(stored)).not.toContain("old-access-token");
    expect(JSON.stringify(stored)).not.toContain("new-access-token");
  }

  for (const mutation of [
    "disable",
    "health",
    "grant",
    "access_revision",
    "lifecycle_revision",
  ] as const) {
    it(`discards an ACK racing integration ${mutation} without holding locks across runtime I/O`, async () => {
      const { work, release } = await holdRefresh();
      // An independent session can commit this mutation while the runtime ACK is held.
      if (mutation === "disable")
        await mutator.db
          .update(accountIntegrations)
          .set({ disabledAt: new Date(), disabledReason: "revoked" })
          .where(eq(accountIntegrations.id, target.integrationId));
      else if (mutation === "health")
        await mutator.db
          .update(accountIntegrations)
          .set({ healthError: "oauth_refresh_revoked" })
          .where(eq(accountIntegrations.id, target.integrationId));
      else if (mutation === "grant")
        await mutator.db
          .delete(accountIntegrationProjects)
          .where(eq(accountIntegrationProjects.accountIntegrationId, target.integrationId));
      else if (mutation === "access_revision")
        await mutator.db
          .update(accountIntegrations)
          .set({ accessRevision: 12 })
          .where(eq(accountIntegrations.id, target.integrationId));
      else
        await mutator.db
          .update(accountIntegrations)
          .set({ lifecycleRevision: 8 })
          .where(eq(accountIntegrations.id, target.integrationId));
      release.release();
      expect(await work).toBe(false);
      await expectOriginalCredentials();
      expect(onMcpCredentialsChanged).not.toHaveBeenCalled();
    });
  }

  it("commits sealed credentials once and retains the refresh envelope when the runtime returns null", async () => {
    if (!result.ok) throw new Error("success fixture required");
    result.value.refreshToken = null;
    expect(await refreshMcpOAuth(actor.db, target)).toBe(true);
    const [token] = await mutator.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token).toMatchObject({
      credentialRevision: 3,
      refreshLeaseId: null,
      refreshLeaseUntil: null,
      refreshRuntimeId: null,
      needsReauthAt: null,
    });
    expect(
      await getEnvelope(mutator.db, {
        scope: "account",
        scopeId: target.integrationId,
        name: SECRET_NAMES.mcpOauthAccessToken,
      }),
    ).toEqual(result.value.accessToken);
    expect(
      await getEnvelope(mutator.db, {
        scope: "account",
        scopeId: target.integrationId,
        name: SECRET_NAMES.mcpOauthRefreshToken,
      }),
    ).toEqual(originalEnvelopes[SECRET_NAMES.mcpOauthRefreshToken]);
    expect(onMcpCredentialsChanged).toHaveBeenCalledExactlyOnceWith(actor.db, target.integrationId);
    expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.slice(0, 3)).toEqual([
      runtimeId,
      {
        type: "McpOAuthRefresh",
        integrationId: target.integrationId,
        serverUrl,
        clientId: "mcp-client",
        refreshToken: originalEnvelopes[SECRET_NAMES.mcpOauthRefreshToken],
      },
      45_000,
    ]);
  });

  it("saves an admitted refresh result after its account key rotates to retiring", async () => {
    const { work, release } = await holdRefresh();
    const rotated = await mutator.db.transaction((tx) =>
      new LocalKbsBroker(tx).rotateAccountKey(tx, "mcp-race-account"),
    );
    release.release();
    expect(await work).toBe(true);
    if (!result.ok) throw new Error("success fixture required");
    expect(result.value.accessToken.kid).not.toBe(rotated.kid);
    expect(
      await getEnvelope(mutator.db, {
        scope: "account",
        scopeId: target.integrationId,
        name: SECRET_NAMES.mcpOauthAccessToken,
      }),
    ).toEqual(result.value.accessToken);
    const [key] = await mutator.db
      .select()
      .from(accountKeys)
      .where(eq(accountKeys.id, result.value.accessToken.kid));
    expect(key?.status).toBe("retiring");
  });

  it("refuses a runtime refresh result sealed to a retired generation", async () => {
    const { work, release } = await holdRefresh();
    if (!result.ok) throw new Error("success fixture required");
    const retiredKid = result.value.accessToken.kid;
    await mutator.db.transaction((tx) =>
      new LocalKbsBroker(tx).rotateAccountKey(tx, "mcp-race-account"),
    );
    const current = await seedMcpSecrets(mutator.db, {
      accountId: "mcp-race-account",
      integrationId: target.integrationId,
      accessToken: "current-access",
      refreshToken: "current-refresh",
    });
    await mutator.db.delete(accountKeys).where(eq(accountKeys.id, retiredKid));
    release.release();
    await expect(work).rejects.toThrow("active or retiring");
    expect(
      await getEnvelope(mutator.db, {
        scope: "account",
        scopeId: target.integrationId,
        name: SECRET_NAMES.mcpOauthAccessToken,
      }),
    ).toEqual(current[SECRET_NAMES.mcpOauthAccessToken]?.envelope);
    const [token] = await actor.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token?.credentialRevision).toBe(2);
    expect(onMcpCredentialsChanged).not.toHaveBeenCalled();
  });

  it("skips a live lease claimed by another replica", async () => {
    const { work, release } = await holdRefresh();
    expect(await refreshMcpOAuth(mutator.db, target)).toBe(false);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    release.release();
    expect(await work).toBe(true);
  });

  it("replays an expired lease on its recorded runtime with the same command id and fences the late ACK", async () => {
    const { work, release } = await holdRefresh();
    await mutator.db
      .update(integrationOauthTokens)
      .set({ refreshLeaseUntil: new Date(Date.now() - 1000) })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(await refreshMcpOAuth(mutator.db, target)).toBe(true);
    release.release();
    expect(await work).toBe(false);
    const calls = vi.mocked(sendRuntimeCommand).mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls[1]?.[0]).toBe(calls[0]?.[0]);
    expect(calls[1]?.[4]).toBe(calls[0]?.[4]);
    const [token] = await mutator.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token?.credentialRevision).toBe(3);
    expect(onMcpCredentialsChanged).toHaveBeenCalledTimes(1);
  });

  it("serializes two simultaneous lease claims before either runtime ACK", async () => {
    const contender = await env.session("MCP competing refresh");
    const locked = barrier();
    const releaseLock = barrier();
    const holder = mutator.db.transaction(async (tx) => {
      await tx
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, target.integrationId))
        .for("update");
      locked.release();
      await releaseLock.wait;
    });
    await locked.wait;
    const sent = barrier();
    const releaseAck = barrier();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const ack = await acceptRuntimeCommand(...args);
      sent.release();
      await releaseAck.wait;
      return { ...ack, result };
    });
    const first = refreshMcpOAuth(actor.db, target);
    await env.waitUntilBlocked(actor);
    const second = refreshMcpOAuth(contender.db, target);
    await env.waitUntilBlocked(contender);
    releaseLock.release();
    await holder;
    await sent.wait;
    expect(await second).toBe(false);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    releaseAck.release();
    expect(await first).toBe(true);
  });

  it("waits for the recorded replay runtime instead of moving a rotating grant to another host", async () => {
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("ACK timeout"));
    expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
    expect(await hasRuntimeDueWork(mutator.db, runtimeId)).toBe(false);
    expect(await isRuntimeQuiet(mutator.db, runtimeId)).toBe(false);
    await mutator.db
      .update(integrationOauthTokens)
      .set({ refreshLeaseUntil: new Date(Date.now() - 1000) })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    await mutator.db
      .update(runtimes)
      .set({ status: "disconnected" })
      .where(eq(runtimes.id, runtimeId));
    const replacement = await createTestRuntime(mutator.db, {
      accountId: "mcp-race-account",
    });
    await connectTestRuntime(mutator.db, replacement.runtimeId);
    await mutator.db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
    expect(await hasRuntimeDueWork(mutator.db, runtimeId)).toBe(true);
    expect(await hasRuntimeDueWork(mutator.db, replacement.runtimeId)).toBe(false);
    expect(await refreshMcpOAuth(mutator.db, target)).toBe(false);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    await expectOriginalCredentials();
  });

  it.each(["ack", "result"] as const)(
    "records a conclusive redaction-cap %s without a replay or reauth flag",
    async (failure) => {
      if (failure === "ack")
        vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(
          new CommandAckRejectedError(
            "refresh",
            "runtime redaction registry is full",
            "redaction_capacity_exceeded",
          ),
        );
      else
        result = {
          ok: false,
          error: {
            class: "redaction_capacity_exceeded",
            message: "runtime redaction registry is full",
          },
        };
      expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
      const [token] = await mutator.db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
      expect(token).toMatchObject({
        refreshLeaseId: null,
        refreshLeaseUntil: null,
        refreshRuntimeId: null,
        needsReauthAt: null,
      });
      const [integration] = await mutator.db
        .select()
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, target.integrationId));
      expect(integration?.healthError).toBe("runtime redaction registry is full");
      await expectOriginalCredentials();
      expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    },
  );

  it("retains an uncertain lease for replay after ACK loss", async () => {
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("ACK timeout"));
    expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
    const [token] = await mutator.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token?.refreshLeaseId).toBe(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[4]);
    expect(token?.refreshRuntimeId).toBe(runtimeId);
    await expectOriginalCredentials();
  });

  it("the due-work lane replays a lost ACK on the same runtime with the original command id", async () => {
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("ACK timeout"));
    expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
    const commandId = vi.mocked(sendRuntimeCommand).mock.calls[0]?.[4];
    await mutator.db
      .update(integrationOauthTokens)
      .set({ refreshLeaseUntil: new Date(Date.now() - 1000) })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    const job = createMcpOAuthRefreshRetryJob(actor.db);
    const [item] = await job.claim(actor.db, { limit: 1 });
    if (!item) throw new Error("expired refresh replay missing");
    expect(await executeDueWorkItem(job, item)).toEqual({ next: null });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(2);
    expect(vi.mocked(sendRuntimeCommand).mock.calls[1]?.[0]).toBe(runtimeId);
    expect(vi.mocked(sendRuntimeCommand).mock.calls[1]?.[4]).toBe(commandId);
    const [token] = await actor.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token).toMatchObject({
      credentialRevision: 3,
      refreshLeaseId: null,
      refreshRuntimeId: null,
    });
  });

  for (const abandoned of ["give_up", "runtime_deleted"] as const) {
    it(`the replay lane clears an expired lease after ${abandoned}`, async () => {
      vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("ACK timeout"));
      await refreshMcpOAuth(actor.db, target);
      await mutator.db
        .update(integrationOauthTokens)
        .set({
          refreshLeaseUntil: new Date(Date.now() - 1000),
          ...(abandoned === "give_up"
            ? { refreshLeaseId: ulid(Date.now() - RETRY_GIVE_UP_MS - 1000) }
            : {}),
        })
        .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
      if (abandoned === "runtime_deleted")
        await mutator.db.delete(runtimes).where(eq(runtimes.id, runtimeId));
      expect(await hasRuntimeDueWork(mutator.db, runtimeId)).toBe(false);
      const job = createMcpOAuthRefreshRetryJob(actor.db);
      const [item] = await job.claim(actor.db, { limit: 1 });
      if (!item) throw new Error("expired refresh replay missing");
      await executeDueWorkItem(job, item);
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
      const [token] = await actor.db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
      expect(token).toMatchObject({
        credentialRevision: 2,
        refreshLeaseId: null,
        refreshLeaseUntil: null,
        refreshRuntimeId: null,
      });
      const [cause] = await actor.db.select().from(externalFailureCauses);
      expect(cause).toBeUndefined();
      await expectOriginalCredentials();
    });
  }

  it("exhausts the actual MCP external episode independently of the replay lease", async () => {
    const [token] = await actor.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    if (!token) throw new Error("token missing");
    const start = new Date(Date.now() - RETRY_GIVE_UP_MS - 1000);
    const admission = await gateMcpRefresh(
      actor.db,
      token.accountId,
      target.integrationId,
      token.id,
      start,
    );
    await recordExternalFailure(
      actor.db,
      externalFailureReport(admission, { errorClass: "transient" }),
      { now: start },
    );
    const exhausted = await externalCauseGate(actor.db, admission.key, { now: new Date() });
    expect(exhausted.blocked).toBe(true);
    expect(exhausted.firstFailedAt).toEqual(start);
  });

  it("a queued scanner item cannot refresh a replacement lease", async () => {
    vi.mocked(sendRuntimeCommand).mockRejectedValueOnce(new Error("ACK timeout"));
    await refreshMcpOAuth(actor.db, target);
    await mutator.db
      .update(integrationOauthTokens)
      .set({ refreshLeaseUntil: new Date(Date.now() - 1000) })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    const job = createMcpOAuthRefreshRetryJob(actor.db);
    const [item] = await job.claim(actor.db, { limit: 1 });
    if (!item) throw new Error("expired refresh replay missing");
    const replacement = ulid();
    await mutator.db
      .update(integrationOauthTokens)
      .set({ refreshLeaseId: replacement })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    await executeDueWorkItem(job, item);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    const [token] = await actor.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token?.refreshLeaseId).toBe(replacement);
    await expectOriginalCredentials();
  });

  it("give-up cleanup cannot clear a lease renewed after the scanner read", async () => {
    const leaseId = ulid(Date.now() - RETRY_GIVE_UP_MS - 1000);
    await mutator.db
      .update(integrationOauthTokens)
      .set({
        refreshLeaseId: leaseId,
        refreshRuntimeId: runtimeId,
        refreshLeaseUntil: new Date(Date.now() - 1000),
      })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    const job = createMcpOAuthRefreshRetryJob(actor.db);
    const [item] = await job.claim(actor.db, { limit: 1 });
    if (!item) throw new Error("expired refresh replay missing");
    await mutator.db
      .update(integrationOauthTokens)
      .set({ refreshLeaseUntil: new Date(Date.now() + 90_000) })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    await executeDueWorkItem(job, item);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    const [token] = await actor.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token?.refreshLeaseId).toBe(leaseId);
    expect(await actor.db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("an expired replay item cannot block reauthorized MCP credentials", async () => {
    await mutator.db
      .update(integrationOauthTokens)
      .set({
        refreshLeaseId: ulid(Date.now() - RETRY_GIVE_UP_MS - 1000),
        refreshRuntimeId: runtimeId,
        refreshLeaseUntil: new Date(Date.now() - 1000),
      })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    const job = createMcpOAuthRefreshRetryJob(actor.db);
    const [item] = await job.claim(actor.db, { limit: 1 });
    if (!item) throw new Error("expired refresh replay missing");
    await mutator.db
      .update(integrationOauthTokens)
      .set({
        credentialRevision: 3,
        refreshLeaseId: null,
        refreshLeaseUntil: null,
        refreshRuntimeId: null,
      })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    await executeDueWorkItem(job, item);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    expect(await actor.db.select().from(externalFailureCauses)).toEqual([]);
  });

  for (const mutation of ["updated_at", "lease_id", "credential_revision"] as const) {
    it(`rejects a refresh commit after the token ${mutation} fence changes`, async () => {
      const { work, release } = await holdRefresh();
      await mutator.db
        .update(integrationOauthTokens)
        .set(
          mutation === "updated_at"
            ? { updatedAt: sql`${integrationOauthTokens.updatedAt} + interval '1 second'` }
            : mutation === "lease_id"
              ? { refreshLeaseId: null }
              : { credentialRevision: 3 },
        )
        .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
      release.release();
      expect(await work).toBe(false);
      await expectOriginalCredentials();
    });
  }

  it("marks invalid_grant for reconnect and excludes it from project access", async () => {
    result = { ok: false, error: { class: "invalid_grant", message: "invalid_grant" } };
    expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
    const [token] = await mutator.db
      .select()
      .from(integrationOauthTokens)
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(token?.needsReauthAt).toBeInstanceOf(Date);
    const [cause] = await mutator.db
      .select()
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.system, "mcp"));
    expect(cause?.blockedAt).toBeInstanceOf(Date);
    expect(cause?.errorClass).toBe("invalid_grant");
    expect(token?.refreshLeaseId).toBeNull();
    expect(
      await resolveAccessibleIntegration(mutator.db, {
        accountIntegrationId: target.integrationId,
        projectId: target.projectId,
        provider: "mcp",
      }),
    ).toBeNull();
    expect(await refreshMcpOAuth(mutator.db, target)).toBe(false);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    await mutator.db
      .update(integrationOauthTokens)
      .set({ needsReauthAt: null })
      .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
    expect(await refreshMcpOAuth(mutator.db, target)).toBe(false);
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    await expectOriginalCredentials();
  });

  it("backs off transient results durably and dispatches fresh attempts until success", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const success = result;
      result = { ok: false, error: { class: "transient", message: "token endpoint unavailable" } };
      expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
      const job = createMcpOAuthRefreshRetryJob(actor.db);
      for (const delay of [5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]) {
        const [token] = await mutator.db
          .select()
          .from(integrationOauthTokens)
          .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
        expect(token).toMatchObject({
          credentialRevision: 2,
          needsReauthAt: null,
          refreshRuntimeId: runtimeId,
        });
        expect(token?.refreshLeaseId).not.toBe(
          vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[4],
        );
        expect(token?.refreshLeaseUntil).toEqual(new Date(now + delay));
        expect(await job.claim(actor.db, { limit: 1, now: new Date(now) })).toEqual([]);
        await mutator.db
          .update(integrationOauthTokens)
          .set({ refreshLeaseUntil: new Date(Date.now() - 1000) })
          .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
        const [item] = await job.claim(actor.db, { limit: 1, now: new Date(now) });
        if (!item) throw new Error("transient refresh retry demand missing");
        await executeDueWorkItem(job, item);
        expect(vi.mocked(sendRuntimeCommand).mock.calls.at(-1)?.[4]).toBe(token?.refreshLeaseId);
      }
      await expectOriginalCredentials();
      expect(onMcpCredentialsChanged).not.toHaveBeenCalled();
      result = success;
      await mutator.db
        .update(integrationOauthTokens)
        .set({ refreshLeaseUntil: new Date(Date.now() - 1000) })
        .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
      const [item] = await job.claim(actor.db, { limit: 1, now: new Date(now) });
      if (!item) throw new Error("final transient refresh retry missing");
      await executeDueWorkItem(job, item);
      const ids = vi.mocked(sendRuntimeCommand).mock.calls.map((call) => call[4]);
      expect(new Set(ids).size).toBe(ids.length);
      const [stored] = await actor.db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
      expect(stored).toMatchObject({
        credentialRevision: 3,
        refreshLeaseId: null,
        refreshLeaseUntil: null,
        refreshRuntimeId: null,
      });
      expect(
        await getEnvelope(actor.db, {
          scope: "account",
          scopeId: target.integrationId,
          name: SECRET_NAMES.mcpOauthAccessToken,
        }),
      ).toEqual(success.ok ? success.value.accessToken : null);
      expect(onMcpCredentialsChanged).toHaveBeenCalledOnce();
    } finally {
      clock.mockRestore();
    }
  });

  for (const errorClass of ["discovery", "invalid"] as const) {
    it(`clears a completed ${errorClass} refresh lease without changing credentials`, async () => {
      result = { ok: false, error: { class: errorClass, message: errorClass } };
      expect(await refreshMcpOAuth(actor.db, target)).toBe(false);
      const [token] = await mutator.db
        .select()
        .from(integrationOauthTokens)
        .where(eq(integrationOauthTokens.accountIntegrationId, target.integrationId));
      expect(token).toMatchObject({
        credentialRevision: 2,
        refreshLeaseId: null,
        needsReauthAt: null,
      });
      expect(onMcpCredentialsChanged).not.toHaveBeenCalled();
      await expectOriginalCredentials();
    });
  }

  it("ignores a superseded token signal and handles the current token after an unrelated config revision", async () => {
    const userId = ulid();
    await actor.db.insert(users).values({ id: userId, name: "Member", email: "mcp@example.test" });
    await actor.db.insert(members).values({
      id: ulid(),
      organizationId: "mcp-race-account",
      userId,
      role: "admin",
      createdAt: new Date(),
    });
    const scaffold = await scaffoldTask(actor.db, { userId, accountId: "mcp-race-account" });
    await actor.db.insert(accountIntegrationProjects).values({
      accountId: "mcp-race-account",
      accountIntegrationId: target.integrationId,
      projectId: scaffold.projectId,
    });
    const incarnation = randomUUID();
    await actor.db
      .update(agents)
      .set({ runtimeId, executionGeneration: 4, turnIncarnationId: incarnation })
      .where(eq(agents.id, scaffold.coordinator.id));
    const signal = {
      type: "McpCredentialsStale",
      agentId: String(scaffold.coordinator.id),
      executionGeneration: 4,
      spawnIncarnationId: incarnation,
      integrationId: target.integrationId,
      alias: "mcp-race",
      credentialRevision: 1,
      reason: "unauthorized",
    } as const;
    await handleMcpCredentialsStale(actor.db, runtimeId, signal);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
    await nextMcpConfigRevision(actor.db);
    await nextMcpConfigRevision(actor.db);
    await handleMcpCredentialsStale(actor.db, runtimeId, { ...signal, credentialRevision: 2 });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    await handleMcpCredentialsStale(actor.db, runtimeId, { ...signal, credentialRevision: 2 });
    expect(sendRuntimeCommand).toHaveBeenCalledTimes(1);
    const [token] = await actor.db
      .select()
      .from(integrationOauthTokens)
      .where(
        and(
          eq(integrationOauthTokens.accountIntegrationId, target.integrationId),
          eq(integrationOauthTokens.credentialRevision, 3),
        ),
      );
    expect(token).toBeDefined();
  });
});
