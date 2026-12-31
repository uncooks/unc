import { and, asc, eq, isNull } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import {
  accountIntegrations,
  accounts,
  externalFailureCauses,
  integrationChangeEvents,
  projectGitRemotes,
  projectHookCleanups,
  projectHookReconciles,
  projects,
  projectWebhookRegistrations,
  hardDeletionRequests,
  runtimes,
  secrets,
} from "@/server/db/schema";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import {
  createRemoteHookCleanup,
  expireRemoteHookCleanup,
  remoteHookCleanup,
} from "@/server/git/remote-hook-cleanup";
import { remoteHookDelivery } from "@/server/git/remote-hook-delivery";
import { setRemoteHookHoldForE2e } from "@/server/git/remote-hook-e2e-hold";
import { createRemoteHookRegistration } from "@/server/git/remote-hook-registration";
import {
  remoteHookDispatch,
  resolveRemoteHookCleanupWitness,
} from "@/server/git/remote-hook-dispatch";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { clearExternalFailureCause, withExternalCause } from "@/server/external-failure";
import "@/server/git/forge-retry";
import {
  armRemoteHookReconcile,
  claimRemoteHookCleanups,
  consumeRemoteHookChanges,
  createRemoteHookCleanupJob,
  createRemoteHookReconcileJob,
  remoteHookRuntimeDemand,
} from "@/server/git/remote-hook-jobs";
import {
  gateRemoteHookFailure,
  remoteHookFailureBlocked,
  remoteHookFailureKey,
} from "@/server/git/remote-hook-failure";
import { GitProviderError } from "@/server/git/errors";
import type {
  RemoteHookCredentialWitness,
  RemoteHookDispatchApi,
  RemoteHookDispatchInput,
  RemoteHookOperation,
  RemoteHookOperationResults,
  RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";
import * as commands from "@/server/runtime/commands";
import {
  registerStubRuntimeSocket,
  resetRuntimeConnectionsForTests,
} from "@/server/runtime/connection";
import { REPOSITORY_BOUND_HOOKS_CAPABILITY } from "@/server/runtime/protocol";
import { acceptRuntimeCommand, checkedSpyOn } from "../helpers/runtime-command-mocks";
import { connectTestRuntime } from "../helpers/runtime-fixtures";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { must } from "../helpers/assert";
import { provisionTestAccountKeys, sealTestSecret, unverifiedPat } from "../helpers/secrets";

const mocks = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock("@/server/git/remote-connection", { spy: true });

const past = new Date(Date.now() - 3_600_000);
const owner = { accountId: "account", projectId: "project" };
const a: RemoteHookTarget = {
  ...owner,
  remoteId: "a",
  provider: "github",
  origin: "https://github.com",
  repoUrl: "https://github.com/owner/a",
  forgeRepoId: "11",
};
const b: RemoteHookTarget = {
  ...owner,
  remoteId: "b",
  provider: "github",
  origin: "https://github.com",
  repoUrl: "https://github.com/owner/b",
  forgeRepoId: "12",
};
const witness: RemoteHookCredentialWitness = {
  kind: "git_pat",
  integrationId: "pat",
  lifecycleRevision: 1,
  accessRevision: 1,
  slot: { secretId: "secret", updatedAt: "2026-01-01T00:00:00.000000Z", kid: "key" },
};
const generation = "cb50085b-d2a3-4f4a-9c75-699652fa30dc";
let instance: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  instance = await createTestDatabase();
  const { db } = instance;
  await db.insert(accounts).values({ id: owner.accountId, slug: owner.accountId, createdAt: past });
  await db
    .insert(projects)
    .values({ id: owner.projectId, accountId: owner.accountId, slug: owner.projectId });
  await db.insert(projectGitRemotes).values(
    [a, b].map((r) => ({
      accountId: r.accountId,
      projectId: r.projectId,
      id: r.remoteId,
      name: r.remoteId,
      repoUrl: r.repoUrl,
      repoUrlKey: r.repoUrl,
      origin: r.origin,
      gitProvider: r.provider,
      forgeRepoId: r.forgeRepoId,
      defaultBranch: "main",
      state: "attached" as const,
      isDefault: r.remoteId === a.remoteId,
    })),
  );
  mocks.select.mockReset();
  mocks.select.mockResolvedValue({
    anchor: { ...witness, kind: "pat" },
  });
  vi.mocked(requireRemoteSelection).mockImplementation(mocks.select);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await destroyTestDatabase(instance.pglite);
});

function dependencies(register = vi.fn(() => Promise.resolve("registered" as const))) {
  return {
    registration: {
      register,
      status: vi.fn(),
    },
    cleanup: { recordTarget: vi.fn(), retirementStatus: vi.fn() },
  };
}

