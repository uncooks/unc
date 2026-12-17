import {
  grantedRepositoryProjects,
  publishRepositoryGrantLoss,
} from "@/server/git/repository-grant-loss";
import type { ObserverHooks } from "./observer-scan";
import type { HeldPath } from "./pat-verification";
import { digest } from "./legacy-authority";
import type { SetupActor } from "./setup-actor";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import { sealedEnvelopeSchema, type SealedSecretInput } from "@/lib/sealed-secret";
import {
  AccountDeletionStartedError,
  lockAccountNotDeleting,
  readAccountDeletionAuthority,
} from "@/server/db/account-deletion-authority";
import type { AppDb } from "@/server/db/client";
import { gitPatConfigSchema, gitPatCoverageSchema } from "@/server/db/json-types";
import {
  accountIntegrationProjects as grants,
  accountIntegrations as integrations,
  accountKeys,
  members,
  projects,
  secrets,
  type GitProvider,
} from "@/server/db/schema";
import { emitIntegrationChange } from "@/server/integrations/change-events";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import { lockAccountKeyGenerations } from "@/server/kbs/account-custody";
import { SECRET_NAMES, putSealedSecret } from "@/server/kbs/secrets-store";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { MAX_INPUT_IDS } from "@/server/trpc/input-bounds";
import { patSecretTimestamp } from "./pat-storage";
import { recordRepositoryObservationsInTransaction } from "./repository-conflict";
import {
  GIT_PAT_PROOF_TTL_MS,
  earliestPatExpiry,
  narrowPatMembershipDeadlines,
  patExpired,
  patMembershipExpired,
  patVerificationAffectsHealth,
  requirePatRepositories,
  requirePatToken,
  verifyPatRepositories,
  type PatProof,
  type PatVerificationFailure,
} from "./pat-verification";

interface PatActor {
  accountId: string;
  actorUserId: string;
}

interface NewPatInput extends PatActor {
  setupActor?: SetupActor;
  gitProvider: GitProvider;
  repoUrls: readonly string[];
  token: SealedSecretInput;
}

interface StoredPatInput extends PatActor {
  integrationId: string;
  lifecycleRevision: number;
  accessRevision: number;
}

type PatAccess =
  | { mode: "selected_projects"; projectIds: readonly string[] }
  | { mode: "all_projects" };
type PatConfig = NonNullable<ReturnType<typeof gitPatConfigSchema.safeParse>["data"]>;
type ActorMembership = Awaited<ReturnType<typeof readPatAdmin>>;

const witnessMarker: unique symbol = Symbol("verified account Git PAT");
interface VerifiedPatWitness {
  readonly [witnessMarker]: true;
}

interface NewPatAuthority {
  actor: PatActor;
  membership: ActorMembership;
  activeKid: string;
  start: number;
  verifiedAt: Date;
}
interface PreparedPat extends NewPatAuthority {
  proof: PatProof;
  token: SealedSecretInput;
  id: string;
}

/** Never expose the sealed token or the publication authority on the proof handle. */
const preparedPats = new WeakMap<VerifiedPatWitness, PreparedPat>();

/** Only the exact singleton coverage may back an onboarding attachment. */
export function onboardingRepository(
  witness: VerifiedPatWitness,
  expected: {
    repoUrl: string;
    repoUrlKey: string;
    gitProvider: GitProvider;
    origin: string;
    forgeRepoId: string;
  },
) {
  const proof = preparedPats.get(witness)?.proof;
  const entry = proof?.coverage[0];
  if (
    proof?.coverage.length !== 1 ||
    !entry ||
    proof.origin !== expected.origin ||
    proof.gitProvider !== expected.gitProvider ||
    entry.repoUrl !== expected.repoUrl ||
    entry.repoUrlKey !== expected.repoUrlKey ||
    entry.forgeRepoId !== expected.forgeRepoId
  )
    throw changed();
  return {
    repoUrl: entry.repoUrl,
    gitProvider: proof.gitProvider,
    origin: proof.origin,
    forgeRepoId: entry.forgeRepoId,
  };
}

