import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  accounts,
  projects,
  projectGitRemotes,
  externalFailureCredentialEpochs,
  externalFailureCauses,
  externalFailureBlockedWork,
} from "@/server/db/schema";
import {
  acquireExternalAdmission,
  externalAdmissionObservationSql,
  admitExternalObservation,
  createExternalAttemptCache,
  invalidateExternalAttempt,
  withExternalAttempt,
  withExternalReadAttempt,
  type ExternalAdmission,
  lockOwnersSkipLocked,
  markUnblockPending,
  externalBlockedWorkSql,
  bumpCredentialEpoch,
  classifyExternalFailure,
  classifyRepositoryNotFound,
  clearExternalFailureCause,
  clearExternalFailureCauses,
  credentialKeyFor,
  externalCauseBlockedSql,
  externalCauseGate,
  externalFailureFromError,
  externalFailureReport,
  externalRetryDecision,
  externalWorkRegistryComplete,
  integrationScopeKey,
  linkBlockedWork,
  promoteRepositoryUrlCauses,
  registerExternalWorkKind,
  repositoryScopeKey,
  withExternalCause,
  type ExternalCauseKey,
} from "@/server/external-failure";
import { createExternalFailureUnblockSweepJob } from "@/server/external-failure/unblock-sweep";
import {
  GitProviderError,
  ProjectRepositoryMismatchError,
  ProviderCredentialBindingError,
  RepositoryIdLookupUnavailableError,
  RepositoryIdentityPreparationError,
} from "@/server/git/errors";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { publicExternalFailure } from "@/server/external-failure/surfacing";
import { instrumentPgliteStatements, createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { createSqlStatementCounter } from "../helpers/sql-budget";
import { must } from "../helpers/assert";
import { seedAccount } from "../helpers/secrets";
import { EmailSendError } from "@/server/email/sender";
import { RETRY_GIVE_UP_MS } from "@/server/retry-policy";

const start = new Date("2026-11-01T00:00:00Z");
const key: ExternalCauseKey = {
  accountId: null,
  system: "storage",
  scopeKey: "storage:s3",
  workKind: "storage_delete:DeleteObject",
  credentialKey: "storagecfg:fixture",
};
const failure = new GitProviderError("sensitive provider response", 503, "transient");
const hooks = {
  settleOutstanding: vi.fn(() => Promise.resolve()),
  unblock: vi.fn(() => Promise.resolve()),
};
let fixture: Awaited<ReturnType<typeof createTestDatabase>>;
beforeEach(async () => {
  fixture = await createTestDatabase();
  vi.clearAllMocks();
  registerExternalWorkKind("storage_delete", hooks);
  registerExternalWorkKind("email_delivery", hooks);
  registerExternalWorkKind("forge_repository_id_repair", hooks);
  registerExternalWorkKind("forge_review_request", hooks);
});
afterEach(async () => {
  await destroyTestDatabase(fixture.pglite);
});

async function addUrlWitness(
  projectId: string,
  accountId: string,
  repoUrl: string,
  generation?: string,
) {
  await fixture.db.insert(projects).values({ id: projectId, slug: projectId, accountId });
  const remoteId = projectId + "-remote";
  await fixture.db.insert(projectGitRemotes).values({
    id: remoteId,
    projectId,
    accountId,
    ...repositoryCoordinates(repoUrl),
    name: "origin",
    defaultBranch: "main",
    state: "quarantined",
    forgeAutomationEpoch: generation,
  });
  return remoteId;
}

function verifyIdentity(remoteId: string, forgeRepoId: string) {
  return fixture.db
    .update(projectGitRemotes)
    .set({ state: "attached", forgeRepoId })
    .where(eq(projectGitRemotes.id, remoteId));
}

describe("external failure policy", () => {
  it.each([
    [new GitProviderError("", 401, "unauthorized"), "access"],
    [new GitProviderError("", 403, "forbidden"), "access"],
    [new GitProviderError("", 403, "rate_limited"), "transient"],
    [new GitProviderError("", 404, "not_found"), "unit"],
    [new GitProviderError("", null, "ambiguous"), "ambiguous"],
    [new ProjectRepositoryMismatchError(), "access"],
    [new ProviderCredentialBindingError(), "access"],
    [new RepositoryIdLookupUnavailableError(), "access"],
    [new RuntimeRequiredError(), "wait"],
    [{ name: "CommandNotDispatchedError", missingCapabilities: ["toolchains-v1"] }, "transient"],
    [{ name: "CommandNotDispatchedError" }, "wait"],
    [{ name: "RuntimeRequiredError" }, "wait"],
    [{ name: "SlackApiError", code: "invalid_auth" }, "access"],
    [{ name: "SlackApiError", code: "missing_scope" }, "access"],
    [{ name: "EmailSendError", permanent: true }, "unit"],
    [
      new EmailSendError("secret SMTP payload", {
        permanent: true,
        cause: Object.assign(new Error("SMTP response"), { code: "EAUTH", responseCode: 535 }),
      }),
      "access",
    ],
    [{ name: "EmailSendError", permanent: false }, "transient"],
    [{ name: "ForgeOAuthTokenError", reauthRequired: true }, "access"],
    [{ name: "CommandAckRejectedError", errorClass: "auth_rejected" }, "access"],
    [{ name: "CommandAckRejectedError" }, "transient"],
    [{ name: "PushError", statusCode: 410 }, "unit"],
    [new Error("payload must not escape"), "unknown"],
  ])("classifies %j as %s without retaining content", (error, expected) => {
    const report = classifyExternalFailure(error);
    expect(report.disposition).toBe(expected);
    expect(JSON.stringify(report)).not.toContain("sensitive");
    expect(JSON.stringify(report)).not.toContain("payload must not escape");
  });
  it("surfaces missing repository identity without attributing it to runtime version", async () => {
    const missing = new RepositoryIdLookupUnavailableError();
    const wrapped = new RepositoryIdentityPreparationError(missing);
    const hint = "Repository identity could not be verified. Check repository access, then Retry";
    expect(classifyExternalFailure(missing)).toMatchObject({ disposition: "access", hint });
    expect(classifyExternalFailure(wrapped)).toMatchObject({ disposition: "access", hint });
    const admission = await externalCauseGate(fixture.db, key, { now: start });
    const cause = must(
      await record(externalFailureReport(admission, wrapped), start),
      "expected persisted cause",
    );
    expect(publicExternalFailure(cause).hint).toBe(hint);
  });
  it("uses repository evidence for a resource 404", async () => {
    const missing = new GitProviderError("", 404, "not_found");
    expect((await classifyRepositoryNotFound(missing, () => Promise.resolve({}))).disposition).toBe(
      "unit",
    );
    expect(
      (await classifyRepositoryNotFound(missing, () => Promise.reject(missing))).disposition,
    ).toBe("access");
  });
  it("retains first failure across new units and long inactivity", async () => {
    const admission = await externalCauseGate(fixture.db, key, { now: start });
    const report = externalFailureReport(admission, failure);
    const first = await record(report, start);
    expect(first?.firstFailedAt).toEqual(start);
    const next = await externalCauseGate(fixture.db, key, {
      now: new Date(start.getTime() + RETRY_GIVE_UP_MS + 1),
    });
    expect(next.blocked).toBe(true);
    expect(hooks.settleOutstanding).toHaveBeenCalledTimes(1);
    const decision = externalRetryDecision(
      { attempts: 0, firstFailedAt: null },
      externalFailureReport(next, failure),
      first,
      new Date(start.getTime() + RETRY_GIVE_UP_MS),
    );
    expect(decision.gaveUpAt).not.toBeNull();
  });
  it("settles access immediately; unit failure creates no episode", async () => {
    const admission = await externalCauseGate(fixture.db, key, { now: start });
    expect(
      await record(
        externalFailureReport(admission, new GitProviderError("", 404, "not_found")),
        start,
      ),
    ).toBeNull();
    expect((await externalCauseGate(fixture.db, key, { now: start })).firstFailedAt).toBeNull();
    const blocked = await record(
      externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
      start,
    );
    expect(blocked?.blockedAt).toEqual(start);
  });
  it("fences equal-clock failures and success across reset", async () => {
    const old = await externalCauseGate(fixture.db, key, { now: start });
    const cause = await record(externalFailureReport(old, failure), start);
    expect(await clearExternalFailureCause(fixture.db, old, start)).toEqual({
      outcome: "healthy_noop",
    });
    await clearExternalFailureCauses(
      fixture.db,
      { accountId: null, causeId: must(cause, "recorded cause").id },
      "retry",
    );
    expect(await record(externalFailureReport(old, failure), start)).toBeNull();
    const fresh = await externalCauseGate(fixture.db, key, { now: start });
    expect(fresh.episode).toBe((cause?.episode ?? 0) + 1);
    expect(fresh.firstFailedAt).toBeNull();
    expect(await clearExternalFailureCause(fixture.db, fresh, start)).toEqual({
      outcome: "healthy_noop",
    });
  });
  it("healthy success does not fence a later provider failure admitted before its first episode", async () => {
    const old = await externalCauseGate(fixture.db, key, { now: start });
    expect(await clearExternalFailureCause(fixture.db, old, start)).toEqual({
      outcome: "healthy_noop",
    });
    const failed = must(
      await record(externalFailureReport(old, failure), start),
      "recorded failure",
    );
    expect(failed).toMatchObject({ episode: old.episode, firstFailedAt: start, failureCount: 1 });
    expect(old.causeId).toBeNull();
    const fresh = await externalCauseGate(fixture.db, key, { now: start });
    expect(fresh).toMatchObject({ causeId: failed.id, firstFailedAt: start, episode: old.episode });
  });
  it("clamps Retry-After to the earlier shared-cause deadline; waits stay uncharged on the episode clock", async () => {
    const old = await externalCauseGate(fixture.db, key, { now: start });
    const cause = await record(externalFailureReport(old, failure), start);
    const later = new Date(start.getTime() + RETRY_GIVE_UP_MS - 1000);
    const decision = externalRetryDecision(
      { attempts: 0, firstFailedAt: null },
      externalFailureReport(old, failure),
      cause,
      later,
      RETRY_GIVE_UP_MS,
    );
    expect(decision.firstFailedAt).toEqual(start);
    expect(decision.notBefore).toEqual(new Date(start.getTime() + RETRY_GIVE_UP_MS));
    const wait = externalRetryDecision(
      { attempts: 0, firstFailedAt: null },
      externalFailureReport(old, new RuntimeRequiredError()),
      null,
      later,
    );
    expect(wait).toEqual({
      attempts: 0,
      firstFailedAt: later,
      notBefore: new Date(later.getTime() + 5000),
      gaveUpAt: null,
    });
    const runtimeWait = externalFailureReport(old, new RuntimeRequiredError());
    const aged = new Date(later.getTime() + 60_000);
    expect(
      externalRetryDecision({ attempts: 2, firstFailedAt: later }, runtimeWait, null, aged),
    ).toEqual({
      attempts: 2,
      firstFailedAt: later,
      notBefore: new Date(aged.getTime() + 60_000),
      gaveUpAt: null,
    });
    const capped = new Date(later.getTime() + 3_600_000);
    expect(
      externalRetryDecision({ attempts: 2, firstFailedAt: later }, runtimeWait, null, capped)
        .notBefore,
    ).toEqual(new Date(capped.getTime() + 300_000));
    const deadline = new Date(later.getTime() + RETRY_GIVE_UP_MS);
    expect(
      externalRetryDecision({ attempts: 2, firstFailedAt: later }, runtimeWait, null, deadline),
    ).toEqual({ attempts: 2, firstFailedAt: later, notBefore: null, gaveUpAt: deadline });
    const superseded = externalRetryDecision(
      { attempts: 3, firstFailedAt: null },
      externalFailureReport(old, failure),
      null,
      later,
    );
    expect(superseded).toEqual({
      attempts: 3,
      firstFailedAt: null,
      notBefore: new Date(later.getTime() + 5000),
      gaveUpAt: null,
    });
  });
  it("captures epoch before the first failure of a credential", async () => {
    const account = await seedAccount(fixture.db, { slug: "external-fixture" });
    const scoped: ExternalCauseKey = {
      ...key,
      accountId: account.id,
      system: "email",
      scopeKey: "email:smtp",
      workKind: "email_delivery:sendMail",
      credentialKey: "none",
    };
    const old = await externalCauseGate(fixture.db, scoped, { now: start });
    await fixture.db.transaction(async (tx) => {
      await bumpCredentialEpoch(tx, account.id, "none");
    });
    expect(await record(externalFailureReport(old, failure), start)).toBeNull();
  });
  it("isolates credentials/operations and uses safe tagged reports", async () => {
    const admission = await externalCauseGate(fixture.db, key, { now: start });
    await record(
      externalFailureReport(admission, new GitProviderError("secret", 403, "forbidden")),
      start,
    );
    expect(
      (await externalCauseGate(fixture.db, { ...key, credentialKey: "another" }, { now: start }))
        .blocked,
    ).toBe(false);
    const other = await externalCauseGate(
      fixture.db,
      { ...key, credentialKey: "other" },
      { now: start },
    );
    try {
      await withExternalCause(other, () => Promise.reject(failure));
    } catch (error) {
      expect(error).toBe(failure);
      expect(externalFailureFromError(failure)?.failure.message).not.toContain("sensitive");
    }
    expect(integrationScopeKey("i")).toBe("integration:i");
    expect(
      repositoryScopeKey({
        provider: "github",
        repoId: "7",
        repoUrl: "https://github.com/A/B.git",
      }),
    ).toBe("repo:github:github.com:7");
    expect(
      credentialKeyFor({ kind: "pat", secretId: "s", secretUpdatedAt: start.toISOString() }),
    ).toBe("pat:s");
  });
  it("seeds exhausted legacy clocks, links blocked owners and unblocks exact links", async () => {
    const admission = await externalCauseGate(fixture.db, key, {
      firstFailedAt: start,
      now: new Date(start.getTime() + RETRY_GIVE_UP_MS),
      owner: { workKind: "file_blobs", workId: "blob" },
    });
    expect(admission.blocked).toBe(true);
    await linkBlockedWork(
      fixture.db,
      await persistedCauseId(admission),
      { workKind: "file_blobs", workId: "blob" },
      start,
    );
    expect(externalCauseBlockedSql(key, start)).toBeDefined();
    await clearExternalFailureCauses(
      fixture.db,
      { accountId: null, causeId: await persistedCauseId(admission) },
      "retry",
    );
    expect(hooks.unblock).toHaveBeenCalledWith(
      expect.anything(),
      expect.arrayContaining([expect.objectContaining({ workId: "blob" })]),
    );
  });
  it.each([
    ["github", "HTTPS://GitHub.COM:443/A/B.git/", "github.com/a/b"],
    ["gitlab", "https://GitLab.example:443/Group/Repo.GIT/", "gitlab.example/Group/Repo"],
  ] as const)(
    "captures canonical %s repository provenance in its single admission read",
    async (provider, repoUrl, canonicalUrl) => {
      const account = await seedAccount(fixture.db, { slug: `provenance-${provider}` });
      const projectId = `provenance-${provider}`;
      const remoteId = await addUrlWitness(projectId, account.id, repoUrl, "scope-generation");
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(fixture.pglite, counter);
      try {
        const key: ExternalCauseKey = {
          accountId: account.id,
          system: provider,
          credentialKey: "pat:provenance",
          scopeKey: repositoryScopeKey({ provider, repoUrl }),
          workKind: "forge_repository_id_repair:probe",
        };
        for (const mode of ["standalone", "folded"]) {
          counter.reset();
          const admission =
            mode === "standalone"
              ? await externalCauseGate(fixture.db, key)
              : await admitExternalObservation(
                  fixture.db,
                  must(
                    (
                      await fixture.db
                        .select({
                          admission: externalAdmissionObservationSql(key),
                        })
                        .from(projects)
                        .where(eq(projects.id, projectId))
                    )[0]?.admission,
                    "folded repository admission",
                  ),
                  {
                    slow: {
                      lockOwner: () =>
                        Promise.reject(new Error("healthy repository admission took slow route")),
                    },
                  },
                );
          expect(admission.repositoryScope).toEqual({
            projectId,
            remoteId,
            accountId: account.id,
            provider,
            canonicalUrl,
            remoteScopeGeneration: "scope-generation",
            forgeRepoId: null,
          });
          expect(counter.counts()).toMatchObject({
            statements: 1,
            reads: 1,
            writes: 0,
            locks: 0,
            transactions: 0,
          });
        }
      } finally {
        restore();
      }
    },
  );

  it.each(["aggregate", "explicit", "selected", "selected-null", "folded"] as const)(
    "charges shared-URL failures with a %s project witness in one healthy read",
    async (mode) => {
      const account = await seedAccount(fixture.db, { slug: `shared-url-${mode}` });
      const repoUrl = "https://github.com/shared/repository.git";
      const projectIds = ["shared-url-a", "shared-url-b"] as const;
      for (const id of projectIds) await addUrlWitness(id, account.id, repoUrl, `generation-${id}`);
      const sharedKey: ExternalCauseKey = {
        accountId: account.id,
        system: "github",
        credentialKey: "pat:shared-url",
        scopeKey: repositoryScopeKey({ provider: "github", repoUrl }),
        workKind: "forge_review_request:request_reviewers",
      };
      const counter = createSqlStatementCounter();
      const restore = instrumentPgliteStatements(fixture.pglite, counter);
      let admission: ExternalAdmission;
      try {
        if (mode === "folded") {
          const options = { projectId: sql<string>`${projects.id}` };
          const [row] = await fixture.db
            .select({ observation: externalAdmissionObservationSql(sharedKey, options) })
            .from(projects)
            .where(eq(projects.id, projectIds[0]));
          admission = await admitExternalObservation(
            fixture.db,
            must(row?.observation, "folded shared-URL observation"),
            {
              ...options,
              slow: {
                lockOwner: () =>
                  Promise.reject(new Error("healthy folded admission took slow route")),
              },
            },
          );
        } else {
          admission = await externalCauseGate(
            fixture.db,
            ["selected", "selected-null"].includes(mode)
              ? {
                  sql: sql`SELECT ${sharedKey.accountId}::text AS account_id, ${sharedKey.system}::text AS system,
                ${sharedKey.scopeKey}::text AS scope_key, ${sharedKey.workKind}::text AS work_kind,
                ${sharedKey.credentialKey}::text AS credential_key, ${mode === "selected-null" ? null : projectIds[0]}::text AS project_id,
                ${mode === "selected-null" ? null : "selected-integration"}::text AS integration_id, 'selected-fingerprint'::text AS fingerprint`,
                }
              : sharedKey,
            ["selected", "selected-null"].includes(mode)
              ? {
                  projectId: sql<string | null>`external_key.project_id`,
                  selectedIntegrationId: sql<string | null>`external_key.integration_id`,
                  rowContext: sql`jsonb_build_object('fingerprint', external_key.fingerprint)`,
                }
              : mode === "explicit"
                ? { projectId: projectIds[0] }
                : {},
          );
        }
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
        });
      } finally {
        restore();
      }
      expect(admission.repositoryWitness?.map((scope) => scope.projectId)).toEqual(
        ["aggregate", "selected-null"].includes(mode) ? projectIds : [projectIds[0]],
      );
      expect(admission.projectId).toBe(
        ["aggregate", "selected-null"].includes(mode) ? null : projectIds[0],
      );
      if (!["aggregate", "selected-null"].includes(mode))
        expect(admission.repositoryScope).toMatchObject({
          projectId: projectIds[0],
          remoteScopeGeneration: `generation-${projectIds[0]}`,
        });
      if (["selected", "selected-null"].includes(mode)) {
        expect(admission.integrationId).toBe(
          mode === "selected-null" ? null : "selected-integration",
        );
        expect(admission.rowContext).toEqual({ fingerprint: "selected-fingerprint" });
      }
      const cause = await record(externalFailureReport(admission, failure), start);
      expect(cause).toMatchObject({
        scopeKey: sharedKey.scopeKey,
        firstFailedAt: start,
        failureCount: 1,
        projectId: ["aggregate", "selected-null"].includes(mode) ? null : projectIds[0],
      });
    },
  );

  it("charges a raw git URL failure with an empty project witness", async () => {
    const account = await seedAccount(fixture.db, { slug: "empty-url-witness" });
    const rawKey: ExternalCauseKey = {
      accountId: account.id,
      system: "git",
      credentialKey: "pat:raw-empty",
      scopeKey: "repo-url:github.com/no/project",
      workKind: "commit_artifact_reconcile:ListBranchCommits",
    };
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(fixture.pglite, counter);
    let admission: ExternalAdmission;
    try {
      admission = await externalCauseGate(fixture.db, rawKey);
      expect(counter.counts()).toMatchObject({
        statements: 1,
        reads: 1,
        writes: 0,
        locks: 0,
        transactions: 0,
      });
    } finally {
      restore();
    }
    expect(admission.repositoryWitness).toEqual([]);
    expect(admission.repositoryScope).toBeUndefined();
    expect(await record(externalFailureReport(admission, failure), start)).toMatchObject({
      scopeKey: rawKey.scopeKey,
      firstFailedAt: start,
      failureCount: 1,
    });
  });

  it("promotes raw git URL failure evidence using captured forge provenance", async () => {
    const account = await seedAccount(fixture.db, { slug: "raw-git-provenance" });
    const repoUrl = "https://github.com/A/Raw.git";
    const remoteId = await addUrlWitness("raw-git-project", account.id, repoUrl);
    const repairKey: ExternalCauseKey = {
      accountId: account.id,
      system: "github",
      credentialKey: "pat:raw-git",
      scopeKey: repositoryScopeKey({ provider: "github", repoUrl }),
      workKind: "forge_repository_id_repair:probe",
    };
    const rawKey: ExternalCauseKey = {
      ...repairKey,
      system: "git",
      workKind: "commit_artifact_reconcile:ListBranchCommits",
    };
    const raw = await externalCauseGate(fixture.db, rawKey);
    expect(raw.repositoryScope?.provider).toBe("github");
    await record(externalFailureReport(raw, failure), start);
    const repair = await externalCauseGate(fixture.db, repairKey);
    await verifyIdentity(remoteId, "7");
    expect(
      await promoteRepositoryUrlCauses(fixture.db, {
        accountId: account.id,
        credentialKey: repairKey.credentialKey,
        urlScopeKey: repairKey.scopeKey,
        repositoryScopeKey: repositoryScopeKey({ provider: "github", repoUrl, repoId: "7" }),
        admission: repair,
      }),
    ).toBe(true);
    expect((await fixture.db.select().from(externalFailureCauses))[0]).toMatchObject({
      system: "git",
      scopeKey: "repo:github:github.com:7",
      firstFailedAt: start,
    });
    const late = await externalCauseGate(fixture.db, {
      ...rawKey,
      workKind: "repository_lineage_probe:VerifyRepositoryLineage",
    });
    await record(externalFailureReport(late, failure), start);
    expect(
      (await fixture.db.select().from(externalFailureCauses)).every(
        (row) => row.scopeKey === "repo:github:github.com:7",
      ),
    ).toBe(true);
  });

  it("promotes URL-scoped failure clocks", async () => {
    const account = await seedAccount(fixture.db, { slug: "repo-fixture" });
    const scoped: ExternalCauseKey = {
      ...key,
      accountId: account.id,
      system: "github",
      workKind: "forge_review_request:request_reviewers",
      scopeKey: "repo-url:github.com/a/b",
    };
    const remoteId = await addUrlWitness(
      "promotion-project",
      account.id,
      "https://github.com/A/B.git",
    );
    await record(
      externalFailureReport(await externalCauseGate(fixture.db, scoped, { now: start }), failure),
      start,
    );
    const admission = await externalCauseGate(
      fixture.db,
      { ...scoped, workKind: "forge_repository_id_repair:probe" },
      { now: start },
    );
    await verifyIdentity(remoteId, "7");
    await promoteRepositoryUrlCauses(fixture.db, {
      accountId: account.id,
      credentialKey: scoped.credentialKey,
      urlScopeKey: scoped.scopeKey,
      repositoryScopeKey: "repo:github:github.com:7",
      admission,
    });
    const [row] = await fixture.db
      .select()
      .from(externalFailureCauses)
      .where(eq(externalFailureCauses.scopeKey, "repo:github:github.com:7"));
    expect(row?.firstFailedAt).toEqual(start);
  });
  it("keeps skipped owners pending and revives them through the owner-first sweep", async () => {
    const account = await seedAccount(fixture.db, { slug: "pending-owner" });
    let available = false;
    const revived = vi.fn();
    registerExternalWorkKind("storage_delete", {
      settleOutstanding: hooks.settleOutstanding,
      unblock: async (tx, links) => {
        if (!available) {
          await markUnblockPending(tx, links);
          return;
        }
        const owners = await lockOwnersSkipLocked(
          tx,
          accounts,
          links.map((link) => link.workId),
        );
        if (owners.locked.includes(account.id)) revived();
        else await markUnblockPending(tx, links);
      },
      lockUnblockOwners: async (tx, links) => {
        if (!available) return { locked: [], skipped: links };
        const owners = await lockOwnersSkipLocked(
          tx,
          accounts,
          links.map((link) => link.workId),
        );
        return {
          locked: links.filter((link) => owners.locked.includes(link.workId)),
          skipped: links.filter((link) => !owners.locked.includes(link.workId)),
        };
      },
    });
    const admission = await externalCauseGate(fixture.db, key, { now: start });
    await record(
      externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
      start,
    );
    await linkBlockedWork(
      fixture.db,
      await persistedCauseId(admission),
      { workKind: "accounts", workId: account.id },
      start,
    );
    await clearExternalFailureCauses(
      fixture.db,
      { accountId: null, causeId: await persistedCauseId(admission) },
      "retry",
    );
    const [pending] = await fixture.db.select().from(externalFailureBlockedWork);
    expect(pending?.unblockPendingAt).toBeInstanceOf(Date);
    expect(pending?.unblockEpisode).toBe(1);
    const held = () =>
      fixture.db.execute<{ blocked: boolean }>(
        sql`SELECT ${externalBlockedWorkSql("accounts", sql`${account.id}`)} AS blocked`,
      );
    expect((await held()).rows[0]?.blocked).toBe(true);
    const sweep = createExternalFailureUnblockSweepJob(fixture.db);
    const [claimed] = await sweep.claim(fixture.db, { limit: 1 });
    if (!claimed) throw new Error("expected pending unblock");
    await sweep.run(claimed);
    expect(revived).not.toHaveBeenCalled();
    available = true;
    // A later reset supersedes the captured episode; the first pass refreshes it, not the owner.
    await fixture.db
      .update(externalFailureCauses)
      .set({ episode: 2 })
      .where(eq(externalFailureCauses.id, await persistedCauseId(admission)));
    await sweep.run(claimed);
    expect(revived).not.toHaveBeenCalled();
    expect((await fixture.db.select().from(externalFailureBlockedWork))[0]?.unblockEpisode).toBe(2);
    await sweep.run(claimed);
    expect(revived).toHaveBeenCalledOnce();
    expect(await fixture.db.select().from(externalFailureBlockedWork)).toEqual([]);
    expect((await held()).rows[0]?.blocked).toBe(false);
  });
  it("retains an unregistered owner's reset for the sweep", async () => {
    const { EXTERNAL_WORK_KINDS } = await import("@/server/external-failure/registry");
    const registration = EXTERNAL_WORK_KINDS.storage_delete;
    if (!registration) throw new Error("missing work kind");
    const saved = { ...registration };
    const stubKey = Symbol.for("unc.external-failure.unimplemented");
    const stub = (globalThis as { [stubKey]?: () => Promise<never> })[stubKey];
    if (!stub) throw new Error("missing registry stub");
    registerExternalWorkKind("storage_delete", {
      settleOutstanding: stub,
      unblock: stub,
      lockUnblockOwners: stub,
    });
    try {
      const admission = await externalCauseGate(fixture.db, key, { now: start });
      await record(
        externalFailureReport(admission, new GitProviderError("", 403, "forbidden")),
        start,
      );
      await linkBlockedWork(
        fixture.db,
        await persistedCauseId(admission),
        { workKind: "fixture", workId: "one" },
        start,
      );
      await clearExternalFailureCauses(
        fixture.db,
        { accountId: null, causeId: await persistedCauseId(admission) },
        "retry",
      );
      const [pending] = await fixture.db.select().from(externalFailureBlockedWork);
      expect(pending?.unblockPendingAt).toBeInstanceOf(Date);
      expect(pending?.unblockEpisode).toBe(1);
      if (!pending) throw new Error("missing pending owner");
      const sweep = createExternalFailureUnblockSweepJob(fixture.db);
      await sweep.run(pending);
      expect(await fixture.db.select().from(externalFailureBlockedWork)).toHaveLength(1);
      const revive = vi.fn(() => Promise.resolve());
      registerExternalWorkKind("storage_delete", {
        settleOutstanding: hooks.settleOutstanding,
        unblock: revive,
        lockUnblockOwners: (_tx, links) => Promise.resolve({ locked: links, skipped: [] }),
      });
      await sweep.run(pending);
      expect(revive).toHaveBeenCalledOnce();
      expect(await fixture.db.select().from(externalFailureBlockedWork)).toEqual([]);
    } finally {
      registerExternalWorkKind("storage_delete", saved);
    }
  });
  it.each(["retry", "sweep"] as const)(
    "%s retires persisted refresh causes and links without reviving manager demand",
    async (mode) => {
      const { EXTERNAL_WORK_KINDS, externalWorkRegistration } =
        await import("@/server/external-failure/registry");
      expect(EXTERNAL_WORK_KINDS.git_fetch).toBeUndefined();
      expect(() => externalWorkRegistration("git_fetch:RefreshWorktree")).toThrow(
        "Unregistered external work kind",
      );
      const account = await seedAccount(fixture.db, { slug: "retired-refresh" });
      const [project] = await fixture.db
        .insert(projects)
        .values({
          id: "retired-project",
          slug: "retired-project",
          accountId: account.id,
        })
        .returning();
      if (!project) throw new Error("missing project");
      const [cause] = await fixture.db
        .insert(externalFailureCauses)
        .values({
          id: "retired-cause",
          accountId: account.id,
          projectId: project.id,
          system: "git",
          scopeKey: "repo:github:github.com:7",
          workKind: "git_fetch:RefreshWorktree",
          credentialKey: "pat:retired-token",
          blockedAt: start,
          firstFailedAt: start,
          failureCount: 1,
        })
        .returning();
      if (!cause) throw new Error("missing cause");
      await fixture.db.insert(externalFailureBlockedWork).values({
        causeId: cause.id,
        workKind: "manager_refreshes",
        workId: "retired-demand",
        projectId: project.id,
        blockedAt: start,
        unblockPendingAt: mode === "sweep" ? start : null,
        unblockEpisode: mode === "sweep" ? 0 : null,
      });
      if (mode === "retry") {
        await clearExternalFailureCauses(
          fixture.db,
          { accountId: account.id, causeId: cause.id },
          "retry",
        );
      } else {
        const sweep = createExternalFailureUnblockSweepJob(fixture.db);
        const [claimed] = await sweep.claim(fixture.db, { limit: 1 });
        if (!claimed) throw new Error("missing pending refresh link");
        await sweep.run(claimed);
        // A duplicate claimed snapshot must not create or revive anything.
        await sweep.run(claimed);
      }
      expect(await fixture.db.select().from(externalFailureBlockedWork)).toEqual([]);
      expect((await fixture.db.select().from(externalFailureCauses))[0]).toMatchObject({
        blockedAt: null,
        firstFailedAt: null,
        failureCount: 0,
      });
      expect((await fixture.db.select().from(externalFailureCauses))[0]?.resetAt).toBeInstanceOf(
        Date,
      );
      expect(hooks.unblock).not.toHaveBeenCalled();
      const sweep = createExternalFailureUnblockSweepJob(fixture.db);
      expect(await sweep.claim(fixture.db, { limit: 1 })).toEqual([]);
    },
  );
  it("shares owner hooks across module instances", async () => {
    const first = await import("@/server/external-failure/registry");
    const registration = first.EXTERNAL_WORK_KINDS.storage_delete;
    if (!registration) throw new Error("missing work kind");
    const saved = { ...registration };
    const unblock = vi.fn(() => Promise.resolve());
    first.registerExternalWorkKind("storage_delete", { ...saved, unblock });
    vi.resetModules();
    const second = await import("@/server/external-failure/registry");
    expect(second.EXTERNAL_WORK_KINDS).toBe(first.EXTERNAL_WORK_KINDS);
    expect(second.externalWorkRegistration("storage_delete:DeleteObject")).toHaveProperty(
      "unblock",
      unblock,
    );
    second.registerExternalWorkKind("storage_delete", saved);
  });
  it("installs every audit kind's owner hooks through the real scheduler entry point", async () => {
    const registry = await import("@/server/external-failure/registry");
    const saved = Object.fromEntries(
      Object.entries(registry.EXTERNAL_WORK_KINDS).map(([kind, registration]) => [
        kind,
        { ...registration },
      ]),
    );
    const stubKey = Symbol.for("unc.external-failure.unimplemented");
    const stub = (globalThis as { [stubKey]?: () => Promise<never> })[stubKey];
    if (!stub) throw new Error("missing registry stub");
    for (const kind of Object.keys(saved))
      registerExternalWorkKind(kind, {
        settleOutstanding: stub,
        unblock: stub,
        lockUnblockOwners: stub,
      });
    vi.resetModules();
    let dispose: (() => void) | undefined;
    try {
      const { registerSchedulerDueWorkJobs } = await import("@/server/scheduler/due-work-jobs");
      dispose = registerSchedulerDueWorkJobs(fixture.db);
      for (const kind of Object.keys(registry.EXTERNAL_WORK_KINDS)) {
        for (const hook of ["settleOutstanding", "unblock", "lockUnblockOwners"] as const)
          expect(registry.hasExternalWorkHook(kind, hook), `${kind}.${hook}`).toBe(true);
      }
      expect(externalWorkRegistryComplete()).toBe(true);
      // Preparation and once-only review own no durable rows, including caller effects.
      for (const kind of ["forge_repository_id_repair", "forge_review_request"])
        expect(
          await registry.externalWorkRegistration(kind).lockUnblockOwners(fixture.db, [
            {
              causeId: "not-owned",
              workKind: "task_effects",
              workId: "caller-effect",
              taskId: null,
              projectId: null,
              blockedAt: start,
              unblockPendingAt: null,
              unblockEpisode: null,
            },
          ]),
        ).toEqual({ locked: [], skipped: [] });
    } finally {
      dispose?.();
      for (const [kind, registration] of Object.entries(saved))
        registerExternalWorkKind(kind, registration);
    }
  });
});
async function persistedCauseId(admission: ExternalAdmission): Promise<string> {
  return must(
    (
      await fixture.db
        .select()
        .from(externalFailureCauses)
        .where(eq(externalFailureCauses.scopeKey, admission.key.scopeKey))
    )[0],
    "persisted cause",
  ).id;
}
async function record(
  report: Parameters<typeof import("@/server/external-failure").recordExternalFailure>[1],
  now: Date,
) {
  const { recordExternalFailure } = await import("@/server/external-failure");
  return recordExternalFailure(fixture.db, report, { now });
}

