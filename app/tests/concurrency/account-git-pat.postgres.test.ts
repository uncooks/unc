import { eq } from "drizzle-orm";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { gitTokenBinding } from "@/lib/sealed-secret";
import { setTestDb } from "@/server/db/client";
import { gitPatConfigSchema, gitPatCoverageSchema } from "@/server/db/json-types";
import {
  accountIntegrationProjects,
  accountIntegrations,
  accounts,
  members,
  projectHookReconciles,
  projects,
  secrets,
  users,
} from "@/server/db/schema";
import { readEligibleAccountPats } from "@/server/git/pat-eligibility";
import {
  createGitPat,
  editGitPatRepositories,
  refreshGitPat,
  removeGitPat,
  replaceGitPat,
  setGitPatAccess,
} from "@/server/git/pat-lifecycle";
import { getAccountGitPat, previewAccountGitPatImpact } from "@/server/git/pat-projections";
import { digest, originalPatAuthority } from "@/server/git/legacy-authority";
import { offlineBackfill } from "@/server/git/offline-backfill";
import { patSecretTimestamp, verifiedPatCoverage } from "@/server/git/pat-storage";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { LocalKbsBroker } from "@/server/kbs/key-broker";
import { getEnvelopeWithIdentity, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { resetRuntimeConnectionsForTests } from "@/server/runtime/connection";
import { awaitGateBeforeSettle, makeGate } from "../helpers/db-gate";
import {
  assertSessionConnectionFree,
  createPostgresTestEnv,
  describePostgres,
  type PostgresSession,
  type PostgresTestEnv,
} from "../helpers/postgres";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { openTestSecret, sealTestSecret, seedAccount } from "../helpers/secrets";

vi.mock("@/server/runtime/commands", async (original) => {
  const actual = await original<typeof import("@/server/runtime/commands")>();
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return { ...actual, sendRuntimeCommand: checkedRuntimeCommandMock() };
});

const ORIGIN = "https://github.com";
const REPO = `${ORIGIN}/team/app`;
const OTHER_REPO = `${ORIGIN}/team/other`;
const GITLAB_ORIGIN = "https://gitlab.example";
const GITLAB_REPO = `${GITLAB_ORIGIN}/team/subgroup/app`;
const GITLAB_SIBLING = `${GITLAB_ORIGIN}/team/subgroup/other`;
const PROJECT = "pat-project";
const OTHER_PROJECT = "pat-other-project";
const TOKEN = "synthetic-pat-first";
const REPLACEMENT = "synthetic-pat-second";
const accountId = "pat-org";
const actorUserId = "pat-admin";
const conflict = { code: "CONFLICT", message: "git_pat_changed" };
const forbidden = { code: "FORBIDDEN", message: "git_pat_admin_required" };

type Denial = "write_denied" | "public_write_unverified";
type Verification =
  | { denied: Denial }
  | {
      expiresAt: string | null;
      membershipExpiresAt: string | null;
    };

describePostgres("account Git PAT authority races", () => {
  let env: PostgresTestEnv;
  let reader: PostgresSession;
  let writer: PostgresSession;
  let holder: PostgresSession;
  let nextProof:
    | { repoUrl: string; resolve(reply: Verification): Promise<Verification> }
    | undefined;
  let expiresAt: string | null;
  let membershipExpiresAt: string | null;

  function sign(value: string, origin = ORIGIN) {
    return sealTestSecret(writer.db, accountId, value, gitTokenBinding(origin));
  }

  beforeEach(async () => {
    resetRuntimeConnectionsForTests();
    env = await createPostgresTestEnv({ label: "git_pat_races", schema: { kind: "app" } });
    reader = await env.session("PAT verifier / reader");
    writer = await env.session("concurrent PAT writer");
    holder = await env.session("lock holder");
    setTestDb(writer.db);
    await seedAccount(writer.db, { id: accountId, slug: accountId });
    await writer.db.insert(users).values({
      id: actorUserId,
      email: "pat-admin@fixtures.test",
      name: "PAT administrator",
    });
    await writer.db.insert(members).values({
      id: "pat-admin-membership",
      organizationId: accountId,
      userId: actorUserId,
      role: "admin",
      createdAt: new Date(),
    });
    await writer.db
      .insert(projects)
      .values([PROJECT, OTHER_PROJECT].map((id) => ({ id, slug: id, accountId })));

    const { runtimeId } = await createTestRuntime(writer.db, { accountId });
    await connectTestRuntime(writer.db, runtimeId);
    nextProof = undefined;
    expiresAt = null;
    membershipExpiresAt = null;
    vi.mocked(sendRuntimeCommand).mockReset();
    vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
      const command = args[1];
      if (command.type !== "ProviderOp" || command.op.type !== "verifyGitPatRepository") {
        throw new Error(`Unexpected runtime command: ${command.type}`);
      }
      const ack = await acceptRuntimeCommand(...args);
      const primary = command.repoUrl === REPO || command.repoUrl === GITLAB_REPO;
      const sibling = command.repoUrl === OTHER_REPO || command.repoUrl === GITLAB_SIBLING;
      const repoId = primary ? "41" : sibling ? "42" : null;
      if (!repoId) throw new Error("No fixture for requested repository");
      if (command.op.expectedRepositoryId !== undefined)
        expect(command.op.expectedRepositoryId).toBe(repoId);
      const proof = {
        expiresAt,
        membershipExpiresAt: command.provider === "gitlab" && primary ? membershipExpiresAt : null,
      };
      const pause = nextProof?.repoUrl === command.repoUrl ? nextProof : undefined;
      if (pause) nextProof = undefined;
      const reply = pause ? await pause.resolve(proof) : proof;
      return {
        ...ack,
        result: {
          ok: true,
          value:
            "denied" in reply
              ? reply
              : {
                  gitProvider: command.provider,
                  repoId,
                  repoUrl: command.repoUrl,
                  owner: { userId: "100", login: "operator", email: null },
                  ...reply,
                },
        },
      };
    });
  }, 120_000);

  afterEach(async () => {
    nextProof = undefined;
    resetRuntimeConnectionsForTests();
    setTestDb(null);
    await env.destroy();
  });

  function slot(integrationId: string) {
    return {
      accountId,
      scope: "account" as const,
      scopeId: integrationId,
      name: SECRET_NAMES.gitPatToken,
    };
  }

  async function snapshot(id: string) {
    const [row] = await writer.db
      .select()
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, id));
    const [secret] = await writer.db.select().from(secrets).where(eq(secrets.scopeId, id));
    const grants = await writer.db
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(eq(accountIntegrationProjects.accountIntegrationId, id))
      .orderBy(accountIntegrationProjects.projectId);
    return { row, secret, grants };
  }

  async function create(gitProvider: "github" | "gitlab" = "github") {
    const github = gitProvider === "github";
    const { integrationId } = await createGitPat(writer.db, {
      accountId,
      actorUserId,
      gitProvider,
      repoUrls: github ? [REPO] : [GITLAB_REPO, GITLAB_SIBLING],
      token: await sign(TOKEN, github ? ORIGIN : GITLAB_ORIGIN),
      access: { mode: "selected_projects", projectIds: [PROJECT] },
    });
    const { row } = await snapshot(integrationId);
    if (!row) throw new Error("PAT creation did not publish an integration");
    expect(gitPatCoverageSchema.parse(row.coverage).map(({ forgeRepoId }) => forgeRepoId)).toEqual(
      github ? ["41"] : ["41", "42"],
    );
    return {
      accountId,
      actorUserId,
      integrationId,
      lifecycleRevision: row.lifecycleRevision,
      accessRevision: row.accessRevision,
    };
  }

  type Baseline = Awaited<ReturnType<typeof create>>;

  async function withPendingRefresh(
    baseline: Baseline,
    compete: (finishProof: () => void, refresh: ReturnType<typeof refreshGitPat>) => Promise<void>,
    denial?: Denial,
    repoUrl = REPO,
  ) {
    const gate = makeGate();
    nextProof = {
      repoUrl,
      async resolve(defaultReply) {
        gate.arrive();
        await gate.released;
        return denial ? { denied: denial } : defaultReply;
      },
    };
    const refresh = refreshGitPat(reader.db, baseline);
    try {
      await awaitGateBeforeSettle(gate, refresh, "PAT proof");
      const command = vi
        .mocked(sendRuntimeCommand)
        .mock.calls.findLast(
          ([, cmd]) => cmd.type === "ProviderOp" && cmd.repoUrl === repoUrl,
        )?.[1];
      expect(command).toMatchObject({
        op: { type: "verifyGitPatRepository", expectedRepositoryId: "41" },
      });
      await assertSessionConnectionFree(reader);
      await compete(gate.release, refresh);
    } finally {
      gate.release();
      await refresh.catch(() => undefined);
    }
  }

  it.each([undefined, "write_denied", "public_write_unverified"] as const)(
    "rejects a late refresh (%s) after token replacement without altering the winner",
    async (denial) => {
      const baseline = await create();
      const before = await snapshot(baseline.integrationId);
      await withPendingRefresh(
        baseline,
        async (finishProof, refresh) => {
          await replaceGitPat(writer.db, { ...baseline, token: await sign(REPLACEMENT) });
          const winner = await snapshot(baseline.integrationId);
          expect(winner.row).toMatchObject({
            lifecycleRevision: baseline.lifecycleRevision + 1,
            accessRevision: baseline.accessRevision,
            healthError: null,
          });
          expect(winner.secret?.updatedAt).not.toEqual(before.secret?.updatedAt);
          const stored = await getEnvelopeWithIdentity(writer.db, slot(baseline.integrationId));
          if (!stored) throw new Error("Replacement did not write the sealed slot");
          expect(await openTestSecret(writer.db, accountId, stored.envelope)).toBe(REPLACEMENT);
          expect(winner.grants).toEqual(before.grants);
          finishProof();
          await expect(refresh).rejects.toMatchObject(conflict);
          expect(await snapshot(baseline.integrationId)).toEqual(winner);
        },
        denial,
      );
    },
  );

  it.each(["refresh", "edit", "grants"] as const)(
    "rejects a refresh overtaken by a committed %s",
    async (winnerKind) => {
      const baseline = await create();
      const before = await snapshot(baseline.integrationId);
      await withPendingRefresh(baseline, async (finishProof, refresh) => {
        if (winnerKind === "refresh") {
          await refreshGitPat(writer.db, baseline);
        } else if (winnerKind === "edit") {
          await editGitPatRepositories(writer.db, { ...baseline, repoUrls: [REPO, OTHER_REPO] });
        } else {
          await setGitPatAccess(writer.db, {
            ...baseline,
            access: { mode: "selected_projects", projectIds: [] },
          });
        }
        const winner = await snapshot(baseline.integrationId);
        if (winnerKind === "grants") {
          expect(winner.grants).toEqual([]);
          expect(winner.row?.accessRevision).toBe(baseline.accessRevision + 1);
        } else if (winnerKind === "edit") {
          expect(winner.row?.coverage).toEqual([
            expect.objectContaining({ forgeRepoId: "41" }),
            expect.objectContaining({ forgeRepoId: "42" }),
          ]);
        } else {
          expect(gitPatConfigSchema.parse(winner.row?.config).refreshSeq).toBe(
            gitPatConfigSchema.parse(before.row?.config).refreshSeq + 1,
          );
        }
        finishProof();
        await expect(refresh).rejects.toMatchObject(conflict);
        expect(await snapshot(baseline.integrationId)).toEqual(winner);
      });
    },
  );

  it("waits behind an uncommitted admin demotion before checking final publication authority", async () => {
    const baseline = await create();
    const before = await snapshot(baseline.integrationId);
    await withPendingRefresh(baseline, async (finishProof, refresh) => {
      await holder.query("BEGIN");
      try {
        await holder.query("UPDATE members SET role = 'member' WHERE user_id = $1", [actorUserId]);
        finishProof();
        expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
        await holder.query("COMMIT");
        await expect(refresh).rejects.toMatchObject(forbidden);
        expect(await snapshot(baseline.integrationId)).toEqual(before);
      } finally {
        await holder.query("ROLLBACK");
      }
    });
  });

  it("rechecks the grant revision after waiting on its integration row", async () => {
    const baseline = await create();
    const { integrationId } = baseline;
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        await holder.query("BEGIN");
        try {
          await holder.query(
            "UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = $1",
            [integrationId],
          );
          await holder.query(
            "DELETE FROM account_integration_projects WHERE account_integration_id = $1",
            [integrationId],
          );
          finishProof();
          expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
          await holder.query("COMMIT");
          await expect(refresh).rejects.toMatchObject(conflict);
          const current = await snapshot(integrationId);
          expect(current.grants).toEqual([]);
          expect(current.row).toMatchObject({
            accessRevision: baseline.accessRevision + 1,
            lifecycleRevision: baseline.lifecycleRevision,
            healthError: null,
          });
        } finally {
          await holder.query("ROLLBACK");
        }
      },
      "write_denied",
    );
  });

  it("does not settle a definitive denial after account deletion starts", async () => {
    const baseline = await create();
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        await writer.db
          .update(accounts)
          .set({ deletionStartedAt: new Date() })
          .where(eq(accounts.id, accountId));
        const deleting = await snapshot(baseline.integrationId);
        finishProof();
        await expect(refresh).rejects.toThrow();
        expect(await snapshot(baseline.integrationId)).toEqual(deleting);
      },
      "write_denied",
    );
  });

  it.each([false, true])(
    "rejects a proof from a rotated key (slot resealed: %s)",
    async (reseal) => {
      const baseline = await create();
      const before = await snapshot(baseline.integrationId);
      await withPendingRefresh(baseline, async (finishProof, refresh) => {
        const broker = new LocalKbsBroker(writer.db);
        const key = await writer.db.transaction((tx) => broker.rotateAccountKey(tx, accountId));
        expect(key.kid).not.toBe(before.secret?.kid);
        if (reseal) {
          const { envelope } = await sign(TOKEN);
          // Model rewrap: change only the sealing key and envelope, not logical token generation.
          await writer.db
            .update(secrets)
            .set({ kid: envelope.kid, ciphertext: `${envelope.enc}.${envelope.ct}` })
            .where(eq(secrets.scopeId, baseline.integrationId));
        }
        const rotated = await snapshot(baseline.integrationId);
        expect(rotated.secret?.updatedAt).toEqual(before.secret?.updatedAt);
        expect(await verifiedPatCoverage(writer.db, accountId, baseline.integrationId)).toEqual(
          rotated.row?.coverage,
        );
        finishProof();
        await expect(refresh).rejects.toMatchObject(conflict);
        expect(await snapshot(baseline.integrationId)).toEqual(rotated);
      });
    },
  );

  async function installReadClock(now: number) {
    await writer.query("CREATE SCHEMA pat_test_clock");
    await writer.query("CREATE SEQUENCE pat_test_clock.millis");
    // Sequence state is observable even by an already-started transaction.
    await writer.query(`
      CREATE FUNCTION pat_test_clock.clock_timestamp() RETURNS timestamptz LANGUAGE SQL AS
      $$ SELECT pg_catalog.to_timestamp(last_value / 1000.0) FROM pat_test_clock.millis $$
    `);
    await writer.query(`
      CREATE FUNCTION pat_test_clock.statement_timestamp() RETURNS timestamptz LANGUAGE SQL AS
      $$ SELECT pat_test_clock.clock_timestamp() $$
    `);
    const moveClock = (ms: number) =>
      writer.query("SELECT setval('pat_test_clock.millis', $1::bigint)", [ms]);
    await moveClock(now);
    await reader.query("SET search_path TO pat_test_clock, public, pg_catalog");
    const [clock] = await reader.query<{ at: Date; statement: Date }>(
      "SELECT clock_timestamp() AS at, statement_timestamp() AS statement",
    );
    expect(clock?.at.getTime()).toBe(now);
    expect(clock?.statement.getTime()).toBe(now);
    return moveClock;
  }

  it.each(["stored", "learned"] as const)(
    "settles %s expiry against the database clock after waiting for the publication lock",
    async (source) => {
      const now = Date.now();
      const expiry = now + 60 * 60_000;
      const expiryIso = new Date(expiry).toISOString();
      const moveClock = await installReadClock(now);
      expiresAt = source === "stored" ? expiryIso : null;
      const baseline = await create();
      const before = await snapshot(baseline.integrationId);
      expect(gitPatConfigSchema.parse(before.row?.config).expiresAt).toBe(expiresAt);
      const eligibility = () =>
        readEligibleAccountPats(writer.db, {
          accountId,
          projectId: PROJECT,
          provider: "github",
          origin: ORIGIN,
          forgeRepoId: "41",
        });
      expect(await eligibility()).toEqual([
        expect.objectContaining({ integrationId: baseline.integrationId }),
      ]);
      // The refresh learns an expiry for the first time, or cannot erase one it already knows.
      expiresAt = source === "learned" ? expiryIso : null;
      await withPendingRefresh(baseline, async (finishProof, refresh) => {
        await holder.query("BEGIN");
        try {
          await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
            baseline.integrationId,
          ]);
          finishProof();
          expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
          await moveClock(expiry + 1);
          await holder.query("COMMIT");
          await expect(refresh).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "git_pat_expired",
          });
          const current = await snapshot(baseline.integrationId);
          if (source === "stored") {
            expect(current).toEqual(before);
          } else {
            expect(current.row).toMatchObject({
              config: {
                expiresAt: expiryIso,
                refreshSeq: gitPatConfigSchema.parse(before.row?.config).refreshSeq + 1,
              },
              lifecycleRevision: baseline.lifecycleRevision + 1,
              accessRevision: baseline.accessRevision,
              healthError: "git_pat_expired",
              coverage: before.row?.coverage,
            });
            expect(current.secret).toEqual(before.secret);
            expect(current.grants).toEqual(before.grants);
            expect(await eligibility()).toEqual([]);
          }
        } finally {
          await holder.query("ROLLBACK");
        }
      });
    },
  );

  function gitlabCandidates(forgeRepoId: string) {
    return readEligibleAccountPats(reader.db, {
      accountId,
      projectId: PROJECT,
      provider: "gitlab",
      origin: GITLAB_ORIGIN,
      forgeRepoId,
    });
  }

  it("refreshes migrated coverage without widening grants and fences legacy witnesses on replacement", async () => {
    const { db } = writer;
    const projectId = PROJECT;
    const repository = { repoUrl: GITLAB_REPO, gitProvider: "gitlab" as const, forgeRepoId: "41" };
    await db
      .update(projects)
      .set({ ...repository, defaultBranch: "main" })
      .where(eq(projects.id, projectId));
    await putSealedSecret(db, {
      accountId,
      scope: "project",
      scopeId: projectId,
      name: SECRET_NAMES.gitToken,
      ...(await sign(TOKEN, GITLAB_ORIGIN)),
    });
    await writer.query(
      "update secrets set updated_at='2025-01-01 01:02:03.123456Z' where scope_id=$1",
      [projectId],
    );
    await db.delete(projectHookReconciles).where(eq(projectHookReconciles.projectId, projectId));
    const [stored] = await db
      .select({ secret: secrets, stamp: patSecretTimestamp() })
      .from(secrets)
      .where(eq(secrets.scopeId, projectId));
    if (!stored) throw new Error("Missing legacy PAT");
    const { id, kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4 } = stored.secret;
    const verifiedAt = new Date().toISOString();
    const pat = {
      slot: "project/git_token",
      secretId: id,
      updatedAt: stored.stamp,
      sealedDigest: digest([kid, bindPurpose, bindTarget, bindLabel, ciphertext, last4]),
      owner: { login: "operator", email: null },
      expiresAt: null,
      membershipExpiresAt: new Date(Date.now() + 86400000).toISOString(),
      tokenRepository: true,
      tokenWrite: true,
      principalPush: true,
    };
    const current = { ...repository, origin: GITLAB_ORIGIN, verifiedAt, webhookId: null, pat };
    const manifest = {
      snapshotId: "backup",
      snapshotAt: verifiedAt,
      projects: [
        { accountId, projectId, current, code: [] },
        { accountId, projectId: OTHER_PROJECT, current: null, code: [] },
      ],
    };
    const { baseline } = await offlineBackfill(db, manifest, { mode: "preflight" });
    await offlineBackfill(db, manifest, { mode: "apply", baseline, cutoverReady: true });
    const witness = {
      accountId,
      projectId,
      provider: repository.gitProvider,
      repoUrl: repository.repoUrl,
      forgeRepoId: repository.forgeRepoId,
      secretId: id,
      secretUpdatedAt: new Date(stored.stamp).toISOString(),
    };
    const original = await originalPatAuthority(db, witness);
    if (!original) throw new Error("Missing migrated PAT");
    const { integrationId } = original;
    const admin = {
      accountId,
      actorUserId,
      integrationId,
      lifecycleRevision: 0,
      accessRevision: 0,
    };
    await refreshGitPat(db, admin);
    expect(await originalPatAuthority(db, witness)).toEqual(original);
    expect(await gitlabCandidates("41")).toMatchObject([
      { secretUpdatedAt: stored.stamp, expiresAt: null },
    ]);
    await replaceGitPat(db, {
      ...admin,
      lifecycleRevision: 1,
      token: await sign(REPLACEMENT, GITLAB_ORIGIN),
    });
    expect(await originalPatAuthority(db, witness)).toBeNull();
    expect(await gitlabCandidates("41")).toHaveLength(1);
    expect((await snapshot(integrationId)).grants).toEqual([{ projectId }]);
  });

  it("settles a newly learned GitLab membership deadline without dropping live sibling coverage", async () => {
    const now = Date.now();
    const expiry = now + 60 * 60_000;
    const deadline = new Date(expiry).toISOString();
    const moveClock = await installReadClock(now);
    const tokenExpiry = new Date(expiry + 60 * 60_000).toISOString();
    expiresAt = tokenExpiry;
    const baseline = await create("gitlab");
    const before = await snapshot(baseline.integrationId);
    expect(await gitlabCandidates("41")).toEqual([
      expect.objectContaining({ integrationId: baseline.integrationId, expiresAt: tokenExpiry }),
    ]);

    membershipExpiresAt = deadline;
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        await holder.query("BEGIN");
        try {
          await holder.query("SELECT id FROM account_integrations WHERE id = $1 FOR UPDATE", [
            baseline.integrationId,
          ]);
          finishProof();
          expect(await env.waitUntilBlocked(reader, { operation: refresh })).toContain(holder.pid);
          await moveClock(expiry);
          await holder.query("COMMIT");
          await expect(refresh).rejects.toMatchObject({
            code: "PRECONDITION_FAILED",
            message: "git_pat_membership_expired",
          });
          const current = await snapshot(baseline.integrationId);
          expect(current.row).toMatchObject({
            config: {
              expiresAt: tokenExpiry,
              refreshSeq: gitPatConfigSchema.parse(before.row?.config).refreshSeq + 1,
            },
            lifecycleRevision: baseline.lifecycleRevision + 1,
            accessRevision: baseline.accessRevision,
            healthError: null,
            healthCheckedAt: before.row?.healthCheckedAt,
          });
          expect(current.row?.coverage).toEqual(
            gitPatCoverageSchema
              .parse(before.row?.coverage)
              .map((entry) =>
                entry.forgeRepoId === "41" ? { ...entry, membershipExpiresAt: deadline } : entry,
              ),
          );
          expect(current.secret).toEqual(before.secret);
          expect(current.grants).toEqual(before.grants);
          expect(await gitlabCandidates("41")).toEqual([]);
          expect(await gitlabCandidates("42")).toEqual([
            expect.objectContaining({
              integrationId: baseline.integrationId,
              expiresAt: tokenExpiry,
            }),
          ]);
        } finally {
          await holder.query("ROLLBACK");
        }
      },
      undefined,
      GITLAB_REPO,
    );
  });

  it("cannot use stale GitLab renewal evidence to reinstate expired membership coverage", async () => {
    const now = Date.now();
    const expiry = now + 60 * 60_000;
    const deadline = new Date(expiry).toISOString();
    const tokenExpiry = new Date(expiry + 60 * 60_000).toISOString();
    const moveClock = await installReadClock(now);
    expiresAt = tokenExpiry;
    const baseline = await create("gitlab");
    // The parked response attests no deadline; a fresher refresh learns a deadline.
    await withPendingRefresh(
      baseline,
      async (finishProof, refresh) => {
        membershipExpiresAt = deadline;
        await refreshGitPat(writer.db, baseline);
        const winner = await snapshot(baseline.integrationId);
        expect(winner.row?.coverage).toEqual([
          expect.objectContaining({ forgeRepoId: "41", membershipExpiresAt: deadline }),
          expect.objectContaining({ forgeRepoId: "42", membershipExpiresAt: null }),
        ]);
        expect(await gitlabCandidates("41")).toEqual([
          expect.objectContaining({ integrationId: baseline.integrationId, expiresAt: deadline }),
        ]);
        await moveClock(expiry);
        expect(await gitlabCandidates("41")).toEqual([]);
        finishProof();
        await expect(refresh).rejects.toMatchObject(conflict);
        expect(await snapshot(baseline.integrationId)).toEqual(winner);
        expect(await gitlabCandidates("41")).toEqual([]);
        expect(await gitlabCandidates("42")).toEqual([
          expect.objectContaining({
            integrationId: baseline.integrationId,
            expiresAt: tokenExpiry,
          }),
        ]);
      },
      undefined,
      GITLAB_REPO,
    );
  });

  it("does not resurrect a removed integration, slot or grant after a late success", async () => {
    const baseline = await create();
    await withPendingRefresh(baseline, async (finishProof, refresh) => {
      await removeGitPat(writer.db, baseline);
      const removed = { row: undefined, secret: undefined, grants: [] };
      expect(await snapshot(baseline.integrationId)).toEqual(removed);
      finishProof();
      await expect(refresh).rejects.toThrow();
      expect(await snapshot(baseline.integrationId)).toEqual(removed);
    });
  });

  async function attach(projectId: string) {
    return writer.db.transaction((tx) =>
      insertProjectRemote(tx, {
        accountId,
        projectId,
        gitProvider: "github",
        origin: ORIGIN,
        repoUrl: REPO,
        forgeRepoId: "41",
        defaultBranch: "main",
        state: "attached",
      }),
    );
  }

  async function raceSnapshotRead<T>(
    read: () => Promise<T>,
    commitWhileReadIsBlocked: () => Promise<void>,
  ) {
    await holder.query("BEGIN");
    let operation: Promise<T> | undefined;
    try {
      // The projection reads account/actor first, then hits this relation.
      // Delay that second statement with a real relation lock; the same backend
      // can change integration data before allowing the reader to proceed.
      await holder.query("LOCK TABLE account_integrations IN ACCESS EXCLUSIVE MODE");
      operation = read();
      expect(await env.waitUntilBlocked(reader, { operation })).toContain(holder.pid);
      await commitWhileReadIsBlocked();
      await holder.query("COMMIT");
      return await operation;
    } finally {
      await holder.query("ROLLBACK");
      await operation?.catch(() => undefined);
    }
  }

  it("returns old grants and old revisions together and refuses a stale save", async () => {
    const baseline = await create();
    const { integrationId } = baseline;
    await attach(PROJECT);
    const detail = await raceSnapshotRead(
      () => getAccountGitPat(reader.db, { accountId, actorUserId, integrationId }),
      async () => {
        await holder.query(
          "DELETE FROM account_integration_projects WHERE account_integration_id = $1",
          [integrationId],
        );
        await holder.query(
          "UPDATE account_integrations SET access_revision = access_revision + 1 WHERE id = $1",
          [integrationId],
        );
      },
    );
    expect(detail).toMatchObject({
      accessMode: "selected_projects",
      grantedProjectIds: [PROJECT],
      lifecycleRevision: baseline.lifecycleRevision,
      accessRevision: baseline.accessRevision,
      impact: [expect.objectContaining({ projectId: PROJECT })],
    });
    await expect(
      setGitPatAccess(reader.db, {
        accountId,
        actorUserId,
        integrationId,
        lifecycleRevision: detail.lifecycleRevision,
        accessRevision: detail.accessRevision,
        access: { mode: "selected_projects", projectIds: detail.grantedProjectIds },
      }),
    ).rejects.toMatchObject(conflict);
    expect(
      await getAccountGitPat(reader.db, { accountId, actorUserId, integrationId }),
    ).toMatchObject({
      grantedProjectIds: [],
      impact: [],
      accessRevision: baseline.accessRevision + 1,
    });
  });

  it.each(["detail", "impact"] as const)(
    "does not expose new private %s to a demoted admin using an older snapshot",
    async (projection) => {
      const { integrationId } = await create();
      await attach(PROJECT);
      await attach(OTHER_PROJECT);
      const input = { accountId, actorUserId, integrationId };
      const read =
        projection === "detail"
          ? async () => (await getAccountGitPat(reader.db, input)).impact
          : async () => (await previewAccountGitPatImpact(reader.db, input)).current;
      const impact = await raceSnapshotRead(read, async () => {
        await holder.query("UPDATE members SET role = 'member' WHERE user_id = $1", [actorUserId]);
        await holder.query(
          "UPDATE account_integrations SET access_mode = 'all_projects', access_revision = access_revision + 1 WHERE id = $1",
          [integrationId],
        );
        await holder.query(
          "DELETE FROM account_integration_projects WHERE account_integration_id = $1",
          [integrationId],
        );
      });
      expect(impact.map((row) => row.projectId)).toEqual([PROJECT]);
      await expect(read()).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );
});