/** Sample database time after the caller locks the exact onboarding revision. */
export async function confirmOnboardingPat(tx: Tx, witness: VerifiedPatWitness) {
  const prepared = preparedPats.get(witness);
  if (!prepared) throw changed();
  await lockPreparedActor(tx, prepared, true);
  requirePublishableProof(prepared.start, prepared.proof, await wallClock(tx));
}

function changed() {
  return new TRPCError({ code: "CONFLICT", message: "git_pat_changed" });
}

function badToken() {
  return new TRPCError({ code: "BAD_REQUEST", message: "git_pat_invalid_token" });
}

function refused(reason: PatVerificationFailure | "git_pat_disabled") {
  return new TRPCError({ code: "PRECONDITION_FAILED", message: reason });
}

function invalidGrants() {
  return new TRPCError({ code: "BAD_REQUEST", message: "git_pat_invalid_grants" });
}

class StalePatObservationError extends TRPCError {
  constructor() {
    super({ code: "CONFLICT", message: "git_pat_changed" });
  }
}

function proofTimedOut(start: number) {
  return performance.now() - start >= GIT_PAT_PROOF_TTL_MS;
}

function requireFreshProof(start: number, expiresAt: string | null, now: Date) {
  if (proofTimedOut(start)) throw changed();
  if (patExpired(expiresAt, now)) throw refused("git_pat_expired");
}

function requirePublishableProof(start: number, proof: PatProof, now: Date) {
  requireFreshProof(start, proof.expiresAt, now);
  if (patMembershipExpired(proof.coverage, now)) throw refused("git_pat_membership_expired");
}

function assertObservationFresh(start: number, verifiedAt: Date) {
  return async (tx: Tx) => {
    const now = await wallClock(tx);
    if (
      now.getTime() < verifiedAt.getTime() ||
      now.getTime() - verifiedAt.getTime() >= GIT_PAT_PROOF_TTL_MS ||
      proofTimedOut(start)
    )
      throw new StalePatObservationError();
  };
}

async function wallClock(db: AppDbOrTx): Promise<Date> {
  const { rows } = await db.execute<{ at: string }>(sql`SELECT clock_timestamp()::text AS at`);
  if (!rows[0]) throw new Error("Missing database clock");
  return new Date(rows[0].at);
}

async function readPatAdmin(db: AppDbOrTx, actor: PatActor, lock = false, ownerOnly = false) {
  const query = db
    .select({ id: members.id, role: members.role })
    .from(members)
    .where(and(eq(members.organizationId, actor.accountId), eq(members.userId, actor.actorUserId)));
  const [member] = await (lock ? query.for("share") : query);
  if (!member || (member.role !== "owner" && (ownerOnly || member.role !== "admin")))
    throw new TRPCError({ code: "FORBIDDEN", message: "git_pat_admin_required" });
  return member;
}

async function assertAccountLive(db: AppDbOrTx, accountId: string) {
  const account = await readAccountDeletionAuthority(db, accountId);
  if (!account || account.deletionStartedAt) throw changed();
}

async function lockPatAccount(tx: Tx, accountId: string) {
  try {
    await lockAccountNotDeleting(tx, accountId);
  } catch (error) {
    if (
      error instanceof AccountDeletionStartedError ||
      (error instanceof Error && error.message === "Account not found")
    )
      throw changed();
    throw error;
  }
}

async function lockPatActor(
  tx: Tx,
  actor: PatActor,
  membership?: ActorMembership,
  ownerOnly = false,
) {
  await lockPatAccount(tx, actor.accountId);
  const current = await readPatAdmin(tx, actor, true, ownerOnly);
  if (membership && (current.id !== membership.id || current.role !== membership.role))
    throw changed();
}

async function readActiveKid(db: AppDbOrTx, accountId: string) {
  const [key] = await db
    .select({ id: accountKeys.id })
    .from(accountKeys)
    .where(
      and(
        eq(accountKeys.accountId, accountId),
        eq(accountKeys.status, "active"),
        isNull(accountKeys.retireRequestedAt),
      ),
    );
  return key?.id ?? null;
}

async function lockPreparedActor(tx: Tx, prepared: NewPatAuthority, ownerOnly = false) {
  await lockPatActor(tx, prepared.actor, prepared.membership, ownerOnly);
  await lockAccountKeyGenerations(tx, prepared.actor.accountId);
  if ((await readActiveKid(tx, prepared.actor.accountId)) !== prepared.activeKid) throw changed();
}