describe("remote hook jobs", () => {
  it("holds only the fixture project and claims its exact demand generations as a set", async () => {
    const { db } = instance;
    vi.stubEnv("E2E_DB", "pglite");
    const siblingProject = "sibling";
    await db.insert(projects).values({ ...owner, id: siblingProject, slug: siblingProject });
    await db.insert(projectGitRemotes).values({
      ...owner,
      projectId: siblingProject,
      id: "c",
      name: "origin",
      ...repositoryCoordinates("https://github.com/owner/c"),
      forgeRepoId: "13",
      defaultBranch: "main",
      state: "attached",
      isDefault: true,
    });
    await db.insert(projectHookReconciles).values([
      { projectId: owner.projectId, remoteId: "a", demandGeneration: 2, dueAt: past },
      { projectId: owner.projectId, remoteId: "b", demandGeneration: 1, dueAt: past },
      { projectId: siblingProject, remoteId: "c", demandGeneration: 1, dueAt: past },
    ]);

    const jobFor = (generation: number) =>
      createRemoteHookReconcileJob(db, dependencies(), {
        projectId: owner.projectId,
        demands: [
          { remoteId: "a", demandGeneration: generation },
          { remoteId: "b", demandGeneration: 1 },
        ],
      });
    const scheduled = createRemoteHookReconcileJob(db, dependencies());
    expect(await jobFor(2).claim(db, { limit: 2 })).toEqual([]);
    setRemoteHookHoldForE2e(owner.projectId, true);
    try {
      expect((await scheduled.claim(db, { limit: 3 })).map(({ row }) => row.remoteId)).toEqual([
        "c",
      ]);
      expect(await jobFor(1).claim(db, { limit: 2 })).toEqual([]);
      expect(
        (await jobFor(2).claim(db, { limit: 2 })).map(({ row }) => row.remoteId).sort(),
      ).toEqual(["a", "b"]);
    } finally {
      setRemoteHookHoldForE2e(owner.projectId, false);
    }
  });

  it("settles real cleanup external blocks without expiry, ignores rotation and rearms only on the exact cause reset", async () => {
    const { db } = instance;
    let refuse = true;
    const dispatch: RemoteHookDispatchApi = {
      prepare: () => Promise.reject(new Error("No replacement registration expected")),
      async send<Op extends RemoteHookOperation>(
        connection: Parameters<RemoteHookDispatchApi["send"]>[0],
        input: RemoteHookDispatchInput & { operation: Op },
      ) {
        expect(input.fence.target).toEqual(a);
        expect(input.operation.type).toBe("deleteWebhook");
        if (refuse)
          return withExternalCause(
            await gateRemoteHookFailure(connection, {
              target: a,
              credential: witness,
              operation: "deleteWebhook",
            }),
            () => Promise.reject(new GitProviderError("denied", null, "forbidden")),
          );
        return null as RemoteHookOperationResults[Op["type"]];
      },
    };
    const cleanup = createRemoteHookCleanup({ dispatch, admission: remoteHookDelivery });
    const registration = createRemoteHookRegistration(dispatch, cleanup);
    expect(createRemoteHookReconcileJob(db, { cleanup, registration }).name).toBe(
      "remote-hook-reconcile",
    );
    const realJob = createRemoteHookCleanupJob(db, cleanup.worker);
    await db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, a.accountId);
      await cleanup.recordTarget(tx, {
        target: a,
        callback: { route: "remote", url: "https://unc.example/api/webhooks/project/a" },
        credentialWitness: witness,
        installedGeneration: null,
        hookId: "same-hook",
      });
    });
    const [claimed] = await realJob.claim(db, { limit: 1 });
    const item = must(claimed, "cleanup claim");
    const failure = await realJob.run(item);
    await realJob.complete(item, failure);
    const [parked] = await db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.id, item.row.id));
    expect(parked).toMatchObject({
      completedAt: null,
      outcome: null,
      retryLastError: "external_cause_blocked",
      dueAt: null,
    });
    expect(parked?.retryGaveUpAt).toBeInstanceOf(Date);
    expect(await realJob.claim(db, { limit: 1 })).toEqual([]);
    expect(
      await db.transaction((tx) =>
        expireRemoteHookCleanup(tx, item.row.id, new Date(Date.now() + 86_400_000)),
      ),
    ).toBe(false);

    await db.insert(integrationChangeEvents).values({
      accountId: a.accountId,
      integrationId: witness.integrationId,
      provider: "git_pat",
      kind: "lifecycle",
      lifecycleRevision: 2,
    });
    expect(await consumeRemoteHookChanges(db, 10)).toBe(1);
    expect(await realJob.claim(db, { limit: 1 })).toEqual([]);
    await clearExternalFailureCause(
      db,
      await gateRemoteHookFailure(db, {
        target: a,
        credential: witness,
        operation: "deleteWebhook",
      }),
    );
    const [reactivated] = await realJob.claim(db, { limit: 1 });
    const retry = must(reactivated, "renewed cleanup claim");
    expect(retry.row.id).toBe(item.row.id);
    refuse = false;
    await realJob.complete(retry, await realJob.run(retry));
    const [settled] = await db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.id, item.row.id));
    expect(settled).toMatchObject({ outcome: "deleted", retryLastError: null });
    expect(
      await db.transaction((tx) =>
        expireRemoteHookCleanup(tx, item.row.id, new Date(Date.now() + 86_400_000)),
      ),
    ).toBe(true);

    // At the deadline, an expired claim cannot turn another remote's cause into
    // a resumable external block for a cleanup with only a local retry clock.
    const aged = new Date(Date.now() - 25 * 60 * 60 * 1000);
    const current = { ...witness, lifecycleRevision: 2 };
    await gateRemoteHookFailure(db, {
      target: b,
      credential: current,
      operation: "deleteWebhook",
      firstFailedAt: aged,
      now: aged,
    });
    await db.transaction(async (tx) => {
      await lockAccountDeletionAuthority(tx, a.accountId);
      for (const target of [a, b])
        await cleanup.recordTarget(tx, {
          target,
          callback: {
            route: "remote",
            url: `https://unc.example/api/webhooks/project/${target.remoteId}`,
          },
          credentialWitness: current,
          installedGeneration: null,
          hookId: "same-hook",
        });
      await tx.update(projectHookCleanups).set({
        claimToken: generation,
        claimUntil: aged,
        retryFirstFailedAt: aged,
      });
      await cleanup.recordTarget(tx, {
        target: b,
        callback: { route: "remote", url: "https://unc.example/api/webhooks/project/b" },
        credentialWitness: current,
        installedGeneration: null,
        hookId: "registration:other",
        registrationId: "other",
      });
      await tx
        .update(projectHookCleanups)
        .set({ dueAt: null, retryGaveUpAt: aged, retryLastError: "external_cause_blocked" })
        .where(eq(projectHookCleanups.registrationId, "other"));
    });
    const expired = await realJob.claim(db, { limit: 2 });
    expect(expired.map(({ expired: isExpired }) => isExpired)).toEqual([true, true]);
    for (const claim of expired) await realJob.complete(claim, await realJob.run(claim));
    const agedRows = await db.select().from(projectHookCleanups);
    expect(agedRows.find((row) => row.remoteId === a.remoteId)).toMatchObject({
      retryLastError: "hook_cleanup_exhausted",
    });
    expect(
      agedRows.find((row) => row.remoteId === b.remoteId && !row.registrationId),
    ).toMatchObject({
      retryLastError: "external_cause_blocked",
      completedAt: null,
      dueAt: null,
    });
    await clearExternalFailureCause(
      db,
      await gateRemoteHookFailure(db, {
        target: b,
        credential: current,
        operation: "deleteWebhook",
      }),
    );
    const resetRows = await db.select().from(projectHookCleanups);
    const resetDelete = must(
      resetRows.find((row) => row.remoteId === b.remoteId && !row.registrationId),
      "rearmed deletion",
    );
    expect(resetDelete.dueAt).toBeInstanceOf(Date);
    expect(resetDelete.retryGaveUpAt).toBeNull();
    expect(resetRows.find((row) => row.registrationId === "other")).toMatchObject({
      dueAt: null,
      retryGaveUpAt: aged,
    });
  });

  it("revisits a busy hook change group on wrap without skipping interleaved events", async () => {
    const { db } = instance;
    const event = {
      accountId: owner.accountId,
      integrationId: "removed",
      provider: "github_app" as const,
      lifecycleRevision: 2,
    };
    const [first, second, third] = await db
      .insert(integrationChangeEvents)
      .values([
        { ...event, kind: "removed" },
        { ...event, kind: "access_changed:v1:[]" },
        { ...event, kind: "removed" },
      ])
      .returning({ id: integrationChangeEvents.id });
    const pending = () =>
      db
        .select({ id: integrationChangeEvents.id })
        .from(integrationChangeEvents)
        .where(isNull(integrationChangeEvents.consumedAt))
        .orderBy(asc(integrationChangeEvents.id));

    const controller = new AbortController();
    const tx = vi.spyOn(db, "transaction").mockImplementationOnce(() => {
      controller.abort(new Error("stop between change groups"));
      return Promise.reject(Object.assign(new Error("group busy"), { code: "55P03" }));
    });
    try {
      await expect(consumeRemoteHookChanges(db, 3, controller.signal)).rejects.toThrow(
        "stop between change groups",
      );
      expect(tx).toHaveBeenCalledTimes(1);
      expect(await pending()).toEqual([first, second, third]);

      // The unhandled scoped change is between two rows in the busy account group.
      expect(await consumeRemoteHookChanges(db, 1)).toBe(1);
      expect(await pending()).toEqual([first, third]);
      expect(await consumeRemoteHookChanges(db, 1)).toBe(1);
      expect(await pending()).toEqual([first]);
      expect(await consumeRemoteHookChanges(db, 1)).toBe(1);
      expect(await pending()).toEqual([]);
    } finally {
      tx.mockRestore();
    }
  });

  it("isolates eligibility loss and default changes; a superseded claim cannot register", async () => {
    const { db } = instance;
    await db
      .update(projectGitRemotes)
      .set({ webhookCutoverIntegrationId: "removed" })
      .where(eq(projectGitRemotes.id, a.remoteId));
    await db.transaction((tx) => armRemoteHookReconcile(tx, b));
    await db.insert(integrationChangeEvents).values({
      accountId: owner.accountId,
      integrationId: "removed",
      provider: "github_app",
      kind: "removed",
      lifecycleRevision: 2,
    });
    expect(await consumeRemoteHookChanges(db, 10)).toBe(1);
    expect(await consumeRemoteHookChanges(db, 10)).toBe(0);
    const deps = dependencies();
    const job = createRemoteHookReconcileJob(db, deps);
    const claims = await job.claim(db, { limit: 2 });
    const first = must(
      claims.find(({ row }) => row.remoteId === a.remoteId),
      "first remote claim",
    );
    const sibling = must(
      claims.find(({ row }) => row.remoteId === b.remoteId),
      "sibling remote claim",
    );
    expect(first.row.claimToken).toMatch(/^[a-f0-9-]{36}$/);
    await db.transaction(async (tx) => {
      await tx
        .update(projectGitRemotes)
        .set({ isDefault: false })
        .where(eq(projectGitRemotes.id, a.remoteId));
      await tx
        .update(projectGitRemotes)
        .set({ isDefault: true })
        .where(eq(projectGitRemotes.id, b.remoteId));
      await armRemoteHookReconcile(tx, a);
    });
    await job.complete(first, await job.run(first));
    expect(deps.registration.register).not.toHaveBeenCalled();
    await job.complete(sibling, await job.run(sibling));
    expect(deps.registration.register).toHaveBeenLastCalledWith(db, b, {
      claimToken: sibling.row.claimToken,
      demandGeneration: sibling.row.demandGeneration,
      marker: null,
    });
    const [remaining] = await job.claim(db, { limit: 2 });
    expect(remaining?.row).toMatchObject({ remoteId: a.remoteId, demandGeneration: 2 });
  });

  it("records App cutover before clearing any pointer and retains a rotated same-PAT hook", async () => {
    const { db } = instance;
    await db.update(projectGitRemotes).set({
      webhookId: "same-hook",
      webhookSecret: "sealed",
      webhookIntegrationId: witness.integrationId,
      webhookRegistrarKind: witness.kind,
      webhookCredentialWitness: witness,
      webhookInstalledGeneration: generation,
      webhookCallbackUrl: "https://unc.example/api/webhooks/project",
    });
    mocks.select.mockImplementation((_db, ref: RemoteHookTarget, purpose: string) =>
      Promise.resolve({
        anchor:
          purpose === "automation" && ref.remoteId === a.remoteId
            ? { kind: "github_app", integrationId: "app" }
            : {
                ...witness,
                kind: "pat",
                lifecycleRevision: 2,
                slot: { ...witness.slot, updatedAt: "2026-01-02T00:00:00.000000Z" },
              },
      }),
    );
    await db.transaction(async (tx) => {
      await armRemoteHookReconcile(tx, a);
      await armRemoteHookReconcile(tx, b);
    });
    const deps = dependencies();
    const job = createRemoteHookReconcileJob(db, deps);
    for (const item of await job.claim(db, { limit: 2 }))
      await job.complete(item, await job.run(item));
    expect(deps.registration.register).not.toHaveBeenCalled();
    expect(deps.cleanup.recordTarget).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      target: a,
      hookId: "same-hook",
      credentialWitness: witness,
      installedGeneration: generation,
      callback: { route: "legacy", url: "https://unc.example/api/webhooks/project" },
    });
    const rows = await db.select().from(projectGitRemotes);
    expect(rows.find(({ id }) => id === a.remoteId)).toMatchObject({
      webhookCutoverIntegrationId: "app",
      webhookId: "same-hook",
    });
    expect(rows.find(({ id }) => id === b.remoteId)).toMatchObject({
      webhookCutoverIntegrationId: null,
      webhookCredentialWitness: witness,
    });
  });

  it.each(["untouched", "cleanup first", "different PAT"] as const)(
    "keeps the original callback on App coverage loss (%s cleanup)",
    async (stage) => {
      const { db } = instance;
      const originalHook = {
        webhookId: "original-hook",
        webhookSecret: "sealed",
        webhookIntegrationId: witness.integrationId,
        webhookRegistrarKind: witness.kind,
        webhookCredentialWitness: witness,
        webhookInstalledGeneration: generation,
        webhookCallbackUrl: "https://unc.example/api/webhooks/project",
      };
      await db
        .update(projectGitRemotes)
        .set(originalHook)
        .where(eq(projectGitRemotes.id, a.remoteId));
      let appCovered = true;
      mocks.select.mockImplementation((_db, _ref, purpose: string) =>
        Promise.resolve({
          anchor:
            appCovered && purpose === "automation"
              ? { kind: "github_app", integrationId: "app" }
              : {
                  ...witness,
                  kind: "pat",
                  integrationId: stage === "different PAT" ? "another-pat" : witness.integrationId,
                  lifecycleRevision: 2,
                },
        }),
      );
      const deps = dependencies();
      const job = createRemoteHookReconcileJob(db, { ...deps, cleanup: remoteHookCleanup });
      await db.transaction((tx) => armRemoteHookReconcile(tx, a));
      const [covered] = await job.claim(db, { limit: 1 });
      const initial = must(covered, "App coverage claim");
      await job.complete(initial, await job.run(initial));
      expect(deps.registration.register).not.toHaveBeenCalled();

      const [queued] = await db.select().from(projectHookCleanups);
      const cleanup = must(queued, "App cleanup");
      appCovered = false;
      const worker = { run: vi.fn(), complete: vi.fn() };
      const cleanupJob = createRemoteHookCleanupJob(db, worker);
      if (stage === "cleanup first") {
        const [claim] = await cleanupJob.claim(db, { limit: 1 });
        const beforeReconcile = must(claim, "cleanup claim before coverage event is consumed");
        await expect(cleanupJob.run(beforeReconcile)).resolves.toEqual({ next: null });
        expect(worker.run).not.toHaveBeenCalled();
      }
      await db.insert(integrationChangeEvents).values({
        accountId: a.accountId,
        integrationId: "app",
        provider: "github_app",
        kind: "removed",
        lifecycleRevision: 2,
      });
      expect(await consumeRemoteHookChanges(db, 10)).toBe(1);
      const restore = (await job.claim(db, { limit: 2 })).find(
        ({ row }) => row.remoteId === a.remoteId,
      );
      if (stage === "cleanup first") expect(restore).toBeUndefined();
      else {
        const item = must(restore, "App removal claim");
        await job.complete(item, await job.run(item));
      }

      const [retained] = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, a.remoteId));
      const [journal] = await db.select().from(projectHookCleanups);
      expect(retained).toMatchObject(originalHook);
      expect(journal).toMatchObject({
        id: cleanup.id,
        callbackUrl: originalHook.webhookCallbackUrl,
        installedGeneration: generation,
        hookId: originalHook.webhookId,
      });
      if (stage === "untouched" || stage === "cleanup first") {
        expect(retained?.webhookCutoverIntegrationId).toBeNull();
        expect(journal?.outcome).toBe("cancelled");
        expect(journal?.dueAt).toBeNull();
        expect(deps.registration.register).not.toHaveBeenCalled();
        expect(await cleanupJob.claim(db, { limit: 1 })).toEqual([]);
      } else {
        expect(retained?.webhookCutoverIntegrationId).toBe("app");
        expect(journal?.outcome).toBeNull();
        expect(deps.registration.register).toHaveBeenCalledWith(db, a, {
          claimToken: restore?.row.claimToken,
          demandGeneration: restore?.row.demandGeneration,
          marker: "app",
        });
      }
    },
  );

  async function setupVerifiedPat() {
    vi.stubEnv("UNC_PUBLIC_URL", "https://unc.example");
    const { db } = instance;
    const actual = await vi.importActual<typeof import("@/server/git/remote-connection")>(
      "@/server/git/remote-connection",
    );
    mocks.select.mockImplementation(actual.requireRemoteSelection);
    const coordinates = repositoryCoordinates(a.repoUrl);
    await db
      .update(projectGitRemotes)
      .set({ repoUrlKey: coordinates.repoUrlKey })
      .where(eq(projectGitRemotes.id, a.remoteId));
    await provisionTestAccountKeys(db, a.accountId);
    const pat = unverifiedPat(a.accountId);
    const config = { ...pat.config, provider: a.provider, origin: a.origin };
    await db.insert(accountIntegrations).values({ ...pat, accessMode: "all_projects", config });
    await putSealedSecret(db, {
      accountId: a.accountId,
      scope: "account",
      scopeId: pat.id,
      name: SECRET_NAMES.gitPatToken,
      ...(await sealTestSecret(db, a.accountId, "hook-test-token", gitTokenBinding(a.origin))),
    });
    const [slot] = await db
      .select({ id: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, pat.id));
    await db
      .update(accountIntegrations)
      .set({
        config: { ...config, verifiedSecret: must(slot, "PAT slot") },
        coverage: [
          {
            forgeRepoId: a.forgeRepoId,
            repoUrl: coordinates.repoUrl,
            repoUrlKey: coordinates.repoUrlKey,
            verifiedAt: new Date().toISOString(),
          },
        ],
      })
      .where(eq(accountIntegrations.id, pat.id));
    const { credentialWitness } = await remoteHookDispatch.prepare(db, a);
    return { db, pat, credentialWitness };
  }

  it("keeps converted restore demand through registered expiry and reconciles only its owner", async () => {
    const { db } = await setupVerifiedPat();
    const { registerSchedulerDueWorkJobs } = await import("@/server/scheduler/due-work-jobs");
    const { runDueWorkJobBatch } = await import("@/server/scheduler/due-work");
    const at = new Date();
    const old = new Date(at.getTime() - 24 * 60 * 60_000);
    const later = new Date(at.getTime() + 60_000);
    const attached = eq(projectGitRemotes.id, a.remoteId);
    await db.update(projectGitRemotes).set({ webhookCutoverIntegrationId: "app" }).where(attached);
    await db.insert(projectHookReconciles).values([
      { projectId: a.projectId, remoteId: a.remoteId, createdAt: old, demandGeneration: 8 },
      { projectId: b.projectId, remoteId: b.remoteId, createdAt: old, dueAt: later },
      { projectId: a.projectId, createdAt: old },
    ]);
    await db.insert(integrationChangeEvents).values({
      accountId: a.accountId,
      integrationId: "app",
      provider: "github_app",
      kind: "removed",
      lifecycleRevision: 2,
    });
    const unregister = registerSchedulerDueWorkJobs(db, { includePlanCatalog: true });
    try {
      await runDueWorkJobBatch(db, "remote-hook-change-consumer", { now: at });
      await runDueWorkJobBatch(db, "taskless-expiry", { now: at });
      const readDemand = () =>
        db
          .select({
            remoteId: projectHookReconciles.remoteId,
            generation: projectHookReconciles.demandGeneration,
            due: projectHookReconciles.dueAt,
          })
          .from(projectHookReconciles)
          .orderBy(projectHookReconciles.remoteId);
      expect(await readDemand()).toEqual([
        { remoteId: a.remoteId, generation: 9, due: expect.any(Date) as Date },
        { remoteId: b.remoteId, generation: 0, due: later },
      ]);

      const capabilities = [REPOSITORY_BOUND_HOOKS_CAPABILITY];
      const id = "serving";
      await db.insert(runtimes).values({
        id,
        name: id,
        accountId: a.accountId,
        apiKeyHash: id,
        type: "unc_cloud",
        status: "idle",
        capabilities,
      });
      const session = registerStubRuntimeSocket(id, capabilities);
      await connectTestRuntime(db, id, { session });
      const transport = checkedSpyOn(commands, "sendRuntimeCommand");
      try {
        transport.mockImplementationOnce(async (...args) => ({
          ...(await acceptRuntimeCommand(...args)),
          result: { ok: true, value: { id: "141" } },
        }));
        await runDueWorkJobBatch(db, "remote-hook-reconcile", {
          limit: 1,
          now: new Date(at.getTime() + 1000),
        });
        expect((await db.select().from(projectGitRemotes).where(attached))[0]).toMatchObject({
          webhookCutoverIntegrationId: null,
          webhookId: "141",
        });
        expect(await readDemand()).toEqual([
          { remoteId: a.remoteId, generation: 9, due: null },
          { remoteId: b.remoteId, generation: 0, due: later },
        ]);
        expect(transport).toHaveBeenCalledOnce();
      } finally {
        transport.mockRestore();
        resetRuntimeConnectionsForTests();
      }
    } finally {
      unregister();
    }
  });

  it.each(["at expiry", "incompatible", "direct reconnect"])(
    "reconciles the same PAT after App removal: %s",
    async (scenario) => {
      const { db, credentialWitness } = await setupVerifiedPat();
      await db.delete(projectGitRemotes).where(eq(projectGitRemotes.id, b.remoteId));
      // App cleanup has deleted the installed PAT hook; only the cutover marker remains.
      await db
        .update(projectGitRemotes)
        .set({ webhookCutoverIntegrationId: "app" })
        .where(eq(projectGitRemotes.id, a.remoteId));
      await db.insert(integrationChangeEvents).values({
        accountId: a.accountId,
        integrationId: "app",
        provider: "github_app",
        kind: "removed",
        lifecycleRevision: 2,
      });
      expect(await consumeRemoteHookChanges(db, 10)).toBe(1);
      const runtimeId = "hosted";
      const capabilities = [REPOSITORY_BOUND_HOOKS_CAPABILITY];
      await db.insert(runtimes).values({
        id: runtimeId,
        name: runtimeId,
        accountId: a.accountId,
        apiKeyHash: "fixture",
        type: "unc_cloud",
        status: "idle",
        capabilities: [],
      });
      const job = createRemoteHookReconcileJob(db, {
        registration: createRemoteHookRegistration(remoteHookDispatch, remoteHookCleanup),
        cleanup: remoteHookCleanup,
      });
      const reach = (now: Date) =>
        remoteHookRuntimeDemand(db, a, now, {
          resolveCleanupWitness: resolveRemoteHookCleanupWitness,
        });
      const owned = eq(projectHookReconciles.remoteId, a.remoteId);
      async function run(now?: Date) {
        const [item] = await job.claim(db, { limit: 1, now });
        const claim = must(item, "restoration claim");
        expect(claim.row).toMatchObject({ remoteId: a.remoteId, demandGeneration: 1 });
        await job.complete(claim, await job.run(claim));
        return must((await db.select().from(projectHookReconciles).where(owned))[0], "demand");
      }

      const first = await run();
      expect(await db.select().from(projectWebhookRegistrations)).toEqual([]);
      expect(first.retryAttempts).toBe(0);
      expect(first.retryFirstFailedAt).toEqual(expect.any(Date));
      const due = must(first.dueAt, "runtime retry");
      const later = new Date(due.getTime() + RETRY_GIVE_UP_MS);
      if (scenario === "incompatible") {
        expect(await reach(later)).toBe(false);
        await db
          .update(projectHookReconciles)
          .set({
            retryFirstFailedAt: new Date(past.getTime() - RETRY_GIVE_UP_MS),
          })
          .where(owned);
        const parked = await run(later);
        expect(parked.dueAt).toBeNull();
        expect(parked.retryGaveUpAt).toBeInstanceOf(Date);
        return;
      }

      await db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, runtimeId));
      const transport = checkedSpyOn(commands, "sendRuntimeCommand");
      try {
        let resume = later;
        if (scenario !== "direct reconnect") {
          expect(await reach(later)).toBe(true);
          const waiting = await run(later);
          expect(waiting).toMatchObject({
            retryFirstFailedAt: null,
            retryGaveUpAt: null,
            retryAttempts: 0,
          });
          resume = must(waiting.dueAt, "wake demand");
          for (let poll = 0; poll < 3; poll++) {
            expect(await db.select().from(projectWebhookRegistrations)).toEqual([]);
            resume = must((await run(resume)).dueAt, "continued wake demand");
          }
          expect(await db.select().from(projectWebhookRegistrations)).toEqual([]);
          expect(await reach(resume)).toBe(true);
          expect(transport).not.toHaveBeenCalled();
        }
        await connectTestRuntime(db, runtimeId, {
          session: registerStubRuntimeSocket(runtimeId, capabilities),
        });
        if (scenario === "direct reconnect") {
          // Put the local deadline one hour ahead, without aging the PAT or provider.
          const localStart = new Date(Date.now() - RETRY_GIVE_UP_MS + 3_600_000);
          await db
            .update(projectHookReconciles)
            .set({ retryFirstFailedAt: localStart })
            .where(owned);
          transport.mockImplementationOnce(async (...args) => ({
            ...(await acceptRuntimeCommand(...args)),
            result: {
              ok: false,
              error: {
                class: "transient",
                httpStatus: 503,
                message: "Repository binding failed",
                unsent: true,
              },
            },
          }));
          const failed = await run(due);
          expect(failed.retryAttempts).toBe(1);
          const leased = await db.select().from(projectWebhookRegistrations);
          expect(leased).toHaveLength(1);
          expect(leased[0]?.providerDispatchLeaseUntil).toBeInstanceOf(Date);
          const providerStart = must(failed.retryFirstFailedAt, "provider episode");
          expect(providerStart.getTime()).toBeGreaterThan(localStart.getTime());
          resume = new Date(localStart.getTime() + RETRY_GIVE_UP_MS + 1);
          await db.update(runtimes).set({ status: "idle" }).where(eq(runtimes.id, runtimeId));
          expect(await reach(new Date(providerStart.getTime() + RETRY_GIVE_UP_MS))).toBe(false);
          expect(await run(must(failed.dueAt, "provider retry"))).toMatchObject({
            retryAttempts: 1,
            retryFirstFailedAt: providerStart,
          });
          expect(await db.select().from(projectWebhookRegistrations)).toEqual(leased);
          await connectTestRuntime(db, runtimeId);
        }
        transport.mockImplementationOnce(async (...args) => ({
          ...(await acceptRuntimeCommand(...args)),
          result: { ok: true, value: { id: "restored" } },
        }));
        expect(await run(resume)).toMatchObject({
          dueAt: null,
          retryFirstFailedAt: null,
          retryGaveUpAt: null,
        });
        const [restored] = await db
          .select()
          .from(projectGitRemotes)
          .where(eq(projectGitRemotes.id, a.remoteId));
        expect(restored).toMatchObject({
          webhookId: "restored",
          webhookCutoverIntegrationId: null,
          webhookCredentialWitness: credentialWitness,
        });
      } finally {
        transport.mockRestore();
        resetRuntimeConnectionsForTests();
      }
    },
  );

  it.each([
    ["interactive", "untouched"],
    ["worker", "claimed"],
    ["interactive", "possibly sent"],
  ] as const)(
    "%s registration respects %s App cleanup and preserves the installed callback",
    async (caller, stage) => {
      const { db, pat, credentialWitness } = await setupVerifiedPat();
      const originalHook = {
        webhookId: "original-hook",
        webhookSecret: "sealed-original",
        webhookIntegrationId: pat.id,
        webhookRegistrarKind: credentialWitness.kind,
        webhookCredentialWitness: credentialWitness,
        webhookInstalledGeneration: generation,
        webhookCallbackUrl: "https://unc.example/api/webhooks/project",
      };
      const dispatch = {
        prepare: vi.fn<RemoteHookDispatchApi["prepare"]>((connection, ref) =>
          remoteHookDispatch.prepare(connection, ref),
        ),
        send: vi.fn(async () => Promise.reject(new Error("No provider operation expected"))),
      };
      const service = createRemoteHookCleanup({ dispatch, admission: remoteHookDelivery });
      const registration = createRemoteHookRegistration(dispatch, service);
      await db.transaction(async (tx) => {
        await lockAccountDeletionAuthority(tx, a.accountId);
        await tx
          .update(projectGitRemotes)
          .set({ ...originalHook, webhookCutoverIntegrationId: "app" })
          .where(eq(projectGitRemotes.id, a.remoteId));
        await service.recordTarget(tx, {
          target: a,
          hookId: originalHook.webhookId,
          callback: { route: "legacy", url: originalHook.webhookCallbackUrl },
          credentialWitness,
          installedGeneration: generation,
        });
        if (stage === "possibly sent")
          await tx
            .update(projectHookCleanups)
            .set({ providerDispatchStartedAt: past, providerDispatchLeaseUntil: past })
            .where(eq(projectHookCleanups.remoteId, a.remoteId));
      });
      const cleanupJob = createRemoteHookCleanupJob(db, service.worker);
      const held =
        stage === "claimed"
          ? must((await cleanupJob.claim(db, { limit: 1 }))[0], "live ordinary cleanup claim")
          : null;

      if (caller === "interactive") {
        const result = registration.register(db, a);
        if (stage === "untouched") await expect(result).resolves.toBe("registered");
        else
          await expect(result).rejects.toMatchObject({
            name: "RemoteHookRegistrationPendingError",
            notBefore: held?.row.claimUntil ?? null,
          });
      } else {
        await db.transaction((tx) => armRemoteHookReconcile(tx, a));
        const reconcile = createRemoteHookReconcileJob(db, { cleanup: service, registration });
        const item = must((await reconcile.claim(db, { limit: 1 }))[0], "restore demand");
        const outcome = await reconcile.run(item);
        expect(outcome).toEqual(
          held ? { next: held.row.claimUntil, preserveRetry: true } : { next: null },
        );
        await reconcile.complete(item, outcome);
      }

      const [live] = await db
        .select()
        .from(projectGitRemotes)
        .where(eq(projectGitRemotes.id, a.remoteId));
      const [journal] = await db.select().from(projectHookCleanups);
      expect(live).toMatchObject({
        ...originalHook,
        webhookCutoverIntegrationId: stage === "untouched" ? null : "app",
      });
      if (stage === "possibly sent") expect(live?.webhookReplacementPendingAt).toBeInstanceOf(Date);
      else expect(live?.webhookReplacementPendingAt).toBeNull();
      expect(journal).toMatchObject({
        outcome: stage === "untouched" ? "cancelled" : null,
        claimToken: held?.row.claimToken ?? null,
        providerDispatchStartedAt: stage === "possibly sent" ? past : null,
      });
      expect(dispatch.prepare).toHaveBeenCalledTimes(caller === "worker" && !held ? 0 : 1);
      expect(await db.select().from(projectWebhookRegistrations)).toEqual([]);
      if (held) {
        await cleanupJob.complete(held, await cleanupJob.run(held));
        const [cancelled] = await db.select().from(projectHookCleanups);
        expect(cancelled?.outcome).toBe("cancelled");
        const [restored] = await db
          .select()
          .from(projectGitRemotes)
          .where(eq(projectGitRemotes.id, a.remoteId));
        expect(restored).toMatchObject({
          ...originalHook,
          webhookCutoverIntegrationId: null,
          webhookReplacementPendingAt: null,
        });
      }
      expect(dispatch.send).not.toHaveBeenCalled();
    },
  );

  it("retiring a never-sent registration leaves fresh demand after reconcile settlement", async () => {
    const { db, credentialWitness } = await setupVerifiedPat();
    await db.insert(projectWebhookRegistrations).values({
      id: crypto.randomUUID(),
      projectId: a.projectId,
      remoteId: a.remoteId,
      provider: a.provider,
      repoUrl: a.repoUrl,
      forgeRepoId: a.forgeRepoId,
      state: "creating",
      credentialWitness,
      callbackUrl: "https://unc.example/api/webhooks/project/a",
      createdAt: past,
    });
    const deps = dependencies();
    const job = createRemoteHookReconcileJob(db, deps);
    await db.transaction((tx) => armRemoteHookReconcile(tx, a));
    const first = must((await job.claim(db, { limit: 1 }))[0], "initial claim");
    await job.complete(first, await job.run(first));
    expect(deps.registration.register).not.toHaveBeenCalled();
    const resumed = must((await job.claim(db, { limit: 1 }))[0], "rearmed claim");
    expect(resumed.row.demandGeneration).toBeGreaterThan(first.row.demandGeneration);
    await job.complete(resumed, await job.run(resumed));
    expect(deps.registration.register).toHaveBeenCalledTimes(1);
    expect(await job.claim(db, { limit: 1 })).toEqual([]);
  });

  it("wakes only the capable idle runtime for a deletion-owned hook", async () => {
    const { db, credentialWitness } = await setupVerifiedPat();
    const { createRemoteAutomation } = await import("@/server/git/remote-automation");
    const { hasRuntimeDueWork, isRuntimeQuiet, markRuntimeIdleIfQuiet } =
      await import("@/server/runtime/idle");
    const { jobs } = createRemoteAutomation(db, {
      pending: () => Promise.resolve(false),
      claim: () => Promise.resolve(null),
      reconcile: () => Promise.resolve(null),
      settle: () => Promise.resolve({ kind: "settled" as const }),
      settled: () => Promise.resolve(true),
    });
    expect(jobs.changes.name).toBe("remote-hook-change-consumer");
    const { accountId, projectId } = owner;
    const now = new Date();
    await db.insert(projectHookCleanups).values({
      id: "cleanup",
      accountId,
      projectId,
      remoteId: a.remoteId,
      remoteProjectId: projectId,
      repoUrl: a.repoUrl,
      provider: a.provider,
      forgeRepoId: a.forgeRepoId,
      callbackUrl: "https://unc.example/api/webhooks/project/a",
      credentialWitness,
      hookId: "17",

      dueAt: past,
    });
    for (const id of ["old", "ready"])
      await db.insert(runtimes).values({
        id,
        name: id,
        accountId,
        apiKeyHash: id,
        type: "unc_cloud",
        status: "idle",
        capabilities: id === "old" ? [] : [REPOSITORY_BOUND_HOOKS_CAPABILITY],
      });
    await db.insert(projectHookReconciles).values({ projectId, dueAt: past });
    // The ordinary remote cleanup itself is due, not the unbound job.
    expect(await hasRuntimeDueWork(db, "ready", now)).toBe(true);
    await db.update(projectHookCleanups).set({ dueAt: null });
    expect(await hasRuntimeDueWork(db, "ready", now)).toBe(false);
    await db.update(projectHookCleanups).set({ dueAt: past });
    await db.update(projects).set({ canvasDeletionStartedAt: now });
    await db
      .insert(hardDeletionRequests)
      .values({ id: projectId, kind: "project", projectId, accountId });
    await db.update(projectHookCleanups).set({ deletionRequestId: projectId });
    expect(await hasRuntimeDueWork(db, "old", now)).toBe(false);
    expect(await hasRuntimeDueWork(db, "ready", now)).toBe(true);
    expect(await isRuntimeQuiet(db, "ready", now)).toBe(false);
    await db.update(accounts).set({ deletionStartedAt: now });
    await db.update(hardDeletionRequests).set({ dueAt: null });
    await db.insert(hardDeletionRequests).values({ id: accountId, kind: "account", accountId });
    expect(await hasRuntimeDueWork(db, "ready", now)).toBe(false);
    await db.update(projectHookCleanups).set({ deletionRequestId: accountId });
    expect(await hasRuntimeDueWork(db, "ready", now)).toBe(true);
    const capabilities = [REPOSITORY_BOUND_HOOKS_CAPABILITY];
    await connectTestRuntime(db, "ready", {
      session: registerStubRuntimeSocket("ready", capabilities),
    });
    await db.update(projectHookCleanups).set({
      providerDispatchStartedAt: now,
      providerDispatchLeaseUntil: new Date(now.getTime() + 60000),
    });
    await db.update(runtimes).set({ capabilities }).where(eq(runtimes.id, "old"));
    await connectTestRuntime(db, "old", {
      session: registerStubRuntimeSocket("old", capabilities),
    });
    const at = new Date();
    expect(await hasRuntimeDueWork(db, "ready", at)).toBe(false);
    expect(await isRuntimeQuiet(db, "ready", at)).toBe(false);
    expect(await db.transaction((tx) => markRuntimeIdleIfQuiet(tx, "ready", at))).toBe(false);
    await db.update(projectHookCleanups).set({ providerDispatchLeaseUntil: past, dueAt: null });
    expect(await isRuntimeQuiet(db, "ready", at)).toBe(true);
  });

  it("parks a permanent operation failure without suppressing a sibling or rotated generation", async () => {
    const { db, credentialWitness: witness } = await setupVerifiedPat();
    const input = { target: a, credential: witness, operation: "registerWebhook" as const };
    const deps = dependencies();
    deps.registration.register.mockImplementationOnce(async () =>
      withExternalCause(await gateRemoteHookFailure(db, input), () =>
        Promise.reject(new GitProviderError("forbidden", 403, "forbidden")),
      ),
    );
    await db.transaction(async (tx) => {
      await armRemoteHookReconcile(tx, a);
    });
    const job = createRemoteHookReconcileJob(db, deps);
    const [blocked] = await job.claim(db, { limit: 1 });
    await job.complete(must(blocked, "claim"), await job.run(must(blocked, "claim")));
    const [failure] = await db.select().from(externalFailureCauses);
    expect(failure?.blockedAt).toBeInstanceOf(Date);
    expect(await remoteHookFailureBlocked(db, input)).toBe(true);
    expect(await remoteHookFailureBlocked(db, { ...input, target: b })).toBe(false);
    expect(
      await remoteHookFailureBlocked(db, {
        ...input,
        credential: { ...witness, lifecycleRevision: witness.lifecycleRevision + 1 },
      }),
    ).toBe(false);
    expect(remoteHookFailureKey(a, witness, "deleteWebhook").workKind).not.toBe(failure?.workKind);
    await db.insert(integrationChangeEvents).values({
      accountId: owner.accountId,
      integrationId: "unrelated",
      provider: "git_pat",
      kind: "lifecycle",
      lifecycleRevision: 7,
    });
    expect(await consumeRemoteHookChanges(db, 10)).toBe(1);
    const [stillBlocked] = await db
      .select()
      .from(projectHookReconciles)
      .where(eq(projectHookReconciles.remoteId, a.remoteId));
    expect(stillBlocked).toMatchObject({
      demandGeneration: must(blocked, "failed claim").row.demandGeneration,
      retryLastError: "external_cause_blocked",
      dueAt: null,
    });
    expect(await job.claim(db, { limit: 1 })).toEqual([]);
    await db.transaction((tx) => armRemoteHookReconcile(tx, b));
    const [sibling] = await job.claim(db, { limit: 1 });
    expect(sibling?.row.remoteId).toBe(b.remoteId);
    await job.complete(must(sibling, "claim"), await job.run(must(sibling, "claim")));
    await clearExternalFailureCause(db, await gateRemoteHookFailure(db, input));
    const [rearmed] = await db
      .select()
      .from(projectHookReconciles)
      .where(eq(projectHookReconciles.remoteId, a.remoteId));
    expect(rearmed?.dueAt).toBeInstanceOf(Date);
  });

  it("returns expired reconcile work without modifying retry history or replacing another token", async () => {
    const { db } = instance;
    await db.transaction((tx) => armRemoteHookReconcile(tx, a));
    await db.update(projectHookReconciles).set({ retryAttempts: 2 });
    const job = createRemoteHookReconcileJob(db, dependencies());
    const first = must((await job.claim(db, { limit: 1 }))[0], "first claim");
    const release = must(job.release?.(first)[0], "release");
    const scope = eq(projectHookReconciles.remoteId, a.remoteId);
    const read = async () =>
      must((await db.select().from(projectHookReconciles).where(scope))[0], "reconcile row");
    await db
      .update(projectHookReconciles)
      .set({ claimUntil: new Date(0), dueAt: past })
      .where(scope);
    await db.transaction(release);
    expect(await read()).toMatchObject({
      claimToken: null,
      claimUntil: null,
      dueAt: past,
      retryAttempts: first.row.retryAttempts,
      retryNotBefore: first.row.retryNotBefore,
    });
    const second = must((await job.claim(db, { limit: 1 }))[0], "second claim");
    expect(second.row.claimToken).not.toBe(first.row.claimToken);
    const replaced = await read();
    await db.transaction(release);
    expect(await read()).toEqual(replaced);
  });

  it("only returns expired cleanup work that has not dispatched", async () => {
    const { db } = instance;
    await db.insert(projectHookCleanups).values({
      id: a.remoteId,
      ...owner,
      provider: "github",
      repoUrl: a.repoUrl,
      hookId: "cleanup-hook",
      dueAt: past,
      retryAttempts: 2,
      remoteId: a.remoteId,
      remoteProjectId: owner.projectId,
      forgeRepoId: a.forgeRepoId,
      callbackUrl: "https://unc.example/api/webhooks/project/a",
      credentialWitness: witness,
    });
    const job = createRemoteHookCleanupJob(db, {
      run: vi.fn(() => Promise.resolve({ next: null })),
      complete: vi.fn(() => Promise.resolve()),
    });
    const first = must((await job.claim(db, { limit: 1 }))[0], "first claim");
    const release = must(job.release?.(first)[0], "release");
    const scope = eq(projectHookCleanups.id, first.row.id);
    const read = async () =>
      must((await db.select().from(projectHookCleanups).where(scope))[0], "cleanup row");
    await db
      .update(projectHookCleanups)
      .set({ claimUntil: new Date(0), retryLastError: "deletion_dispatch_unknown" })
      .where(scope);
    const unknown = await read();
    await db.transaction(release);
    expect(await read()).toEqual(unknown);
    await db.update(projectHookCleanups).set({ retryLastError: null }).where(scope);
    await db.transaction(release);
    const released = await read();
    expect(released.dueAt).toBeInstanceOf(Date);
    expect(released).toMatchObject({
      claimToken: null,
      claimUntil: null,
      retryAttempts: first.row.retryAttempts,
      retryNotBefore: first.row.retryNotBefore,
    });
    const second = must((await job.claim(db, { limit: 1 }))[0], "second claim");
    expect(second.row.claimToken).not.toBe(first.row.claimToken);
    const replaced = await read();
    await db.transaction(release);
    expect(await read()).toEqual(replaced);
  });

  it("claims a specific cleanup without leasing an earlier sibling or scalar work", async () => {
    const { db } = instance;
    const cleanupBase = {
      accountId: owner.accountId,
      projectId: owner.projectId,
      provider: "github" as const,
      repoUrl: a.repoUrl,
      hookId: "same-hook",
      dueAt: past,
    };
    await db.insert(projectHookCleanups).values([
      { id: "legacy", ...cleanupBase },
      ...[a, b].map((target) => ({
        id: target.remoteId,
        ...cleanupBase,
        repoUrl: target.repoUrl,
        remoteId: target.remoteId,
        remoteProjectId: owner.projectId,
        forgeRepoId: target.forgeRepoId,
        callbackUrl: `https://unc.example/api/webhooks/project/${target.remoteId}`,
        credentialWitness: witness,
      })),
    ]);
    const [later] = await claimRemoteHookCleanups(db, { limit: 1, target: b });
    expect(later?.row.remoteId).toBe(b.remoteId);
    const worker = {
      run: vi.fn(() => Promise.resolve({ next: null })),
      complete: vi.fn(() => Promise.resolve()),
    };
    const job = createRemoteHookCleanupJob(db, worker);
    const [claimed] = await job.claim(db, { limit: 2 });
    expect(claimed?.row.remoteId).toBe(a.remoteId);
    expect(claimed?.row.claimToken).toMatch(/^[a-f0-9-]{36}$/);
    await job.complete(must(claimed, "claim"), await job.run(must(claimed, "claim")));
    expect(worker.run).toHaveBeenCalledOnce();
    expect(worker.complete).toHaveBeenCalledOnce();
    const [legacy] = await db
      .select()
      .from(projectHookCleanups)
      .where(and(eq(projectHookCleanups.id, "legacy")));
    expect(legacy?.claimToken).toBeNull();
  });
});