describe("healthy external admission statement budget", () => {
  let counter: ReturnType<typeof createSqlStatementCounter>;
  let restore: () => void;
  beforeEach(() => {
    counter = createSqlStatementCounter();
    restore = instrumentPgliteStatements(fixture.pglite, counter);
  });
  afterEach(() => {
    restore();
  });
  async function scopedKey(): Promise<ExternalCauseKey> {
    const account = await seedAccount(fixture.db, { slug: "healthy-budget" });
    return {
      accountId: account.id,
      system: "email",
      scopeKey: "email:smtp",
      credentialKey: "smtp:budget",
      workKind: "email_delivery:sendMail",
    };
  }
  const healthyCounts = {
    statements: 1,
    reads: 1,
    writes: 0,
    locks: 0,
    transactions: 0,
    commits: 0,
    rollbacks: 0,
    savepoints: 0,
    releases: 0,
  };

  it.each([undefined, start])(
    "admits an absent account cause in one read (clock %s)",
    async (now) => {
      const scoped = await scopedKey();
      const tag = { key: JSON.stringify(scoped), lease: "lease:1/credential:1" };
      counter.reset();
      const admission = await counter.run(tag, () =>
        externalCauseGate(fixture.db, scoped, { now }),
      );
      expect(counter.counts(tag)).toEqual(healthyCounts);
      expect(admission).toMatchObject({
        causeId: null,
        credentialEpoch: 0,
        episode: 0,
        failureRevision: 0,
        observedFailure: false,
        firstFailedAt: null,
        blocked: false,
        blockedAt: null,
        resetAt: null,
        pendingUnblock: false,
      });
      expect(admission.now).toBeInstanceOf(Date);
      if (now) expect(admission.now).toEqual(now);
      expect(await fixture.db.select().from(externalFailureCauses)).toEqual([]);
      expect(await fixture.db.select().from(externalFailureCredentialEpochs)).toEqual([]);
    },
  );

  it("reads a reset healthy tombstone without changing its episode or failure revision", async () => {
    const scoped = await scopedKey();
    const first = await externalCauseGate(fixture.db, scoped, { now: start });
    await record(externalFailureReport(first, failure), start);
    const observed = await externalCauseGate(fixture.db, scoped, { now: start });
    expect(await clearExternalFailureCause(fixture.db, observed, start)).toEqual({
      outcome: "cleared",
    });
    const saved = must((await fixture.db.select().from(externalFailureCauses))[0], "reset cause");
    counter.reset();
    const admission = await externalCauseGate(fixture.db, scoped, {
      now: start,
      firstFailedAt: start,
    });
    expect(counter.counts()).toEqual(healthyCounts);
    expect(admission).toMatchObject({
      causeId: saved.id,
      episode: saved.episode,
      failureRevision: saved.failureRevision,
      observedFailure: false,
      firstFailedAt: null,
      blockedAt: null,
      resetAt: saved.resetAt,
    });
    expect((await fixture.db.select().from(externalFailureCauses))[0]).toEqual(saved);
  });

  it("projects the complete key and metadata into the single observation", async () => {
    const scoped = await scopedKey();
    counter.reset();
    const admission = await externalCauseGate(
      fixture.db,
      {
        sql: sql`
      SELECT ${scoped.accountId}::text AS account_id, ${scoped.system}::text AS system,
        ${scoped.scopeKey}::text AS scope_key, ${scoped.workKind}::text AS work_kind,
        ${scoped.credentialKey}::text AS credential_key, 7 AS generation
    `,
      },
      { expectedGeneration: [{ actual: sql`external_key.generation`, expected: 7 }] },
    );
    expect(counter.counts()).toEqual(healthyCounts);
    expect(admission.key).toEqual(scoped);
  });

  it.each(["owner", "credential"] as const)(
    "rejects a mismatched %s projection without writes or I/O",
    async (reason) => {
      const scoped = await scopedKey();
      const run = vi.fn(() => Promise.resolve("sent"));
      counter.reset();
      await expect(
        withExternalAttempt({
          db: fixture.db,
          key: scoped,
          run,
          ...(reason === "owner"
            ? { ownerPredicate: sql<boolean>`false` }
            : { expectedGeneration: [{ actual: sql`1`, expected: 2 }] }),
        }),
      ).rejects.toMatchObject({ name: "ExternalAdmissionSupersededError", reason });
      expect(counter.counts()).toEqual(healthyCounts);
      expect(run).not.toHaveBeenCalled();
      expect(await fixture.db.select().from(externalFailureCauses)).toEqual([]);
    },
  );

  it("healthy success performs no SQL and does not claim freshness after a later failure", async () => {
    const scoped = await scopedKey();
    const admission = await externalCauseGate(fixture.db, scoped);
    await record(externalFailureReport(admission, failure), start);
    counter.reset();
    expect(await clearExternalFailureCause(fixture.db, admission)).toEqual({
      outcome: "healthy_noop",
    });
    expect(counter.counts().statements).toBe(0);
    expect((await fixture.db.select().from(externalFailureCauses))[0]).toMatchObject({
      failureCount: 1,
    });
  });

  it("an observed failure clear is stale after a newer equal-clock failure", async () => {
    const scoped = await scopedKey();
    const initial = await externalCauseGate(fixture.db, scoped, { now: start });
    await record(externalFailureReport(initial, failure), start);
    const observed = await externalCauseGate(fixture.db, scoped, { now: start });
    await record(externalFailureReport(observed, failure), start);
    expect(await clearExternalFailureCause(fixture.db, observed, start)).toEqual({
      outcome: "stale",
    });
    expect((await fixture.db.select().from(externalFailureCauses))[0]).toMatchObject({
      firstFailedAt: start,
      failureCount: 2,
      failureRevision: 2,
    });
  });

  it("coalesces concurrent and repeated same-attempt acquisitions; isolates fingerprints and leases", async () => {
    const scoped = await scopedKey();
    const cache = createExternalAttemptCache();
    const identity = {
      key: scoped,
      leaseToken: "lease:1",
      generation: 1,
      credentialFingerprint: "credential:1",
    };
    const load = vi.fn(() => externalCauseGate(fixture.db, scoped));
    counter.reset();
    const [left, right] = await Promise.all([
      acquireExternalAdmission(cache, identity, load),
      acquireExternalAdmission(cache, identity, load),
    ]);
    expect(left).toBe(right);
    expect(load).toHaveBeenCalledOnce();
    expect(counter.counts()).toEqual(healthyCounts);
    counter.reset();
    expect(await acquireExternalAdmission(cache, identity, load)).toBe(left);
    expect(counter.counts().statements).toBe(0);
    await acquireExternalAdmission(
      cache,
      { ...identity, credentialFingerprint: "credential:2" },
      load,
    );
    expect(counter.counts()).toEqual(healthyCounts);
    counter.reset();
    await acquireExternalAdmission(cache, { ...identity, leaseToken: "lease:2" }, load);
    expect(counter.counts()).toEqual(healthyCounts);
    invalidateExternalAttempt(cache, identity);
    counter.reset();
    expect(await acquireExternalAdmission(cache, identity, load)).not.toBe(left);
    expect(counter.counts()).toEqual(healthyCounts);
  });

  it("slow record and clear across module instances invalidate cached observations", async () => {
    const scoped = await scopedKey();
    const cache = createExternalAttemptCache();
    const identity = { key: scoped, leaseToken: "lease:1", credentialFingerprint: "credential:1" };
    const load = () => externalCauseGate(fixture.db, scoped, { now: start });
    const admitted = await acquireExternalAdmission(cache, identity, load);
    vi.resetModules();
    const other = await import("@/server/external-failure");
    await other.recordExternalFailure(fixture.db, externalFailureReport(admitted, failure), {
      now: start,
    });
    counter.reset();
    const failed = await acquireExternalAdmission(cache, identity, load);
    expect(failed).not.toBe(admitted);
    expect(failed).toMatchObject({ observedFailure: true, firstFailedAt: start });
    expect(counter.counts().reads).toBeGreaterThan(0);
    expect(await other.clearExternalFailureCause(fixture.db, failed, start)).toEqual({
      outcome: "cleared",
    });
    counter.reset();
    const cleared = await acquireExternalAdmission(cache, identity, load);
    expect(cleared).not.toBe(failed);
    expect(cleared).toMatchObject({
      observedFailure: false,
      firstFailedAt: null,
      episode: failed.episode + 1,
    });
    expect(counter.counts()).toEqual(healthyCounts);
  });

  it("a failed acquisition does not poison the attempt cache", async () => {
    const scoped = await scopedKey();
    const cache = createExternalAttemptCache();
    const identity = { key: scoped, leaseToken: "lease:1", credentialFingerprint: "credential:1" };
    const load = vi
      .fn<() => Promise<ExternalAdmission>>()
      .mockRejectedValueOnce(new Error("observation unavailable"))
      .mockImplementation(() => externalCauseGate(fixture.db, scoped));
    await expect(acquireExternalAdmission(cache, identity, load)).rejects.toThrow(
      "observation unavailable",
    );
    counter.reset();
    await acquireExternalAdmission(cache, identity, load);
    expect(load).toHaveBeenCalledTimes(2);
    expect(counter.counts()).toEqual(healthyCounts);
  });

  it("rejects inherited transaction handles before provider I/O", async () => {
    const scoped = await scopedKey();
    const run = vi.fn(() => Promise.resolve("accepted"));
    await fixture.db.transaction(async (tx) => {
      await expect(withExternalAttempt({ db: tx, key: scoped, run })).rejects.toThrow(
        "root database handle",
      );
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("settles inherited provider reads within their complete caller transaction", async () => {
    const scoped = await scopedKey();
    const run = vi.fn(() => Promise.resolve("read value"));
    await fixture.db.transaction(async (tx) => {
      expect(await withExternalReadAttempt({ db: tx, key: scoped, now: start, run })).toBe(
        "read value",
      );
      await expect(
        withExternalReadAttempt({
          db: tx,
          key: scoped,
          now: start,
          run: () => Promise.reject(failure),
        }),
      ).rejects.toBe(failure);
      expect((await tx.select().from(externalFailureCauses))[0]?.failureCount).toBe(1);
      expect(await withExternalReadAttempt({ db: tx, key: scoped, now: start, run })).toBe(
        "read value",
      );
      expect((await tx.select().from(externalFailureCauses))[0]?.failureCount).toBe(0);
    });
    expect(run).toHaveBeenCalledTimes(2);
    expect((await fixture.db.select().from(externalFailureCauses))[0]?.failureCount).toBe(0);
  });

  it("rolls inherited read settlement back with its caller", async () => {
    const scoped = await scopedKey();
    const rollback = new Error("caller rollback");
    await expect(
      fixture.db.transaction(async (tx) => {
        await expect(
          withExternalReadAttempt({
            db: tx,
            key: scoped,
            now: start,
            run: () => Promise.reject(failure),
          }),
        ).rejects.toBe(failure);
        throw rollback;
      }),
    ).rejects.toBe(rollback);
    expect(await fixture.db.select().from(externalFailureCauses)).toEqual([]);
  });

  it("withExternalAttempt uses one read and skips the owner callback on healthy success", async () => {
    const scoped = await scopedKey();
    const lockOwner = vi.fn(() => Promise.resolve());
    const run = vi.fn(() => Promise.resolve("accepted"));
    counter.reset();
    expect(
      await withExternalAttempt({ db: fixture.db, key: scoped, slow: { lockOwner }, run }),
    ).toBe("accepted");
    expect(counter.counts()).toEqual(healthyCounts);
    expect(lockOwner).not.toHaveBeenCalled();
    expect(run).toHaveBeenCalledOnce();
  });

  it("failure takes the owner lock before epoch/cause writes and persists the failure", async () => {
    const scoped = await scopedKey();
    const lockOwner = vi.fn(async (tx: Parameters<typeof externalCauseGate>[0]) => {
      await tx.execute(sql`SELECT id FROM accounts WHERE id = ${scoped.accountId} FOR UPDATE`);
    });
    counter.reset();
    await expect(
      withExternalAttempt({
        db: fixture.db,
        key: scoped,
        now: start,
        slow: { lockOwner },
        run: () => Promise.reject(failure),
      }),
    ).rejects.toBe(failure);
    expect(lockOwner).toHaveBeenCalledOnce();
    const ownerIndex = counter.queries.findIndex((query) =>
      /FROM accounts.*FOR UPDATE/i.test(query.sql),
    );
    const writeIndex = counter.queries.findIndex((query) =>
      /insert into.*external_failure/i.test(query.sql),
    );
    expect(ownerIndex).toBeGreaterThanOrEqual(0);
    expect(writeIndex).toBeGreaterThan(ownerIndex);
    expect((await fixture.db.select().from(externalFailureCauses))[0]).toMatchObject({
      failureCount: 1,
      firstFailedAt: start,
    });
  });

  it("an owner lost on the slow path cannot record a provider failure", async () => {
    const scoped = await scopedKey();
    const lost = new Error("owner lease replaced");
    await expect(
      withExternalAttempt({
        db: fixture.db,
        key: scoped,
        slow: { lockOwner: () => Promise.reject(lost) },
        run: () => Promise.reject(failure),
      }),
    ).rejects.toBe(lost);
    expect(await fixture.db.select().from(externalFailureCauses)).toEqual([]);
  });
});