async function preparePat(db: AppDb, input: NewPatInput, admit?: () => Promise<void>) {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const actor = { accountId: input.accountId, actorUserId: input.actorUserId };
  const gitProvider = input.gitProvider;
  const { repositories, origin } = requirePatRepositories(gitProvider, input.repoUrls);
  const token = requirePatToken(input.token, origin);
  const { activeKid, membership, verifiedAt } = await db.transaction(
    async (tx) => {
      const membership = await readPatAdmin(tx, actor);
      await assertAccountLive(tx, actor.accountId);
      const activeKid = await readActiveKid(tx, actor.accountId);
      if (activeKid !== token.envelope.kid) throw badToken();
      return { activeKid, membership, verifiedAt: await wallClock(tx) };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
  await admit?.();
  const start = performance.now();
  const outcome = await verifyPatRepositories(db, {
    accountId: actor.accountId,
    gitProvider,
    origin,
    repositories,
    setupActor: input.setupActor,
    token,
    start,
    verifiedAt,
  });
  const prepared = { actor, token, activeKid, membership, start, verifiedAt };
  if (outcome.repositoryObservations.length)
    await db.transaction(async (tx) => {
      await lockPreparedActor(tx, prepared);
      await recordRepositoryObservationsInTransaction(
        tx,
        actor.accountId,
        outcome.repositoryObservations,
        assertObservationFresh(start, verifiedAt),
      );
    });
  return { ...prepared, outcome };
}

/** Root-only verification. The opaque handle is bound to the exact actor, account and envelope. */
export async function prepareVerifiedPat(
  db: AppDb,
  input: NewPatInput,
  admit?: () => Promise<void>,
): Promise<VerifiedPatWitness> {
  const { outcome, ...prepared } = await preparePat(db, input, admit);
  if ("denied" in outcome) {
    // Do not return old verification evidence to an actor who lost authority.
    await db.transaction((tx) => lockPreparedActor(tx, prepared));
    throw refused(outcome.denied);
  }
  const witness: VerifiedPatWitness = { [witnessMarker]: true };
  preparedPats.set(witness, { ...prepared, id: randomUUID(), proof: outcome.proof });
  return witness;
}

function readGrantIds(db: AppDbOrTx, accountId: string, integrationId: string) {
  return db
    .select({ id: grants.projectId })
    .from(grants)
    .where(and(eq(grants.accountId, accountId), eq(grants.accountIntegrationId, integrationId)))
    .orderBy(asc(grants.projectId))
    .then((rows) => rows.map(({ id }) => id));
}

function sameIds(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function grantIds(access: PatAccess) {
  if (access.mode === "all_projects") {
    if ("projectIds" in access) throw invalidGrants();
    return [];
  }
  const { projectIds } = access;
  if (
    projectIds.length > MAX_INPUT_IDS ||
    projectIds.some((id) => !id) ||
    new Set(projectIds).size !== projectIds.length
  )
    throw invalidGrants();
  return [...projectIds].sort();
}

async function lockGrantProjects(tx: Tx, accountId: string, ids: string[]) {
  if (!ids.length) return;
  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(
        eq(projects.accountId, accountId),
        inArray(projects.id, ids),
        isNull(projects.canvasDeletionStartedAt),
      ),
    )
    .orderBy(asc(projects.id))
    .for("share");
  if (rows.length !== ids.length) throw invalidGrants();
}

async function insertGrants(
  tx: Tx,
  accountId: string,
  integrationId: string,
  projectIds: string[],
) {
  if (projectIds.length > 0)
    await tx.insert(grants).values(
      projectIds.map((projectId) => ({
        accountId,
        accountIntegrationId: integrationId,
        projectId,
      })),
    );
}

function integrationOwner(accountId: string, integrationId: string) {
  return and(
    eq(integrations.id, integrationId),
    eq(integrations.accountId, accountId),
    eq(integrations.provider, "git_pat"),
  );
}

function slotOwner(accountId: string, integrationId: string) {
  return and(
    eq(secrets.accountId, accountId),
    eq(secrets.scope, "account"),
    eq(secrets.scopeId, integrationId),
    eq(secrets.name, SECRET_NAMES.gitPatToken),
  );
}

async function readSlot(db: AppDbOrTx, accountId: string, integrationId: string, lock = false) {
  const query = db
    .select({
      id: secrets.id,
      updatedAt: patSecretTimestamp(),
      kid: secrets.kid,
      bindPurpose: secrets.bindPurpose,
      bindTarget: secrets.bindTarget,
      bindLabel: secrets.bindLabel,
      ciphertext: secrets.ciphertext,
      last4: secrets.last4,
    })
    .from(secrets)
    .where(slotOwner(accountId, integrationId));
  const [row] = await (lock ? query.for("update") : query);
  return row ?? null;
}

async function writePatToken(
  tx: Tx,
  accountId: string,
  integrationId: string,
  token: SealedSecretInput,
) {
  await putSealedSecret(tx, {
    accountId,
    scope: "account",
    scopeId: integrationId,
    name: SECRET_NAMES.gitPatToken,
    ...token,
  });
  const slot = await readSlot(tx, accountId, integrationId);
  if (!slot) throw changed();
  return { id: slot.id, updatedAt: slot.updatedAt };
}

function newConfig(proof: PatProof): PatConfig {
  return {
    provider: proof.gitProvider,
    origin: proof.origin,
    owner: proof.owner,
    expiresAt: proof.expiresAt,
    refreshSeq: 0,
    verifiedSecret: null,
  };
}

function displayName(provider: GitProvider) {
  // Ordinary directory users need no token owner's identity.
  return provider === "github" ? "GitHub PAT" : "GitLab PAT";
}

/** DB-only publication, composable with a caller's project/remote and onboarding writes. */
export async function insertVerifiedPat(
  tx: Tx,
  witness: VerifiedPatWitness,
  input: { actorUserId: string; access?: PatAccess; requireOwner?: true },
) {
  const prepared = preparedPats.get(witness);
  if (!prepared || prepared.actor.actorUserId !== input.actorUserId) throw changed();
  const access = input.access ?? { mode: "selected_projects", projectIds: [] };
  const mode = access.mode;
  const projectIds = grantIds(access);
  const { actor, proof, token, id: integrationId } = prepared;
  await lockPreparedActor(tx, prepared, input.requireOwner);
  await lockGrantProjects(tx, actor.accountId, projectIds);
  const now = await wallClock(tx);
  requirePublishableProof(prepared.start, proof, now);
  const config = newConfig(proof);
  await tx.insert(integrations).values({
    id: integrationId,
    accountId: actor.accountId,
    provider: "git_pat",
    externalId: null,
    config,
    coverage: [],
    displayName: displayName(proof.gitProvider),
    accessMode: mode,
    createdBy: actor.actorUserId,
  });
  const verifiedSecret = await writePatToken(tx, actor.accountId, integrationId, token);
  await insertGrants(tx, actor.accountId, integrationId, projectIds);
  await tx
    .update(integrations)
    .set({
      config: { ...config, verifiedSecret },
      coverage: proof.coverage,
      healthCheckedAt: now,
      updatedAt: now,
    })
    .where(integrationOwner(actor.accountId, integrationId));
  await emitIntegrationChange(tx, {
    accountId: actor.accountId,
    integrationId,
    provider: "git_pat",
    kind: "bound",
    lifecycleRevision: 0,
    accessRevision: 0,
  });
  if (input.requireOwner) requirePublishableProof(prepared.start, proof, await wallClock(tx));
  return { integrationId };
}

export async function probeGitPat(db: AppDb, input: NewPatInput): Promise<PatProof> {
  const { outcome, ...prepared } = await preparePat(db, input);
  return db.transaction(async (tx) => {
    await lockPreparedActor(tx, prepared);
    if ("denied" in outcome) throw refused(outcome.denied);
    requirePublishableProof(prepared.start, outcome.proof, await wallClock(tx));
    return outcome.proof;
  });
}

export async function createGitPat(db: AppDb, input: NewPatInput & { access?: PatAccess }) {
  // Capture a normalized access intent before verification yields.
  const access = input.access;
  const projectIds = access ? grantIds(access) : [];
  const frozenAccess: PatAccess | undefined =
    access?.mode === "selected_projects" ? { mode: access.mode, projectIds } : access;
  const actorUserId = input.actorUserId;
  const witness = await prepareVerifiedPat(db, input);
  return db.transaction((tx) =>
    insertVerifiedPat(tx, witness, { actorUserId, access: frozenAccess }),
  );
}

async function readIntegration(
  db: AppDbOrTx,
  input: StoredPatInput,
  options: { lock?: true; witnessed?: true } = {},
) {
  const query = db
    .select()
    .from(integrations)
    .where(integrationOwner(input.accountId, input.integrationId));
  const [row] = await (options.lock ? query.for("update") : query);
  if (!row) {
    if (options.witnessed) throw changed();
    throw new TRPCError({ code: "NOT_FOUND", message: "integration_not_found" });
  }
  if (
    row.lifecycleRevision !== input.lifecycleRevision ||
    row.accessRevision !== input.accessRevision
  )
    throw changed();
  return row;
}

type Slot = Awaited<ReturnType<typeof readSlot>>;

function tokenFromSlot(slot: Slot, origin: string) {
  if (!slot) throw badToken();
  const [enc, ct, extra] = slot.ciphertext.split(".");
  const envelope = sealedEnvelopeSchema.safeParse({
    v: 2,
    kid: slot.kid,
    enc,
    ct,
    bind: { purpose: slot.bindPurpose, target: slot.bindTarget, label: slot.bindLabel },
  });
  if (!envelope.success || extra !== undefined) throw badToken();
  return requirePatToken({ envelope: envelope.data, last4: slot.last4 }, origin);
}

async function usableKid(db: AppDbOrTx, accountId: string, kid: string) {
  const [key] = await db
    .select({ status: accountKeys.status })
    .from(accountKeys)
    .where(
      and(
        eq(accountKeys.accountId, accountId),
        eq(accountKeys.id, kid),
        isNull(accountKeys.retireRequestedAt),
        inArray(accountKeys.status, ["active", "retiring"]),
      ),
    );
  return key?.status ?? null;
}

async function readStoredPat(db: AppDb, input: StoredPatInput) {
  return db.transaction(
    async (tx) => {
      const membership = await readPatAdmin(tx, input);
      await assertAccountLive(tx, input.accountId);
      const row = await readIntegration(tx, input);
      if (row.disabledAt || row.teardownPendingAt) throw refused("git_pat_disabled");
      const config = gitPatConfigSchema.safeParse(row.config);
      const coverage = gitPatCoverageSchema.safeParse(row.coverage);
      if (!config.success || !coverage.success) throw badToken();
      const slot = await readSlot(tx, input.accountId, input.integrationId);
      return {
        membership,
        row,
        config: config.data,
        coverage: coverage.data,
        slot,
        activeKid: await readActiveKid(tx, input.accountId),
        slotKeyStatus: slot ? await usableKid(tx, input.accountId, slot.kid) : null,
        projectIds: await readGrantIds(tx, input.accountId, input.integrationId),
        verifiedAt: await wallClock(tx),
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

type StoredSnapshot = Awaited<ReturnType<typeof readStoredPat>>;
type StoredChange =
  | { kind: "refresh" }
  | { kind: "edit"; repoUrls: readonly string[] }
  | { kind: "replace"; token: SealedSecretInput };

function sameSlot(a: Slot, b: Slot) {
  return (
    a?.id === b?.id &&
    a?.updatedAt === b?.updatedAt &&
    a?.kid === b?.kid &&
    a?.ciphertext === b?.ciphertext &&
    a?.bindPurpose === b?.bindPurpose &&
    a?.bindTarget === b?.bindTarget &&
    a?.bindLabel === b?.bindLabel &&
    a?.last4 === b?.last4
  );
}

async function lockStoredPat(tx: Tx, input: StoredPatInput, snapshot: StoredSnapshot) {
  await lockPatActor(tx, input, snapshot.membership);
  // putSealedSecret takes the same key → PAT owner → slot lock order.
  await lockAccountKeyGenerations(tx, input.accountId);
  const activeKid = await readActiveKid(tx, input.accountId);
  const row = await readIntegration(tx, input, { lock: true, witnessed: true });
  const slot = await readSlot(tx, input.accountId, input.integrationId, true);
  const config = gitPatConfigSchema.safeParse(row.config);
  if (
    !config.success ||
    row.disabledAt ||
    row.teardownPendingAt ||
    row.healthError !== snapshot.row.healthError ||
    row.accessMode !== snapshot.row.accessMode ||
    config.data.provider !== snapshot.config.provider ||
    config.data.origin !== snapshot.config.origin ||
    config.data.verifiedSecret?.id !== snapshot.config.verifiedSecret?.id ||
    config.data.verifiedSecret?.updatedAt !== snapshot.config.verifiedSecret?.updatedAt ||
    config.data.refreshSeq !== snapshot.config.refreshSeq ||
    config.data.expiresAt !== snapshot.config.expiresAt ||
    !isDeepStrictEqual(row.coverage, snapshot.row.coverage) ||
    activeKid !== snapshot.activeKid ||
    !sameSlot(slot, snapshot.slot) ||
    (slot ? await usableKid(tx, input.accountId, slot.kid) : null) !== snapshot.slotKeyStatus
  )
    throw changed();
  if (!sameIds(await readGrantIds(tx, input.accountId, input.integrationId), snapshot.projectIds))
    throw changed();
  await lockGrantProjects(tx, input.accountId, snapshot.projectIds);
  return { row, slot, config: config.data };
}

/** Grant and coverage changes cannot invalidate an authenticated route observation. */
async function lockStoredPatObservation(
  tx: Tx,
  input: StoredPatInput,
  snapshot: StoredSnapshot,
  submitted: boolean,
) {
  await lockPatActor(tx, input, snapshot.membership);
  await lockAccountKeyGenerations(tx, input.accountId);
  if ((await readActiveKid(tx, input.accountId)) !== snapshot.activeKid) throw changed();
  const [row] = await tx
    .select({ config: integrations.config })
    .from(integrations)
    .where(integrationOwner(input.accountId, input.integrationId))
    .for("share");
  const config = gitPatConfigSchema.safeParse(row?.config);
  if (
    !config.success ||
    config.data.provider !== snapshot.config.provider ||
    config.data.origin !== snapshot.config.origin
  )
    throw changed();
  if (submitted) return;
  const slot = await readSlot(tx, input.accountId, input.integrationId, true);
  if (!slot || !sameSlot(slot, snapshot.slot) || !(await usableKid(tx, input.accountId, slot.kid)))
    throw changed();
}

async function verifyStoredPat(
  db: AppDb,
  input: StoredPatInput,
  change: StoredChange,
  observer?: ObserverHooks,
) {
  assertRuntimeIoOutsideTransaction("ProviderOp");
  const target: StoredPatInput = { ...input };
  const snapshot = await readStoredPat(db, target);
  const { config, coverage, activeKid, slot } = snapshot;
  const { repositories, origin } = requirePatRepositories(
    config.provider,
    change.kind === "edit" ? change.repoUrls : coverage.map(({ repoUrl }) => repoUrl),
    config.origin,
  );
  let token: SealedSecretInput;
  if (change.kind === "replace") {
    token = requirePatToken(change.token, origin);
    if (token.envelope.kid !== activeKid) throw badToken();
  } else {
    if (patExpired(config.expiresAt, snapshot.verifiedAt)) throw refused("git_pat_expired");
    if (!snapshot.slotKeyStatus) throw badToken();
    token = tokenFromSlot(slot, origin);
  }
  const start = performance.now();
  const held: HeldPath[] = [];
  observer?.beginEnumeration();
  const outcome = await verifyPatRepositories(db, {
    held: observer ? held : undefined,
    accountId: target.accountId,
    token,
    repositories,
    origin,
    gitProvider: config.provider,
    retained: coverage,
    refresh: change.kind === "refresh" ? { knownTokenExpiry: config.expiresAt } : undefined,
    start,
    verifiedAt: snapshot.verifiedAt,
  });

  await observer?.observe(
    outcome.repositoryObservations,
    outcome.repositoryObservations.length === repositories.length,
  );
  if (outcome.repositoryObservations.length) {
    try {
      await db.transaction(async (tx) => {
        await lockStoredPatObservation(tx, target, snapshot, change.kind === "replace");
        await observer?.before(tx);
        await recordRepositoryObservationsInTransaction(
          tx,
          target.accountId,
          outcome.repositoryObservations,
          assertObservationFresh(start, snapshot.verifiedAt),
        );
      });
    } catch (error) {
      // Refusing a stale route write cannot suppress expiry settlement for this PAT.
      if (observer || !(error instanceof StalePatObservationError)) throw error;
    }
  }

  const paths = held.map(({ route, id, outcome }) => ({ identity: digest([route, id]), outcome }));
  const save = () =>
    db.transaction(async (tx) => {
      const current = await lockStoredPat(tx, target, snapshot);
      await observer?.before(tx);
      const now = await wallClock(tx);
      const existingExpiry = change.kind === "replace" ? null : current.config.expiresAt;
      // A previously known expiry already excludes this credential. New expiry
      // evidence must be settled, rather than rejected before it can exclude it.
      requireFreshProof(start, existingExpiry, now);
      const expiresAt = earliestPatExpiry(
        existingExpiry,
        "proof" in outcome ? outcome.proof.expiresAt : outcome.expiresAt,
      );
      const expired = patExpired(expiresAt, now);
      const observedCoverage =
        "proof" in outcome ? outcome.proof.coverage : outcome.observedCoverage;
      const expiredMembership = patMembershipExpired(observedCoverage, now);
      const owner = integrationOwner(target.accountId, target.integrationId);
      const lifecycleRevision = current.row.lifecycleRevision + 1;
      const refreshSeq = current.config.refreshSeq + (change.kind === "refresh" ? 1 : 0);
      if ("denied" in outcome || expired || expiredMembership) {
        const denied = expired
          ? "git_pat_expired"
          : "denied" in outcome &&
              (!expiredMembership || patVerificationAffectsHealth(outcome.denied))
            ? outcome.denied
            : "git_pat_membership_expired";
        if (change.kind === "refresh") {
          const sameGeneration =
            current.slot !== null &&
            current.config.verifiedSecret?.id === current.slot.id &&
            current.config.verifiedSecret.updatedAt === current.slot.updatedAt;
          const narrowed = sameGeneration
            ? narrowPatMembershipDeadlines(coverage, observedCoverage)
            : null;
          const healthLoss = patVerificationAffectsHealth(denied);
          if (healthLoss || narrowed) {
            await tx
              .update(integrations)
              .set({
                config: {
                  ...current.config,
                  refreshSeq,
                  expiresAt: expired ? expiresAt : existingExpiry,
                },
                ...(narrowed ? { coverage: narrowed } : {}),
                ...(healthLoss ? { healthCheckedAt: now, healthError: denied } : {}),
                lifecycleRevision,
                updatedAt: now,
              })
              .where(owner);
            await emitIntegrationChange(tx, {
              accountId: target.accountId,
              integrationId: target.integrationId,
              provider: "git_pat",
              kind: "sync_failed",
              lifecycleRevision,
              accessRevision: current.row.accessRevision,
            });
          }
        }
        if (observer) {
          const eligible =
            (denied === "repository_identity_mismatch" || denied === "write_denied") &&
            held.length === repositories.length &&
            held.some((r) => r.outcome !== "success");
          const deadline = held.reduce<string | null>(
            (d, r) => earliestPatExpiry(d, r.deadline),
            expiresAt,
          );
          await observer.after(tx, eligible ? "denied" : "incomplete", {
            paths,
            deadline: deadline === null ? null : Date.parse(deadline),
          });
        }
        return denied;
      }
      const verifiedSecret =
        change.kind === "replace"
          ? await writePatToken(tx, target.accountId, target.integrationId, token)
          : current.slot && { id: current.slot.id, updatedAt: current.slot.updatedAt };
      if (!verifiedSecret) throw changed();
      if (change.kind === "replace") {
        const { bumpCredentialEpoch, clearExternalFailureCauses } =
          await import("@/server/external-failure/cause");
        const credentialKey = "pat:" + verifiedSecret.id;
        await bumpCredentialEpoch(tx, target.accountId, credentialKey);
        await clearExternalFailureCauses(
          tx,
          { accountId: target.accountId, credentialKey },
          "credential_replaced",
        );
      }
      await tx
        .update(integrations)
        .set({
          config: {
            ...current.config,
            owner: outcome.proof.owner,
            expiresAt,
            verifiedSecret,
            refreshSeq,
          },
          coverage: outcome.proof.coverage,
          healthCheckedAt: now,
          healthError: null,
          lifecycleRevision,
          updatedAt: now,
        })
        .where(owner);
      await emitIntegrationChange(tx, {
        accountId: target.accountId,
        integrationId: target.integrationId,
        provider: "git_pat",
        kind: change.kind === "replace" ? "lifecycle" : "synced",
        lifecycleRevision,
        accessRevision: current.row.accessRevision,
      });
      await observer?.after(tx, held.length === repositories.length ? "complete" : "incomplete", {
        paths,
        deadline: null,
      });
      return null;
    });
  const failure =
    change.kind === "replace"
      ? await (await import("@/server/db/retry")).withDbRetry(save)
      : await save();
  if (failure && !observer) throw refused(failure);
  return { integrationId: target.integrationId };
}

export function editGitPatRepositories(
  db: AppDb,
  input: StoredPatInput & { repoUrls: readonly string[] },
) {
  return verifyStoredPat(db, input, { kind: "edit", repoUrls: [...input.repoUrls] });
}

export function refreshGitPat(db: AppDb, input: StoredPatInput, observer?: ObserverHooks) {
  return verifyStoredPat(db, input, { kind: "refresh" }, observer);
}

export function replaceGitPat(db: AppDb, input: StoredPatInput & { token: SealedSecretInput }) {
  return verifyStoredPat(db, input, { kind: "replace", token: structuredClone(input.token) });
}

export async function setGitPatAccess(db: AppDb, input: StoredPatInput & { access: PatAccess }) {
  const projectIds = grantIds(input.access);
  const mode = input.access.mode;
  const { accountId, integrationId } = input;
  const lost = await db.transaction(async (tx) => {
    await lockPatActor(tx, input);
    const row = await readIntegration(tx, input, { lock: true });
    await lockGrantProjects(tx, accountId, projectIds);
    const currentIds = await readGrantIds(tx, accountId, integrationId);
    const current = new Set(currentIds);
    if (
      mode === row.accessMode &&
      projectIds.length === current.size &&
      projectIds.every((id) => current.has(id))
    )
      return [];
    const retained = new Set(projectIds);
    const previous =
      row.accessMode === "all_projects"
        ? await grantedRepositoryProjects(tx, integrationId)
        : currentIds;
    await tx
      .delete(grants)
      .where(and(eq(grants.accountId, accountId), eq(grants.accountIntegrationId, integrationId)));
    await insertGrants(tx, accountId, integrationId, projectIds);
    await tx
      .update(integrations)
      .set({
        accessMode: mode,
        accessRevision: row.accessRevision + 1,
        updatedAt: await wallClock(tx),
      })
      .where(integrationOwner(accountId, integrationId));
    await emitIntegrationChange(tx, {
      accountId,
      integrationId,
      provider: "git_pat",
      kind: "access_changed",
      lifecycleRevision: row.lifecycleRevision,
      accessRevision: row.accessRevision + 1,
    });
    return mode === "all_projects" ? [] : previous.filter((id) => !retained.has(id));
  });
  await publishRepositoryGrantLoss(db, lost);
  return { integrationId };
}

/** Local unbind only; no provider call or usable token is required. */
export async function removeGitPat(db: AppDb, input: StoredPatInput) {
  const { accountId, integrationId } = input;
  const lost = await db.transaction(async (tx) => {
    await lockPatActor(tx, input);
    await lockAccountKeyGenerations(tx, accountId);
    const row = await readIntegration(tx, input, { lock: true });
    const projectIds = await grantedRepositoryProjects(tx, integrationId);
    await tx.delete(secrets).where(slotOwner(accountId, integrationId));
    await tx.delete(integrations).where(integrationOwner(accountId, integrationId));
    await emitIntegrationChange(tx, {
      accountId,
      integrationId,
      provider: "git_pat",
      kind: "removed",
      lifecycleRevision: row.lifecycleRevision + 1,
      accessRevision: row.accessRevision,
    });
    return projectIds;
  });
  await publishRepositoryGrantLoss(db, lost);
  return { integrationId };
}
