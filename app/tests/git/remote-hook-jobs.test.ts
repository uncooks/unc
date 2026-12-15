import { and, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  accounts,
  externalFailureCauses,
  integrationChangeEvents,
  projectGitRemotes,
  projectHookCleanups,
  projects,
  remoteHookReconciles,
} from "@/server/db/schema";
import { clearExternalFailureCause, withExternalCause } from "@/server/external-failure";
import "@/server/git/forge-retry";
import {
  armRemoteHookReconcile,
  consumeRemoteHookChanges,
  createRemoteHookCleanupJob,
  createRemoteHookReconcileJob,
  retryRemoteHookCleanupWithVerifiedRegistrar,
} from "@/server/git/remote-hook-jobs";
import {
  gateRemoteHookFailure,
  remoteHookFailureBlocked,
  remoteHookFailureKey,
} from "@/server/git/remote-hook-failure";
import { GitProviderError } from "@/server/git/errors";
import type {
  RemoteHookCredentialWitness,
  RemoteHookTarget,
} from "@/server/git/remote-hook-contracts";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { must } from "../helpers/assert";

const mocks = vi.hoisted(() => ({ select: vi.fn() }));
vi.mock("@/server/git/remote-connection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/git/remote-connection")>()),
  requireRemoteSelection: mocks.select,
}));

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
});
afterEach(async () => {
  await destroyTestDatabase(instance.pglite);
});

function dependencies(register = vi.fn(() => Promise.resolve("registered" as const))) {
  return {
    registration: {
      register,
      status: vi.fn(),
      acknowledgeManualResolution: vi.fn(),
    },
    cleanup: { recordTarget: vi.fn(), retirementStatus: vi.fn() },
  };
}

describe("remote hook jobs", () => {
  it("rearms a rotated parked cleanup but leaves manual and sibling evidence alone", async () => {
    const { db } = instance;
    const rotated = { ...witness, lifecycleRevision: 2 };
    const ownerSnapshot = {
      accountId: owner.accountId,
      projectId: owner.projectId,
      remoteProjectId: owner.projectId,
      provider: "github" as const,
      credentialWitness: witness,
      completedAt: past,
      outcome: "gave_up" as const,
      retryGaveUpAt: past,
      retryLastError: "external_cause_blocked",
    };
    await db.insert(projectHookCleanups).values([
      {
        ...ownerSnapshot,
        id: "rotated",
        remoteId: a.remoteId,
        repoUrl: a.repoUrl,
        forgeRepoId: a.forgeRepoId,
        hookId: "1",
        callbackUrl: "https://unc.example/api/webhooks/project/a",
      },
      {
        ...ownerSnapshot,
        id: "manual",
        remoteId: a.remoteId,
        repoUrl: a.repoUrl,
        forgeRepoId: a.forgeRepoId,
        hookId: "2",
        callbackUrl: "https://unc.example/api/webhooks/project/a",
        manualBlock: { generation, code: "credential_unavailable" },
      },
      {
        ...ownerSnapshot,
        id: "sibling",
        remoteId: b.remoteId,
        repoUrl: b.repoUrl,
        forgeRepoId: b.forgeRepoId,
        hookId: "1",
        callbackUrl: "https://unc.example/api/webhooks/project/b",
        credentialWitness: { ...witness, integrationId: "other" },
      },
    ]);
    await db.insert(integrationChangeEvents).values({
      accountId: a.accountId,
      integrationId: witness.integrationId,
      provider: "git_pat",
      kind: "lifecycle",
      lifecycleRevision: 2,
    });
    const resolve = vi.fn(() => Promise.resolve(rotated));
    expect(await consumeRemoteHookChanges(db, 10, { resolveCleanupWitness: resolve })).toBe(1);
    expect(resolve).toHaveBeenCalledOnce();
    const rows = await db.select().from(projectHookCleanups);
    expect(rows.find(({ id }) => id === "rotated")).toMatchObject({
      outcome: null,
      credentialWitness: witness,
    });
    expect(rows.find(({ id }) => id === "manual")).toMatchObject({
      outcome: "gave_up",
      manualBlock: { generation },
    });
    expect(rows.find(({ id }) => id === "sibling")?.outcome).toBe("gave_up");
    expect(
      await db.transaction((tx) =>
        retryRemoteHookCleanupWithVerifiedRegistrar(
          tx,
          a,
          {
            cleanupId: "manual",
            expectedManualGeneration: "stale",
          },
          resolve,
        ),
      ),
    ).toBe(false);
    expect(
      await db.transaction((tx) =>
        retryRemoteHookCleanupWithVerifiedRegistrar(
          tx,
          a,
          {
            cleanupId: "manual",
            expectedManualGeneration: generation,
          },
          resolve,
        ),
      ),
    ).toBe(true);
    const [manual] = await db
      .select()
      .from(projectHookCleanups)
      .where(eq(projectHookCleanups.id, "manual"));
    expect(manual).toMatchObject({
      outcome: null,
      manualBlock: null,
      manualResolution: null,
      credentialWitness: witness,
    });
  });

  it("isolates eligibility loss and default changes; a superseded claim cannot register", async () => {
    const { db } = instance;
    await db.insert(integrationChangeEvents).values({
      accountId: owner.accountId,
      integrationId: "removed",
      provider: "git_pat",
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

  it("parks a permanent operation failure without suppressing a sibling or rotated generation", async () => {
    const { db } = instance;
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
        credential: { ...witness, lifecycleRevision: 2 },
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
      .from(remoteHookReconciles)
      .where(eq(remoteHookReconciles.remoteId, a.remoteId));
    expect(stillBlocked).toMatchObject({
      demandGeneration: must(blocked, "failed claim").row.demandGeneration,
      retryLastError: "external_cause_blocked",
      dueAt: null,
    });
    const [sibling] = await job.claim(db, { limit: 1 });
    expect(sibling?.row.remoteId).toBe(b.remoteId);
    await job.complete(must(sibling, "claim"), await job.run(must(sibling, "claim")));
    await clearExternalFailureCause(db, await gateRemoteHookFailure(db, input));
    const [rearmed] = await db
      .select()
      .from(remoteHookReconciles)
      .where(eq(remoteHookReconciles.remoteId, a.remoteId));
    expect(rearmed?.dueAt).toBeInstanceOf(Date);
  });

  it("passes only remote cleanup rows to the cleanup worker and issues a UUID claim", async () => {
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
      {
        id: "exact",
        ...cleanupBase,
        remoteId: a.remoteId,
        remoteProjectId: owner.projectId,
        forgeRepoId: a.forgeRepoId,
        callbackUrl: "https://unc.example/api/webhooks/project/a",
        credentialWitness: witness,
      },
    ]);
    const worker = {
      run: vi.fn(() => Promise.resolve({ next: null })),
      complete: vi.fn(() => Promise.resolve()),
    };
    const job = createRemoteHookCleanupJob(db, worker, {
      resolveCleanupWitness: () => Promise.resolve(witness),
    });
    const [claimed] = await job.claim(db, { limit: 2 });
    expect(claimed?.row.id).toBe("exact");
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
