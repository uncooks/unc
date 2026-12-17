import { createRemoteAutomation } from "@/server/git/remote-automation";
import { taskActionsContext } from "../helpers/action-envelope";
import { createRepositoryDeletion } from "@/server/engine/repository-deletion";
import { remoteHookDispatch } from "@/server/git/remote-hook-dispatch";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { decryptAppSecret } from "@/server/app-secrets";
import type { AppDb } from "@/server/db/client";
import {
  accounts,
  hardDeletionRequests,
  members,
  projectGitRemotes,
  projectHookCleanups,
  projects,
  projectWebhookRegistrations,
  remoteHookReconciles,
  users,
} from "@/server/db/schema";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { GitProviderError, GitProviderRateLimitedError } from "@/server/git/errors";
import { readProjectRemote } from "@/server/git/project-remotes";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { providerError } from "@/server/git/provider";
import { createRemoteHookCleanup, remoteHookCleanup } from "@/server/git/remote-hook-cleanup";
import type {
  PreparedRemoteHookAdmin,
  RemoteHookCleanupApi,
  RemoteHookCredentialWitness,
  RemoteHookDispatchApi,
  RemoteHookDispatchInput,
  RemoteHookOperation,
  RemoteHookOperationResults,
  RemoteHookRetryEnvelope,
  RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { createRemoteHookRegistration } from "@/server/git/remote-hook-registration";
import {
  armRemoteHookReconcile,
  createRemoteHookCleanupJob,
  createRemoteHookReconcileJob,
} from "@/server/git/remote-hook-jobs";
import {
  currentRemoteSelection,
  remoteConnections,
  remoteHasAppDelivery,
  requireRemoteSelection,
} from "@/server/git/remote-connection";
import { purgeRetiredWebhookRegistrations } from "@/server/git/webhook-registration";
import { WEBHOOK_EVENTS_VERSION } from "@/server/git/webhook-setup";
import { HOOK_CALLBACK_MISMATCH } from "@/server/runtime/protocol";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { sealTestSecret, seedAccount } from "../helpers/secrets";
import { must as assertPresent } from "../helpers/assert";

vi.mock("@/server/git/remote-connection", async (actual) => {
  const connection = await actual<typeof import("@/server/git/remote-connection")>();
  return {
    ...connection,
    currentRemoteSelection: vi.fn(),
    remoteConnections: vi.fn(),
    remoteHasAppDelivery: vi.fn(connection.remoteHasAppDelivery),
    requireRemoteSelection: vi.fn(connection.requireRemoteSelection),
  };
});

function must<T>(value: T | null | undefined): T {
  return assertPresent(value, "Missing hook fixture evidence");
}

const ACCOUNT = "org";
const PROJECT = "project";
const BASE_URL = "https://unc.example";
const repo = (id: string, provider: "github" | "gitlab"): RemoteHookTarget => {
  const origin = provider === "github" ? "https://github.com" : "https://gitlab.example";
  return {
    accountId: ACCOUNT,
    projectId: PROJECT,
    remoteId: id,
    provider,
    origin,
    forgeRepoId: id === "one" ? "11" : "12",
    repoUrl: `${origin}/org/${id}`,
  };
};

const witness = (
  kind: RemoteHookCredentialWitness["kind"],
  revision = 1,
): RemoteHookCredentialWitness => ({
  kind,
  integrationId: kind === "gitlab_bot" ? "bot" : "pat",
  lifecycleRevision: revision,
  accessRevision: 1,
  slot: {
    secretId: `${kind}-slot`,
    updatedAt: `2026-01-0${String(revision)}T00:00:00.000000Z`,
    kid: "key",
  },
});

type MockResult = RemoteHookOperationResults[keyof RemoteHookOperationResults];

describe("remote hook registration", () => {
  let db: AppDb;
  let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
  const send = vi.fn<(input: RemoteHookDispatchInput) => Promise<MockResult>>();
  const prepared = new Map<string, PreparedRemoteHookAdmin>();

  const cleanup: RemoteHookCleanupApi = {
    async recordTarget(tx, input) {
      const { target, callback, credentialWitness, installedGeneration, hookId, registrationId } =
        input;
      await tx
        .insert(projectHookCleanups)
        .values({
          id: randomUUID(),
          accountId: target.accountId,
          projectId: target.projectId,
          remoteProjectId: target.projectId,
          remoteId: target.remoteId,
          repoUrl: target.repoUrl,
          provider: target.provider,
          forgeRepoId: target.forgeRepoId,
          callbackUrl: callback.url,
          credentialWitness,
          installedGeneration,
          hookId,
          registrationId,
          dueAt: new Date(),
        })
        .onConflictDoNothing();
    },
    retirementStatus: () => Promise.resolve({ kind: "settled" }),
  };

  const dispatch: RemoteHookDispatchApi = {
    prepare: (_db, ref) => Promise.resolve(must(prepared.get(ref.remoteId))),
    async send<Op extends RemoteHookOperation>(
      _db: AppDb,
      input: RemoteHookDispatchInput & { operation: Op },
    ) {
      return (await send(input)) as RemoteHookOperationResults[Op["type"]];
    },
  };
  const registration = createRemoteHookRegistration(dispatch, cleanup);

  function cleanupJob() {
    const worker = createRemoteHookCleanup({
      dispatch,
      admission: {
        hasPending: () => Promise.resolve(false),
        cancelForDeletion: () => Promise.resolve(),
      },
    });
    return createRemoteHookCleanupJob(db, worker.worker, {
      resolveCleanupWitness: () => Promise.resolve(null),
    });
  }

  async function attach(ref: RemoteHookTarget, credentialWitness = witness("git_pat")) {
    await db.insert(projectGitRemotes).values({
      id: ref.remoteId,
      accountId: ref.accountId,
      projectId: ref.projectId,
      name: ref.remoteId,
      repoUrl: ref.repoUrl,
      repoUrlKey: new URL(ref.repoUrl).host + new URL(ref.repoUrl).pathname,
      defaultBranch: "main",
      gitProvider: ref.provider,
      origin: ref.origin,
      forgeRepoId: ref.forgeRepoId,
      state: "attached",
    });
    const { envelope } = await sealTestSecret(
      db,
      ref.accountId,
      "integration-token",
      gitTokenBinding(ref.repoUrl),
    );
    prepared.set(ref.remoteId, {
      target: ref,
      credentialWitness,
      anchor: {
        ...ref,
        defaultBranch: "main",
        purpose: "webhook_admin",
        kind: credentialWitness.kind === "git_pat" ? "pat" : "gitlab_bot",
        integrationId: credentialWitness.integrationId,
        lifecycleRevision: credentialWitness.lifecycleRevision,
        accessRevision: credentialWitness.accessRevision,
        installationId: null,
        slot: credentialWitness.slot,
        patMembershipExpiresAt: null,
        grant: null,
        expiresAt: null,
      },
      credential: {
        envelope,
        authScheme: ref.provider === "github" ? "github_token" : "gitlab_private_token",
        principal: credentialWitness.kind === "git_pat" ? "pat" : "gitlab_bot",
        authority: null,
        expiresAt: null,
        coverageFence: null,
      },
    });
  }

  async function installed(ref: RemoteHookTarget) {
    return must(await readProjectRemote(db, { ...ref, id: ref.remoteId }));
  }

  beforeEach(async () => {
    ({ db, pglite } = await createTestDatabase());
    vi.stubEnv("UNC_PUBLIC_URL", BASE_URL);
    vi.mocked(remoteConnections).mockResolvedValue([null]);
    vi.mocked(remoteHasAppDelivery).mockReset();
    send.mockReset();
    prepared.clear();
    await seedAccount(db, { id: ACCOUNT, slug: ACCOUNT });
    await db.insert(projects).values({ id: PROJECT, slug: PROJECT, accountId: ACCOUNT });
    await db.insert(users).values([
      { id: "owner", name: "Owner", email: "owner@example.test" },
      { id: "member", name: "Member", email: "member@example.test" },
    ]);
    await db.insert(members).values([
      {
        id: "owner-membership",
        organizationId: ACCOUNT,
        userId: "owner",
        role: "owner",
        createdAt: new Date(),
      },
      {
        id: "member-membership",
        organizationId: ACCOUNT,
        userId: "member",
        role: "member",
        createdAt: new Date(),
      },
    ]);
    vi.mocked(currentRemoteSelection).mockImplementation((_db, anchor) =>
      Promise.resolve({
        anchor,
        candidate: null,
        envelope: null,
        nowMs: Date.now(),
      }),
    );
  }, 120_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    await destroyTestDatabase(pglite);
  });

  it("binds GitLab negotiation to one owned attempt; rotation and a stale signed delivery cannot change it", async () => {
    const first = repo("one", "gitlab"),
      sibling = repo("two", "gitlab");
    await attach(first);
    await attach(sibling);
    const claimToken = randomUUID();
    await db.insert(remoteHookReconciles).values({
      remoteId: first.remoteId,
      projectId: first.projectId,
      claimToken,
      demandGeneration: 3,
      claimUntil: sql`clock_timestamp() + interval '1 minute'`,
    });
    const restore = { claimToken, demandGeneration: 3, marker: null };
    send.mockImplementation(async ({ operation, fence }) => {
      expect(fence.target).toEqual(first);
      expect(fence.kind).toBe("registration");
      if (fence.kind !== "registration") throw new Error("Wrong fence");
      expect(fence.restore).toEqual(restore);
      const [attempt] = await db
        .select()
        .from(projectWebhookRegistrations)
        .where(eq(projectWebhookRegistrations.id, fence.attemptId));
      expect(attempt?.credentialWitness).toMatchObject({ restore });
      if (operation.type === "registerWebhook") {
        expect(operation.registrationId).toBe(fence.attemptId);
        return { id: "9", signed: true, pendingActivation: true };
      }
      expect(attempt).toMatchObject({ state: "ready", webhookId: "9" });
      expect(operation).toMatchObject({
        type: "updateWebhookEvents",
        webhookId: "9",
      });
      if (operation.type !== "updateWebhookEvents") throw new Error("Wrong operation");
      expect(operation.secret).toMatch(/^whsec_/);
      return null;
    });
    await expect(registration.register(db, first, restore)).resolves.toBe("registered");
    const row = await installed(first);
    const secret = decryptAppSecret(
      { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: first.remoteId },
      must(row.webhookSecret),
    );
    expect(secret).toMatch(/^whsec_/);
    expect(await registration.status(db, first)).toMatchObject({
      isSet: true,
      source: "remote",
      authentication: "signed",
    });
    expect(await installed(sibling)).toMatchObject({ webhookId: null });
    expect(send.mock.calls.map(([call]) => call.operation.type)).toEqual([
      "registerWebhook",
      "updateWebhookEvents",
      "updateWebhookEvents",
    ]);
    const selected = must(prepared.get(first.remoteId));
    selected.credentialWitness = witness("git_pat", 2);
    selected.anchor.lifecycleRevision = 2;
    selected.anchor.slot = selected.credentialWitness.slot;
    await expect(registration.register(db, first, restore)).resolves.toBe("registered");

    await db
      .update(projectGitRemotes)
      .set({ webhookEventsVersion: 1 })
      .where(eq(projectGitRemotes.id, first.remoteId));
    const input = {
      version: 1,
      target: first,
      source: {
        kind: "direct",
        hookId: "9",
        installedGeneration: randomUUID(),
        callback: { route: "remote", url: must(row.webhookCallbackUrl) },
      },
      deliveryId: "d",
      event: "Push Hook",
      action: null,
      bodySha256: "0".repeat(64),
      receivedAt: new Date().toISOString(),
      payload: {},
    } satisfies RemoteHookRetryEnvelope;
    await registration.upgrade(db, input);
    expect(send).toHaveBeenCalledTimes(3);
    send.mockResolvedValueOnce(null);
    await registration.upgrade(db, {
      ...input,
      source: {
        ...input.source,
        installedGeneration: must(row.webhookInstalledGeneration),
      },
    });
    expect(send).toHaveBeenCalledTimes(4);
    expect(await installed(first)).toMatchObject({
      webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
      webhookInstalledGeneration: row.webhookInstalledGeneration,
    });
  });

  it.each([
    "callback GET denial",
    "disabled PUT denial",
    "enable PUT denial",
    "ambiguous activation",
    "throttled activation",
    "already enabled",
    "ambiguous cleanup",
    "locally refused cleanup",
    "another blocking candidate",
    "rearmed cleanup episode",
  ])("reconciles a PAT only after proven bot refusals: %s", async (scenario) => {
    const first = repo("one", "gitlab"),
      sibling = repo("two", "gitlab");
    const bot = witness("gitlab_bot", 2);
    await attach(first, bot);
    await attach(sibling, witness("gitlab_bot", 2));
    const original = must(prepared.get(first.remoteId));
    const pat = witness("git_pat", 3);
    let preferPat = false;
    async function selectCredential(connection: AppDbOrTx): Promise<PreparedRemoteHookAdmin> {
      const current = must(await readProjectRemote(connection, { ...first, id: first.remoteId }));
      return preferPat || current.webhookBotDenied
        ? {
            ...original,
            credentialWitness: pat,
            anchor: {
              ...original.anchor,
              kind: "pat",
              integrationId: pat.integrationId,
              lifecycleRevision: pat.lifecycleRevision,
              accessRevision: pat.accessRevision,
              slot: pat.slot,
            },
          }
        : original;
    }
    const select = vi
      .spyOn(dispatch, "prepare")
      .mockImplementation((connection) => selectCredential(connection));
    const requireSelection = vi.mocked(requireRemoteSelection);
    const previousSelection = must(requireSelection.getMockImplementation());
    requireSelection.mockImplementation(async (connection) => ({
      anchor: (await selectCredential(connection)).anchor,
      candidate: null,
      envelope: null,
      nowMs: Date.now(),
    }));
    const actual = createRemoteHookRegistration(dispatch, remoteHookCleanup);
    const reconcile = createRemoteHookReconcileJob(db, {
      registration: actual,
      cleanup: remoteHookCleanup,
    });
    const cleanupWorker = cleanupJob();
    const forbidden = (op: RemoteHookOperation, unsent = false) =>
      providerError(
        {
          class: "forbidden",
          message: "GitLab refused the hook operation",
          httpStatus: 403,
          ...(unsent ? { unsent: true } : {}),
        },
        "gitlab",
        op,
      );
    const denyCleanup = () =>
      send.mockImplementationOnce(
        ({ operation }) => Promise.reject(forbidden(operation, true)), // Bound callback GET, before DELETE.
      );
    async function runCleanup() {
      const [claimed] = await cleanupWorker.claim(db, { limit: 1 });
      const item = must(claimed);
      await cleanupWorker.complete(item, await cleanupWorker.run(item));
    }

    try {
      const firstUpdate = scenario === "callback GET denial" || scenario === "disabled PUT denial";
      const fallback = firstUpdate || scenario === "enable PUT denial";
      send.mockResolvedValueOnce({ id: "disabled-bot-hook", pendingActivation: true });
      if (!firstUpdate) send.mockResolvedValueOnce(null);
      send.mockImplementationOnce(({ operation }) => {
        if (scenario === "ambiguous activation")
          throw new GitProviderError("Activation response was lost", 403, "ambiguous");
        if (scenario === "throttled activation")
          throw new GitProviderRateLimitedError("Activation throttled", 403);
        if (scenario === "already enabled") {
          vi.mocked(currentRemoteSelection).mockRejectedValueOnce(new CoverageChangedError());
          return Promise.resolve(null);
        }
        throw forbidden(operation, scenario === "callback GET denial");
      });
      await db.transaction((tx) => armRemoteHookReconcile(tx, first));
      const [firstClaim] = await reconcile.claim(db, { limit: 1 });
      const begin = must(firstClaim);
      await reconcile.complete(begin, await reconcile.run(begin));

      const [candidate] = await db.select().from(projectHookCleanups);
      expect(candidate).toMatchObject({
        remoteId: first.remoteId,
        hookId: "disabled-bot-hook",
        credentialWitness: bot,
        installedGeneration: null,
      });
      expect(send.mock.calls.map(([call]) => call.operation.type)).toEqual([
        "registerWebhook",
        "updateWebhookEvents",
        ...(firstUpdate ? [] : ["updateWebhookEvents"]),
      ]);
      const refused = send.mock.calls.at(-1)?.[0].operation;
      expect(refused).toMatchObject({
        type: "updateWebhookEvents",
        webhookId: "disabled-bot-hook",
      });
      if (refused?.type === "updateWebhookEvents")
        expect(refused.disabled === true).toBe(firstUpdate);
      const [journal] = await db.select().from(projectWebhookRegistrations);
      const exact = must(journal);
      const activationDenied = ![
        "ambiguous activation",
        "throttled activation",
        "already enabled",
      ].includes(scenario);
      expect(exact.state).toBe("retired");
      expect(exact.failedAt !== null).toBe(activationDenied);
      if (activationDenied) expect(candidate?.id).toBe(exact.id);
      expect((await installed(first)).webhookBotDenied).toEqual(
        activationDenied ? { integrationId: "bot", lifecycleRevision: 2 } : null,
      );
      if (scenario === "ambiguous cleanup")
        send.mockRejectedValueOnce(new GitProviderError("Cleanup response lost", 403, "ambiguous"));
      else if (scenario === "locally refused cleanup")
        send.mockRejectedValueOnce(
          new GitProviderError("Local refusal", 403, "forbidden", {
            mutationUnsent: true,
          }),
        );
      else if (scenario === "rearmed cleanup episode") send.mockResolvedValueOnce(null);
      else denyCleanup();
      await runCleanup();
      expect(send.mock.calls.at(-1)?.[0]).toMatchObject({
        fence: { kind: "cleanup", credentialWitness: bot },
        operation: { type: "deleteWebhook", webhookId: "disabled-bot-hook" },
      });

      const exactCleanup = {
        target: first,
        hookId: "disabled-bot-hook",
        callback: { route: "remote" as const, url: must(must(candidate).callbackUrl) },
        credentialWitness: bot,
        installedGeneration: null,
      };
      if (scenario === "another blocking candidate" || scenario === "rearmed cleanup episode") {
        await db.transaction((tx) =>
          remoteHookCleanup.recordTarget(tx, {
            ...exactCleanup,
            hookId:
              scenario === "rearmed cleanup episode" ? exactCleanup.hookId : "another-candidate",
          }),
        );
        denyCleanup();
        await runCleanup();
      }

      await purgeRetiredWebhookRegistrations(db, PROJECT);
      const [retainedProof] = await db.select().from(projectWebhookRegistrations);
      expect(retainedProof?.id).toBe(exact.id);
      if (scenario === "rearmed cleanup episode") expect(retainedProof?.failedAt).toBeNull();
      const [settled] = await db
        .select()
        .from(projectHookCleanups)
        .where(eq(projectHookCleanups.id, must(candidate).id));
      expect(settled).toMatchObject({
        outcome: null,
        credentialWitness: bot,
        retryLastError: ["ambiguous cleanup", "locally refused cleanup"].includes(scenario)
          ? "hook_credential_unavailable"
          : "hook_admin_denied",
        manualBlock: { code: "credential_unavailable" },
      });

      preferPat = !fallback; // Negative cases can also acquire an eligible PAT independently.
      const [demand] = await db.select().from(remoteHookReconciles);
      const next = new Date(Math.max(must(must(demand).dueAt).getTime(), Date.now()) + 1);
      const [retry] = await reconcile.claim(db, { now: next, limit: 1 });
      const second = must(retry);
      const calls = send.mock.calls.length;
      if (fallback) send.mockResolvedValueOnce({ id: "pat-hook" });
      await reconcile.complete(second, await reconcile.run(second));
      if (fallback) {
        expect(send.mock.calls.slice(calls)).toMatchObject([
          [{ fence: { credentialWitness: pat }, operation: { type: "registerWebhook" } }],
        ]);
        expect(await installed(first)).toMatchObject({
          webhookId: "pat-hook",
          webhookRegistrarKind: "git_pat",
        });
        await expect(actual.status(db, first)).resolves.toMatchObject({
          manualBlock: { owner: { kind: "cleanup", cleanupId: must(candidate).id } },
        });
      } else {
        expect(send).toHaveBeenCalledTimes(calls);
        expect(await installed(first)).toMatchObject({ webhookId: null });
      }
      expect(await installed(sibling)).toMatchObject({ webhookId: null, webhookBotDenied: null });
    } finally {
      select.mockRestore();
      requireSelection.mockImplementation(previousSelection);
    }
  });

  it("keeps a GitLab 403 rate limit on the same registrar for create, activation, and update", async () => {
    const first = repo("one", "gitlab");
    const bot = witness("gitlab_bot");
    await attach(first, bot);
    const registration = createRemoteHookRegistration(dispatch, remoteHookCleanup);
    const throttled = new GitProviderRateLimitedError("Retry after delay", 403);
    send.mockRejectedValueOnce(throttled);
    await expect(registration.register(db, first)).rejects.toBe(throttled);
    expect(await installed(first)).toMatchObject({ webhookId: null, webhookBotDenied: null });
    const [createAttempt] = await db.select().from(projectWebhookRegistrations);
    expect(createAttempt).toMatchObject({ state: "retired", manualBlock: null });

    send
      .mockResolvedValueOnce({ id: "disabled", pendingActivation: true })
      .mockRejectedValueOnce(throttled);
    await expect(registration.register(db, first)).rejects.toBe(throttled);
    expect(await installed(first)).toMatchObject({ webhookId: null, webhookBotDenied: null });
    const cleanupWorker = cleanupJob();
    const [claim] = await cleanupWorker.claim(db, { limit: 1 });
    const candidate = must(claim);
    expect(candidate.row).toMatchObject({ hookId: "disabled", credentialWitness: bot });
    send.mockResolvedValueOnce(null);
    await cleanupWorker.complete(candidate, await cleanupWorker.run(candidate));
    send.mockResolvedValueOnce({ id: "live" });
    await expect(registration.register(db, first)).resolves.toBe("registered");
    const row = await installed(first);
    await db
      .update(projectGitRemotes)
      .set({ webhookEventsVersion: 1 })
      .where(eq(projectGitRemotes.id, first.remoteId));
    const delivery: RemoteHookRetryEnvelope = {
      version: 1,
      target: first,
      source: {
        kind: "direct",
        hookId: "live",
        installedGeneration: must(row.webhookInstalledGeneration),
        callback: { route: "remote", url: must(row.webhookCallbackUrl) },
      },
      deliveryId: "throttled",
      event: "Push Hook",
      action: null,
      bodySha256: "0".repeat(64),
      receivedAt: new Date().toISOString(),
      payload: {},
    };
    send.mockRejectedValueOnce(
      new GitProviderError("Retry after delay", 403, "forbidden", {
        wireDetail: { providerClass: "rate_limited", httpStatus: 403 },
      }),
    );
    await expect(registration.upgrade(db, delivery)).rejects.toThrow("Retry after delay");
    expect(await installed(first)).toMatchObject({
      webhookEventsVersion: 1,
      webhookId: "live",
      webhookBotDenied: null,
    });
    expect(
      send.mock.calls.every(([call]) => call.fence.credentialWitness.kind === "gitlab_bot"),
    ).toBe(true);
    await expect(registration.status(db, first)).resolves.toMatchObject({ manualBlock: null });
  });

  it("retains an expired dispatch lease on an unsent runtime refusal", async () => {
    const first = repo("one", "github");
    await attach(first);
    const refusal = new RuntimeRequiredError(undefined, { mutationUnsent: true });
    send.mockImplementationOnce(async ({ fence }) => {
      if (fence.kind !== "registration") throw new Error("Expected a registration");
      await db
        .update(projectWebhookRegistrations)
        .set({
          providerDispatchStartedAt: sql`clock_timestamp() - interval '2 minutes'`,
          providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 minute'`,
        })
        .where(eq(projectWebhookRegistrations.id, fence.attemptId));
      throw refusal;
    });
    await expect(registration.register(db, first)).rejects.toBe(refusal);
    const [leased] = await db.select().from(projectWebhookRegistrations);
    expect(leased?.state).toBe("retired");
    expect(leased?.providerDispatchLeaseUntil).toBeInstanceOf(Date);
  });

  it.each(["interrupted", "lost"])(
    "exposes exact manual recovery for %s retirement DELETE",
    async (mode) => {
      const ref = repo("one", "github");
      await attach(ref);
      const job = cleanupJob();
      await db.transaction((tx) =>
        cleanup.recordTarget(tx, {
          target: ref,
          callback: { route: "remote", url: BASE_URL + "/api/webhooks/project/one" },
          credentialWitness: witness("git_pat"),
          hookId: "17",
          installedGeneration: null,
        }),
      );
      await db.update(projectGitRemotes).set({ state: "retiring" });
      const item = must((await job.claim(db, { limit: 1 }))[0]);
      await db.update(projectHookCleanups).set({
        providerDispatchStartedAt: new Date(1),
        providerDispatchLeaseUntil: new Date(2),
        ...(mode === "interrupted" ? { claimUntil: new Date(3) } : {}),
      });
      if (mode === "lost") {
        send.mockRejectedValueOnce(new GitProviderError("Lost ack", 408, "deadline"));
        await job.complete(item, await job.run(item));
      }
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
      const block = must((await registration.status(db, ref)).manualBlock);
      expect(block.code).toBe("cleanup_unconfirmed");
      const ack = {
        ...ref,
        ...block.owner,
        actorUserId: "owner",
        evidence: "Verified deletion on original repository",
      };
      expect(
        await registration.acknowledgeManualResolution(db, { ...ack, generation: randomUUID() }),
      ).toBe(false);
      expect(
        await registration.acknowledgeManualResolution(db, {
          ...ack,
          generation: block.generation,
        }),
      ).toBe(true);
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
      expect(send).toHaveBeenCalledTimes(mode === "lost" ? 1 : 0);
    },
  );

  it.each(["github", "gitlab", "retiring", "native"] as const)(
    "rearms idle direct registration only for attached ownership (%s)",
    async (mode) => {
      const ref = repo("one", mode === "gitlab" ? "gitlab" : "github");
      await attach(ref);
      await db
        .insert(remoteHookReconciles)
        .values({ remoteId: ref.remoteId, projectId: PROJECT, demandGeneration: 3 });
      send.mockRejectedValueOnce(new GitProviderError("Lost ack", null, "ambiguous"));
      if (mode === "gitlab") {
        await expect(registration.register(db, ref)).rejects.toThrow("Lost ack");
        await db.update(projectWebhookRegistrations).set({ createdAt: new Date(1) });
        send.mockResolvedValueOnce({ id: null });
      }
      await expect(registration.register(db, ref)).resolves.toBe("manual");
      const block = must((await registration.status(db, ref)).manualBlock);
      expect(block.code).toBe("registration_unconfirmed");
      if (mode === "retiring") await db.update(projectGitRemotes).set({ state: "retiring" });
      if (mode === "native")
        vi.mocked(remoteConnections).mockResolvedValue([
          {
            kind: "github_app",
            integrationId: "app",
            label: "App",
            ready: true,
            problems: [],
            warnings: [],
            branchRules: "unchecked",
            sshReady: true,
          },
        ]);
      expect((await db.select().from(remoteHookReconciles))[0]?.dueAt).toBeNull();
      expect(
        await registration.acknowledgeManualResolution(db, {
          ...ref,
          ...block.owner,
          actorUserId: "owner",
          generation: block.generation,
          evidence: "Verified deletion on original repository",
        }),
      ).toBe(true);
      const [demand] = await db.select().from(remoteHookReconciles);
      if (mode === "retiring" || mode === "native")
        expect(demand).toMatchObject({ demandGeneration: 3, dueAt: null });
      else expect(demand).toMatchObject({ demandGeneration: 4, dueAt: expect.any(Date) as Date });
    },
  );

  it("only retries proven-unsent GitHub POST; lost replies need an exact authorized acknowledgement", async () => {
    const first = repo("one", "github"),
      second = repo("two", "github");
    await attach(first);
    await attach(second);
    send.mockRejectedValueOnce(
      new GitProviderError("Bind timeout", null, "deadline", { mutationUnsent: true }),
    );
    await expect(registration.register(db, first)).rejects.toThrow("Bind timeout");
    send.mockRejectedValueOnce(new GitProviderError("Lost ack", null, "deadline"));
    await expect(registration.register(db, first)).resolves.toBe("manual");
    await expect(registration.register(db, first)).resolves.toBe("manual");
    expect(send).toHaveBeenCalledTimes(2);
    const block = must((await registration.status(db, first)).manualBlock);
    expect(block.code).toBe("registration_unconfirmed");
    if (block.owner.kind !== "registration") throw new Error("Wrong manual owner");
    const ack = {
      ...first,
      ...block.owner,
      generation: block.generation,
      evidence: "Verified in repository hook settings",
      actorUserId: "owner",
    };
    await expect(
      registration.acknowledgeManualResolution(db, { ...ack, actorUserId: "member" }),
    ).resolves.toBe(false);
    await expect(
      registration.acknowledgeManualResolution(db, { ...ack, generation: randomUUID() }),
    ).resolves.toBe(false);
    await expect(
      registration.acknowledgeManualResolution(db, { ...ack, remoteId: second.remoteId }),
    ).resolves.toBe(false);
    await db
      .update(projectWebhookRegistrations)
      .set({ providerDispatchLeaseUntil: sql`clock_timestamp() + interval '1 minute'` })
      .where(eq(projectWebhookRegistrations.id, ack.attemptId));
    await expect(registration.acknowledgeManualResolution(db, ack)).resolves.toBe(false);
    await db
      .update(projectWebhookRegistrations)
      .set({ providerDispatchLeaseUntil: sql`clock_timestamp() - interval '1 minute'` })
      .where(eq(projectWebhookRegistrations.id, ack.attemptId));
    await expect(registration.acknowledgeManualResolution(db, ack)).resolves.toBe(true);
    expect(await registration.status(db, first)).toMatchObject({ manualBlock: null });
    await expect(registration.acknowledgeManualResolution(db, ack)).resolves.toBe(false);
    send.mockResolvedValueOnce({ id: "new" });
    await expect(registration.register(db, first)).resolves.toBe("registered");
    expect(send.mock.calls.every(([call]) => call.operation.type === "registerWebhook")).toBe(true);
    expect(await installed(second)).toMatchObject({ webhookId: null });
  });

  it.each(["late", "manual", "live", "manual-stale", "native"])(
    "restores PAT delivery after GitHub App cleanup: %s",
    async (mode) => {
      const ref = repo("one", "github");
      await attach(ref);
      const actual = createRemoteHookRegistration(dispatch, remoteHookCleanup);
      const reconcile = createRemoteHookReconcileJob(db, {
        registration: actual,
        cleanup: remoteHookCleanup,
      });
      const job = cleanupJob();
      const demand = async () => must((await db.select().from(remoteHookReconciles))[0]);
      const run = async () => {
        const item = must((await reconcile.claim(db, { limit: 1 }))[0]);
        await reconcile.complete(item, await reconcile.run(item));
      };
      send.mockResolvedValueOnce({ id: "old" });
      expect(await actual.register(db, ref)).toBe("registered");
      const pat = must(prepared.get(ref.remoteId)).anchor;
      let app = true;
      const selection = vi.mocked(requireRemoteSelection);
      const previous = must(selection.getMockImplementation());
      selection.mockImplementation((_db, _ref, purpose) =>
        Promise.resolve({
          anchor:
            app && purpose === "automation"
              ? {
                  ...pat,
                  purpose,
                  kind: "github_app" as const,
                  integrationId: "app",
                  installationId: "42",
                  slot: null,
                }
              : pat,
          candidate: null,
          envelope: null,
          nowMs: Date.now(),
        }),
      );
      try {
        await db.transaction((tx) => armRemoteHookReconcile(tx, ref));
        await run();
        expect(await installed(ref)).toMatchObject({
          webhookId: "old",
          webhookCutoverIntegrationId: "app",
          webhookReplacementPendingAt: null,
        });
        const item = must((await job.claim(db, { limit: 1 }))[0]);
        send.mockResolvedValueOnce(null);
        const result = await job.run(item);
        await db.update(projectHookCleanups).set({
          providerDispatchStartedAt: new Date(1),
          providerDispatchLeaseUntil: new Date(2),
          ...(mode === "live" ? {} : { claimUntil: new Date(3) }),
        });
        app = mode === "native";
        if (mode !== "live") {
          expect(await job.claim(db, { limit: 1 })).toEqual([]);
          const block = must((await actual.status(db, ref)).manualBlock);
          expect(block.code).toBe("cleanup_unconfirmed");
          if (!app) {
            await db.transaction((tx) => armRemoteHookReconcile(tx, ref));
            await run();
          }
          expect((await demand()).dueAt).toBeNull();
          expect((await installed(ref)).webhookReplacementPendingAt).toBeNull();
          if (mode.startsWith("manual")) {
            if (mode === "manual-stale")
              await db.update(projectGitRemotes).set({ webhookInstalledGeneration: randomUUID() });
            expect(
              await actual.acknowledgeManualResolution(db, {
                ...ref,
                ...block.owner,
                actorUserId: "owner",
                generation: block.generation,
                evidence: "Verified old PAT hook removed",
              }),
            ).toBe(true);
          }
        }
        if (!mode.startsWith("manual")) vi.mocked(remoteHasAppDelivery).mockResolvedValueOnce(app);
        await job.complete(item, result);
        expect((await actual.status(db, ref)).manualBlock).toBeNull();
        if (app || mode === "manual-stale") {
          expect((await demand()).dueAt).toBeNull();
          return;
        }
        expect((await demand()).dueAt).toBeInstanceOf(Date);
        send.mockResolvedValueOnce({ id: "new" });
        await run();
        expect(await installed(ref)).toMatchObject({
          webhookId: "new",
          webhookCutoverIntegrationId: null,
          webhookReplacementPendingAt: null,
          webhookRegistrarKind: "git_pat",
        });
        expect(send.mock.calls.map(([call]) => call.operation.type)).toEqual([
          "registerWebhook",
          "deleteWebhook",
          "registerWebhook",
        ]);
      } finally {
        selection.mockImplementation(previous);
      }
    },
  );

  it.each(["direct", "retiring", "project", "account", "native", "replaced"])(
    "settles a delayed installed-hook DELETE after replacement demand parks: %s",
    async (mode) => {
      const ref = repo("one", mode === "native" ? "github" : "gitlab");
      await attach(ref, witness(mode === "native" ? "git_pat" : "gitlab_bot"));
      const actual = createRemoteHookRegistration(dispatch, remoteHookCleanup);
      const reconcile = createRemoteHookReconcileJob(db, {
        registration: actual,
        cleanup: remoteHookCleanup,
      });
      send.mockResolvedValueOnce({ id: "old" });
      expect(await actual.register(db, ref)).toBe("registered");
      const original = must(prepared.get(ref.remoteId));
      const pat = { ...witness("git_pat", 2), integrationId: "new-pat" };
      const next = {
        ...original,
        credentialWitness: pat,
        anchor: {
          ...original.anchor,
          kind: "pat" as const,
          integrationId: pat.integrationId,
          lifecycleRevision: pat.lifecycleRevision,
          slot: pat.slot,
        },
      };
      prepared.set(ref.remoteId, next);
      await expect(actual.register(db, ref)).rejects.toHaveProperty(
        "name",
        "RemoteHookRegistrationPendingError",
      );
      const job = cleanupJob();
      const item = must((await job.claim(db, { limit: 1 }))[0]);
      send.mockResolvedValueOnce(null);
      const result = await job.run(item);
      await db.update(projectHookCleanups).set({
        providerDispatchStartedAt: new Date(1),
        providerDispatchLeaseUntil: new Date(2),
        claimUntil: new Date(3),
      });
      expect(await job.claim(db, { limit: 1 })).toEqual([]);
      expect((await actual.status(db, ref)).manualBlock?.code).toBe("cleanup_unconfirmed");
      await db.transaction((tx) => armRemoteHookReconcile(tx, ref));
      const demand = async () => must((await db.select().from(remoteHookReconciles))[0]);
      const run = async () => {
        vi.mocked(requireRemoteSelection).mockResolvedValueOnce({
          anchor: next.anchor,
          candidate: null,
          envelope: null,
          nowMs: Date.now(),
        });
        const claim = must((await reconcile.claim(db, { limit: 1 }))[0]);
        await reconcile.complete(claim, await reconcile.run(claim));
      };
      if (mode === "native") {
        await db.update(remoteHookReconciles).set({ dueAt: null });
        vi.mocked(remoteHasAppDelivery).mockResolvedValueOnce(true);
      } else await run();
      expect((await demand()).dueAt).toBeNull();
      if (mode === "retiring") await db.update(projectGitRemotes).set({ state: "retiring" });
      if (mode === "account") await db.update(accounts).set({ deletionStartedAt: new Date() });
      if (mode === "project")
        await db.update(projects).set({ canvasDeletionStartedAt: new Date() });
      if (mode === "replaced")
        await db.update(projectGitRemotes).set({ webhookInstalledGeneration: randomUUID() });
      await job.complete(item, result);
      expect((await db.select().from(projectHookCleanups))[0]).toMatchObject({
        outcome: "deleted",
        manualBlock: null,
      });
      if (mode !== "direct") {
        expect((await demand()).dueAt).toBeNull();
        return;
      }
      expect((await demand()).dueAt).toBeInstanceOf(Date);
      send.mockResolvedValueOnce({ id: "new" });
      await run();
      expect(await installed(ref)).toMatchObject({
        webhookId: "new",
        webhookReplacementPendingAt: null,
      });
      expect(send.mock.calls.map(([call]) => call.operation.type)).toEqual([
        "registerWebhook",
        "deleteWebhook",
        "registerWebhook",
      ]);
    },
  );

  it("keeps denied old GitLab hook cleanup with its bot across PAT fallback and acknowledgement", async () => {
    const first = repo("one", "gitlab"),
      second = repo("two", "gitlab");
    await attach(first, witness("gitlab_bot"));
    await attach(second, witness("gitlab_bot"));
    send.mockResolvedValueOnce({ id: "9" }).mockResolvedValueOnce({ id: "9" });
    await registration.register(db, first);
    await registration.register(db, second);
    await db
      .update(projectGitRemotes)
      .set({ webhookReplacementPendingAt: new Date() })
      .where(eq(projectGitRemotes.id, first.remoteId));
    await expect(registration.register(db, first)).rejects.toHaveProperty(
      "name",
      "RemoteHookRegistrationPendingError",
    );
    const [old] = await db.select().from(projectHookCleanups);
    const oldTarget = must(old);
    expect(oldTarget).toMatchObject({
      remoteId: first.remoteId,
      hookId: "9",
      credentialWitness: witness("gitlab_bot"),
    });
    const generation = randomUUID();
    await db
      .update(projectHookCleanups)
      .set({
        retryLastError: "hook_admin_denied",
        completedAt: new Date(),
        outcome: "gave_up",
        manualBlock: { code: "credential_unavailable", generation },
      })
      .where(eq(projectHookCleanups.id, oldTarget.id));

    const original = must(prepared.get(first.remoteId));
    const pat = witness("git_pat");
    const spied = vi
      .spyOn(dispatch, "prepare")
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce({
        ...original,
        credentialWitness: pat,
        anchor: {
          ...original.anchor,
          kind: "pat",
          integrationId: pat.integrationId,
          slot: pat.slot,
        },
      });
    try {
      send.mockResolvedValueOnce({ id: "10" });
      await expect(registration.register(db, first)).resolves.toBe("registered");
    } finally {
      spied.mockRestore();
    }

    expect(await installed(first)).toMatchObject({
      webhookId: "10",
      webhookRegistrarKind: "git_pat",
      webhookBotDenied: { integrationId: "bot", lifecycleRevision: 1 },
    });
    expect(await installed(second)).toMatchObject({
      webhookId: "9",
      webhookRegistrarKind: "gitlab_bot",
      webhookBotDenied: null,
    });
    expect(send.mock.calls.every(([call]) => call.operation.type === "registerWebhook")).toBe(true);
    const block = must((await registration.status(db, first)).manualBlock);
    expect(block.code).toBe("credential_unavailable");
    expect(await registration.status(db, second)).toMatchObject({ manualBlock: null });
    if (block.owner.kind !== "cleanup") throw new Error("Wrong manual owner");
    const ack = {
      ...first,
      ...block.owner,
      generation: block.generation,
      evidence: "Verified removal of old hook",
      actorUserId: "owner",
    };
    await expect(
      registration.acknowledgeManualResolution(db, { ...ack, remoteId: second.remoteId }),
    ).resolves.toBe(false);
    await db
      .update(projectHookCleanups)
      .set({
        claimToken: randomUUID(),
        claimUntil: sql`clock_timestamp() + interval '1 minute'`,
      })
      .where(eq(projectHookCleanups.id, ack.cleanupId));
    await expect(registration.acknowledgeManualResolution(db, ack)).resolves.toBe(false);
    await db
      .update(projectHookCleanups)
      .set({
        claimUntil: sql`clock_timestamp() - interval '1 minute'`,
      })
      .where(eq(projectHookCleanups.id, ack.cleanupId));
    await expect(registration.acknowledgeManualResolution(db, ack)).resolves.toBe(true);
    expect(await registration.status(db, first)).toMatchObject({ manualBlock: null });
    expect(await installed(first)).toMatchObject({ webhookId: "10" });
  });

  it("recovers only an owned GitLab marker before allowing another create", async () => {
    const first = repo("one", "gitlab");
    await attach(first);
    send.mockRejectedValueOnce(new GitProviderError("Lost ack", null, "ambiguous"));
    await expect(registration.register(db, first)).rejects.toThrow("Lost ack");
    const [ambiguous] = await db.select().from(projectWebhookRegistrations);
    expect(ambiguous).toMatchObject({ state: "unknown", manualBlock: null });
    await db
      .update(projectWebhookRegistrations)
      .set({ createdAt: sql`clock_timestamp() - interval '10 minutes'` })
      .where(eq(projectWebhookRegistrations.id, must(ambiguous).id));
    send.mockResolvedValueOnce({ id: "9" });
    await expect(registration.register(db, first)).rejects.toHaveProperty(
      "name",
      "RemoteHookRegistrationPendingError",
    );
    expect(send.mock.calls[1]?.[0].operation).toMatchObject({
      type: "findWebhookRegistration",
      registrationId: ambiguous?.id,
      expectedRepositoryId: "11",
      webhookUrl: `${BASE_URL}/api/webhooks/${PROJECT}/one`,
    });
    const [target] = await db.select().from(projectHookCleanups);
    expect(target).toMatchObject({
      hookId: "9",
      remoteId: "one",
      credentialWitness: witness("git_pat"),
    });
    await expect(registration.register(db, first)).rejects.toHaveProperty(
      "name",
      "RemoteHookRegistrationPendingError",
    );
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("parks a retargeted GitLab marker after lost POST without adopting or deleting it", async () => {
    const first = repo("one", "gitlab"),
      sibling = repo("two", "gitlab");
    await attach(first);
    await attach(sibling);
    send.mockRejectedValueOnce(new GitProviderError("Lost ack", null, "ambiguous"));
    await expect(registration.register(db, first)).rejects.toThrow("Lost ack");
    const [unknown] = await db.select().from(projectWebhookRegistrations);
    expect(unknown).toMatchObject({ state: "unknown", manualBlock: null });
    await db
      .update(projectWebhookRegistrations)
      .set({ createdAt: sql`clock_timestamp() - interval '10 minutes'` })
      .where(eq(projectWebhookRegistrations.id, must(unknown).id));
    send.mockRejectedValueOnce(
      new GitProviderError(HOOK_CALLBACK_MISMATCH, null, "invalid", {
        mutationUnsent: true,
      }),
    );
    await expect(registration.register(db, first)).resolves.toBe("manual");
    const block = must((await registration.status(db, first)).manualBlock);
    expect(block.code).toBe("callback_changed");
    if (block.owner.kind !== "registration") throw new Error("Wrong manual owner");
    expect(block.owner.attemptId).toBe(unknown?.id);
    expect(await registration.status(db, sibling)).toMatchObject({ manualBlock: null });
    await expect(registration.register(db, first)).resolves.toBe("manual");
    expect(send.mock.calls.map(([call]) => call.operation.type)).toEqual([
      "registerWebhook",
      "findWebhookRegistration",
    ]);
    expect(await db.select().from(projectHookCleanups)).toEqual([]);
    expect(await installed(first)).toMatchObject({ webhookId: null });
    await expect(
      registration.acknowledgeManualResolution(db, {
        ...first,
        ...block.owner,
        generation: block.generation,
        actorUserId: "owner",
        evidence: "Verified retargeted hook in repository settings",
      }),
    ).resolves.toBe(true);
    expect(await registration.status(db, first)).toMatchObject({ manualBlock: null });
  });

  it.each(["attached", "retiring", "project deletion", "account deletion"] as const)(
    "rearms an existing restore demand only for an attached live owner (%s)",
    async (state) => {
      const first = repo("one", "github"),
        second = repo("two", "github");
      await attach(first);
      await attach(second);
      await db
        .update(projectGitRemotes)
        .set({ webhookCutoverIntegrationId: "app-original" })
        .where(eq(projectGitRemotes.id, first.remoteId));
      await db.insert(remoteHookReconciles).values([
        { remoteId: first.remoteId, projectId: PROJECT, demandGeneration: 3 },
        { remoteId: second.remoteId, projectId: PROJECT, demandGeneration: 8 },
      ]);
      send.mockRejectedValueOnce(new GitProviderError("Lost ack", null, "ambiguous"));
      await expect(registration.register(db, first)).resolves.toBe("manual");
      const block = must((await registration.status(db, first)).manualBlock);
      if (block.owner.kind !== "registration") throw new Error("Wrong manual owner");
      if (state === "retiring")
        await db
          .update(projectGitRemotes)
          .set({ state })
          .where(eq(projectGitRemotes.id, first.remoteId));
      if (state === "project deletion")
        await db
          .update(projects)
          .set({ canvasDeletionStartedAt: new Date() })
          .where(eq(projects.id, PROJECT));
      if (state === "account deletion")
        await db
          .update(accounts)
          .set({ deletionStartedAt: new Date() })
          .where(eq(accounts.id, ACCOUNT));
      await expect(
        registration.acknowledgeManualResolution(db, {
          ...first,
          ...block.owner,
          generation: block.generation,
          actorUserId: "owner",
          evidence: "Verified removal of outstanding hook",
        }),
      ).resolves.toBe(true);
      const demands = await db.select().from(remoteHookReconciles);
      const restore = must(demands.find(({ remoteId }) => remoteId === first.remoteId));
      expect(restore.demandGeneration).toBe(state === "attached" ? 4 : 3);
      if (state === "attached") expect(restore.dueAt).toBeInstanceOf(Date);
      else expect(restore.dueAt).toBeNull();
      expect(demands.find(({ remoteId }) => remoteId === second.remoteId)).toMatchObject({
        demandGeneration: 8,
        dueAt: null,
      });
    },
  );

  it("rearms restoration after manual acknowledgement of the exact old App-cutover cleanup", async () => {
    const first = repo("one", "github");
    await attach(first);
    send.mockResolvedValueOnce({ id: "legacy" });
    await expect(registration.register(db, first)).resolves.toBe("registered");
    const row = await installed(first);
    await db
      .update(projectGitRemotes)
      .set({ webhookCutoverIntegrationId: "app-original" })
      .where(eq(projectGitRemotes.id, first.remoteId));
    await db.insert(remoteHookReconciles).values({
      remoteId: first.remoteId,
      projectId: PROJECT,
      demandGeneration: 3,
      retryGaveUpAt: new Date(),
      retryAttempts: 2,
    });
    const cleanupId = randomUUID();
    await db.insert(projectHookCleanups).values({
      id: cleanupId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      remoteProjectId: PROJECT,
      remoteId: first.remoteId,
      repoUrl: first.repoUrl,
      provider: first.provider,
      forgeRepoId: first.forgeRepoId,
      hookId: "legacy",
      callbackUrl: row.webhookCallbackUrl,
      installedGeneration: row.webhookInstalledGeneration,
      credentialWitness: row.webhookCredentialWitness,
      completedAt: new Date(),
      outcome: "gave_up",
      manualBlock: { code: "credential_unavailable", generation: randomUUID() },
    });
    const block = must((await registration.status(db, first)).manualBlock);
    if (block.owner.kind !== "cleanup") throw new Error("Wrong manual owner");
    await expect(
      registration.acknowledgeManualResolution(db, {
        ...first,
        ...block.owner,
        generation: block.generation,
        actorUserId: "owner",
        evidence: "Verified previous hook removal in provider settings",
      }),
    ).resolves.toBe(true);
    expect(await installed(first)).toMatchObject({
      webhookId: null,
      webhookCutoverIntegrationId: "app-original",
    });
    const [restore] = await db.select().from(remoteHookReconciles);
    expect(restore).toMatchObject({ demandGeneration: 4, retryAttempts: 0, retryGaveUpAt: null });
    expect(restore?.dueAt).toBeInstanceOf(Date);
  });

  it("fences stale reconcile demand before send and refuses a prepared sibling", async () => {
    const first = repo("one", "github"),
      second = repo("two", "github");
    await attach(first);
    await attach(second);
    const claimToken = randomUUID();
    await db.insert(remoteHookReconciles).values({
      remoteId: first.remoteId,
      projectId: first.projectId,
      claimToken,
      demandGeneration: 3,
      claimUntil: sql`clock_timestamp() + interval '1 minute'`,
    });
    await expect(
      registration.register(db, first, { claimToken, demandGeneration: 2, marker: null }),
    ).rejects.toHaveProperty("name", "WebhookRegistrationChangedError");
    const spy = vi
      .spyOn(dispatch, "prepare")
      .mockResolvedValueOnce(must(prepared.get(second.remoteId)));
    try {
      await expect(registration.register(db, first)).rejects.toBeInstanceOf(CoverageChangedError);
    } finally {
      spy.mockRestore();
    }
    expect(send).not.toHaveBeenCalled();
    expect(await db.select().from(projectWebhookRegistrations)).toEqual([]);
  });

  it("keeps GitHub cleanup placeholders operator-only through account deletion", async () => {
    const first = repo("one", "github");
    await attach(first);
    const cleanupId = randomUUID(),
      generation = randomUUID();
    await db.insert(projectHookCleanups).values({
      id: cleanupId,
      accountId: ACCOUNT,
      projectId: PROJECT,
      remoteProjectId: PROJECT,
      remoteId: first.remoteId,
      repoUrl: first.repoUrl,
      provider: first.provider,
      forgeRepoId: first.forgeRepoId,
      registrationId: cleanupId,
      hookId: "registration:" + cleanupId,
      callbackUrl: BASE_URL + "/api/webhooks/project/one",
      credentialWitness: witness("git_pat"),
      manualBlock: { code: "registration_unconfirmed", generation },
    });
    const ctx = taskActionsContext(db, "owner", ACCOUNT);
    const api = createRemoteAutomation(db).deletion.procedures;
    const remove = () => api.account.createCaller(ctx).delete({ accountId: ACCOUNT });
    expect(await remove()).toMatchObject({ status: "deleting" });
    const key = {
      ...first,
      requestId: ACCOUNT,
      kind: "cleanup" as const,
      cleanupId,
      generation,
      evidence: "Operator verified rejection before creation, audit ref GH-712",
    };
    const caller = api.hooks.createCaller(ctx);
    const before = await caller.deletionHookStatus(key);
    expect(before).toMatchObject([{ cleanupId, block: { generation } }]);
    await expect(caller.acknowledgeDeletionHook(key)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await caller.deletionHookStatus(key)).toEqual(before);
    expect(await remove()).toMatchObject({ status: "deleting" });
    await db.update(members).set({ role: "admin" }).where(eq(members.userId, "member"));
    expect(
      await registration.acknowledgeManualResolution(db, { ...key, actorUserId: "member" }),
    ).toBe(false);
    expect(
      await registration.acknowledgeManualResolution(db, { ...key, actorUserId: "owner" }),
    ).toBe(true);
    expect(await remove()).toEqual({ status: "deleted" });
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps an unconfirmed GitHub CREATE under the current account until authorized resolution", async () => {
    const first = repo("one", "github");
    await attach(first);
    send.mockRejectedValueOnce(new GitProviderError("Lost ack", null, "ambiguous"));
    expect(await registration.register(db, first)).toBe("manual");
    const api = createRemoteAutomation(db).deletion.procedures;
    const context = taskActionsContext(db, "owner", ACCOUNT);
    expect(
      await api.project.createCaller(context).deleteForAccount({ accountId: ACCOUNT, id: PROJECT }),
    ).toMatchObject({ status: "deleting" });
    const key = { accountId: ACCOUNT, projectId: PROJECT, requestId: PROJECT };
    const caller = api.hooks.createCaller(context);
    const status = must((await caller.deletionHookStatus(key))[0]);
    if (!("attemptId" in status)) throw new Error("Missing attempt");
    const resolve = {
      ...key,
      remoteId: "one",
      kind: "registration" as const,
      attemptId: status.attemptId,
      generation: must(status.block).generation,
      evidence: "Verified manual cleanup on the original repository",
    };
    const remove = () =>
      createRemoteAutomation(db)
        .deletion.procedures.account.createCaller(context)
        .delete({ accountId: ACCOUNT });
    expect(await remove()).toMatchObject({ status: "deleting" });
    await expect(caller.acknowledgeDeletionHook(resolve)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    const current = { ...resolve, requestId: ACCOUNT };
    await expect(caller.acknowledgeDeletionHook(current)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await caller.deletionHookStatus(current)).toContainEqual(status);
    expect(await remove()).toMatchObject({ status: "deleting" });
    const verified = {
      ...current,
      actorUserId: "owner",
      evidence: "Operator verified unique orphan removal, audit ref GH-711",
    };
    const parent = eq(hardDeletionRequests.id, ACCOUNT);
    const child = eq(projectWebhookRegistrations.id, resolve.attemptId);
    await db
      .update(hardDeletionRequests)
      .set({ dueAt: new Date(1), retryNotBefore: null })
      .where(parent);
    const worker = createRemoteAutomation(db).jobs.deletion;
    const crashed = must((await worker.claim(db, { limit: 1 }))[0]);
    expect(crashed.row.id).toBe(ACCOUNT);
    expect(crashed.row.claimToken).toBeTruthy();
    expect(await registration.acknowledgeManualResolution(db, verified)).toBe(false);
    await db
      .update(projectWebhookRegistrations)
      .set({ providerDispatchLeaseUntil: sql`clock_timestamp()+interval '1 minute'` })
      .where(child);
    await db
      .update(hardDeletionRequests)
      .set({ claimUntil: new Date(1) })
      .where(parent);
    expect(await registration.acknowledgeManualResolution(db, verified)).toBe(false);
    await db
      .update(projectWebhookRegistrations)
      .set({ providerDispatchLeaseUntil: new Date(1) })
      .where(child);
    await expect(caller.acknowledgeDeletionHook(current)).rejects.toMatchObject({
      code: "CONFLICT",
    });
    expect(await caller.deletionHookStatus(current)).toContainEqual(status);
    expect((await db.select().from(hardDeletionRequests).where(parent))[0]?.claimToken).toBe(
      crashed.row.claimToken,
    );
    expect(
      await registration.acknowledgeManualResolution(db, { ...verified, requestId: PROJECT }),
    ).toBe(false);
    expect(
      await registration.acknowledgeManualResolution(db, { ...verified, generation: randomUUID() }),
    ).toBe(false);
    expect(await registration.acknowledgeManualResolution(db, verified)).toBe(true);
    expect(await registration.acknowledgeManualResolution(db, verified)).toBe(false);
    expect(await db.select().from(projectWebhookRegistrations)).toMatchObject([
      {
        state: "retired",
        manualResolution: { actorUserId: "owner", generation: resolve.generation },
      },
    ]);
    expect(await remove()).toEqual({ status: "deleted" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("converges a transferred GitLab marker with a late CREATE after account takeover", async () => {
    const first = repo("one", "gitlab");
    await attach(first);
    const actual = createRemoteHookRegistration(dispatch, remoteHookCleanup);
    const input = {
      actorUserId: "owner",
      forceAbandonSlackCanvases: false,
      forceAbandonSlackTokens: false,
    };
    const lookup = vi.spyOn(remoteHookDispatch, "send").mockResolvedValue({ id: null });
    try {
      send.mockImplementationOnce(async () => {
        await db
          .update(projectWebhookRegistrations)
          .set({ providerDispatchStartedAt: new Date(1), providerDispatchLeaseUntil: new Date(2) });
        expect(
          await createRepositoryDeletion(db).remove({
            ...input,
            target: { kind: "project", accountId: ACCOUNT, projectId: PROJECT },
          }),
        ).toMatchObject({ status: "deleting" });
        expect(
          await createRepositoryDeletion(db).remove({
            ...input,
            target: { kind: "account", accountId: ACCOUNT },
          }),
        ).toMatchObject({ status: "deleting" });
        return { id: "91" };
      });
      await expect(actual.register(db, first)).rejects.toThrow();
      const rows = await db.select().from(projectHookCleanups);
      expect(rows.filter((r) => !r.completedAt)).toMatchObject([
        { hookId: "91", deletionRequestId: ACCOUNT, registrationId: null },
      ]);
      expect(rows.find((r) => r.registrationId)).toMatchObject({
        outcome: "cancelled",
        deletionRequestId: ACCOUNT,
      });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup.mock.calls[0]?.[1].operation.type).toBe("findWebhookRegistration");
    } finally {
      lookup.mockRestore();
    }
  });

  it("transfers a late create to cleanup instead of activating under changed coverage", async () => {
    const first = repo("one", "github");
    await attach(first);
    send.mockImplementationOnce(() => {
      vi.mocked(currentRemoteSelection).mockRejectedValue(new CoverageChangedError());
      return Promise.resolve({ id: "late" });
    });
    await expect(registration.register(db, first)).rejects.toBeInstanceOf(CoverageChangedError);
    expect(await installed(first)).toMatchObject({ webhookId: null });
    const [target] = await db.select().from(projectHookCleanups);
    expect(target).toMatchObject({
      hookId: "late",
      remoteId: "one",
      credentialWitness: witness("git_pat"),
    });
  });
});
