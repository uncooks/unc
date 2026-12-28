import { hookEndpoint } from "./legacy-authority";
import { checkHookActor } from "./remote-settings-lock";
import { randomBytes, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import type { AppDb } from "@/server/db/client";
import { withDbRetry } from "@/server/db/retry";
import {
  accounts,
  projectGitRemotes as remotes,
  projectHookCleanups as cleanups,
  projects,
  projectWebhookRegistrations as attempts,
  projectHookReconciles as demands,
} from "@/server/db/schema";
import { resolveExternalPublicOrigin } from "@/server/lib/external-origin";
import { HOOK_CALLBACK_MISMATCH } from "@/server/runtime/protocol";
import { limitLockWaits } from "@/server/runtime/authority-gate";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { Tx } from "@/server/task-state/tx";
import { CoverageChangedError } from "./coverage-changed-error";
import { GitProviderError, WebhookRegistrationChangedError } from "./errors";
import {
  currentRemoteSelection,
  lockProjectCoverage,
  lockRemoteCoverage,
  remoteConnections,
  type RemoteRef,
} from "./remote-connection";
import {
  applyRefusedActivation,
  definitiveGitlabHookDenial,
  wakeDeletion,
  legacyRegistrationGate,
  PREDISPATCH_GRACE_MS,
  unconfirmedGithubCreate,
} from "./remote-hook-cleanup";
import { RuntimeRequiredError } from "./runtime-required";
import {
  remoteHookCallbackSchema,
  remoteHookCredentialWitnessSchema,
  remoteHookRegistrationFenceSchema,
  remoteHookTargetSchema,
  type PreparedRemoteHookAdmin,
  type RemoteHookCallback,
  type RemoteHookCleanupApi,
  type RemoteHookCleanupTarget,
  type RemoteHookCredentialWitness,
  type RemoteHookDispatchApi,
  type RemoteHookRegistrationApi,
  type RemoteHookRegistrationFence,
  type RemoteHookRetryEnvelope,
  type RemoteHookSetupOutcome,
  type RemoteHookStatus,
  type RemoteHookTarget,
} from "./remote-hook-contracts";
import { hookMutationUnsent, isHookContention } from "./remote-hook-failure";
import { retainPatHook } from "./remote-hook-jobs";
import {
  UPGRADE_RETRY_MS,
  WEBHOOK_EVENTS_VERSION,
  classifyWebhookSetupFailure,
} from "./hook-policy";

type Remote = typeof remotes.$inferSelect;
type Attempt = typeof attempts.$inferSelect;
type Cleanup = typeof cleanups.$inferSelect;
type Settings = RemoteHookRegistrationFence["settings"];
type Restore = RemoteHookRegistrationFence["restore"];
const hookSetupRetry = { extraRetryableCodes: new Set(["55P03"]) };

export class RemoteHookRegistrationPendingError extends Error {
  constructor(readonly notBefore: Date | null) {
    super("Webhook registration or cleanup is still in progress");
    this.name = "RemoteHookRegistrationPendingError";
  }
}

export interface RemoteHookRegistration extends RemoteHookRegistrationApi {
  status(
    db: AppDbOrTx,
    ref: RemoteRef,
  ): Promise<
    RemoteHookStatus & {
      replacementPending: boolean;
      setupFailure: Remote["webhookSetupFailure"];
    }
  >;
  register(
    db: AppDb,
    ref: RemoteRef,
    restore?: Restore,
    settings?: Settings,
  ): Promise<RemoteHookSetupOutcome>;
  upgrade(db: AppDb, input: RemoteHookRetryEnvelope): Promise<void>;
}

function owner(ref: RemoteRef) {
  return and(
    eq(remotes.id, ref.remoteId),
    eq(remotes.projectId, ref.projectId),
    eq(remotes.accountId, ref.accountId),
  );
}

function target(row: Remote): RemoteHookTarget {
  return remoteHookTargetSchema.parse({
    accountId: row.accountId,
    projectId: row.projectId,
    remoteId: row.id,
    provider: row.gitProvider,
    ...hookEndpoint(row),
    forgeRepoId: row.forgeRepoId,
  });
}

function sameTarget(row: Remote, snapshot: RemoteHookTarget) {
  return (
    row.id === snapshot.remoteId &&
    row.projectId === snapshot.projectId &&
    row.accountId === snapshot.accountId &&
    row.gitProvider === snapshot.provider &&
    row.origin === snapshot.origin &&
    hookEndpoint(row).repoUrl === snapshot.repoUrl &&
    row.forgeRepoId === snapshot.forgeRepoId
  );
}

function path(ref: RemoteRef, route: RemoteHookCallback["route"]) {
  const project = encodeURIComponent(ref.projectId);
  return `/api/webhooks/${project}${route === "remote" ? `/${encodeURIComponent(ref.remoteId)}` : ""}`;
}

function callback(ref: RemoteRef, url: string): RemoteHookCallback {
  const parsed = new URL(url);
  const route = parsed.pathname === path(ref, "remote") ? "remote" : "legacy";
  if (
    parsed.pathname !== path(ref, route) ||
    parsed.search ||
    parsed.hash ||
    parsed.username ||
    parsed.password
  )
    throw new WebhookRegistrationChangedError();
  return remoteHookCallbackSchema.parse({ route, url });
}

function aad(id: string) {
  return { table: "project_git_remotes", column: "webhook_secret_ciphertext", rowId: id };
}

function pending(until: Date | null = null) {
  return new RemoteHookRegistrationPendingError(until);
}

async function databaseTime(db: AppDbOrTx) {
  const { rows } = await db.execute<{ at: string }>(
    sql`select to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at`,
  );
  if (!rows[0]) throw new Error("Missing database clock");
  return rows[0].at;
}

async function readRemote(db: AppDbOrTx, ref: RemoteRef) {
  const [row] = await db
    .select({ remote: remotes })
    .from(remotes)
    .innerJoin(
      projects,
      and(eq(projects.id, remotes.projectId), eq(projects.accountId, remotes.accountId)),
    )
    .innerJoin(accounts, eq(accounts.id, remotes.accountId))
    .where(
      and(owner(ref), isNull(projects.canvasDeletionStartedAt), isNull(accounts.deletionStartedAt)),
    );
  return row?.remote ?? null;
}

/**
 * All writers lock account, project, remote, then demand/attempt/cleanup. Only a dispatch
 * settlement that touches nothing but its attempt takes that row alone, and then no parent.
 * Background registration and an events upgrade share the project with starts and deliveries.
 * Every writer of hook state excludes the others on the remote.
 */
async function lockRemote(
  tx: Tx,
  ref: RemoteRef,
  options: { allowDeleting?: true; shared?: true | "skip_busy" } = {},
) {
  const [project] = await tx
    .select({ deletion: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(and(eq(projects.id, ref.projectId), eq(projects.accountId, ref.accountId)))
    .for(options.shared ? "share" : "no key update");
  if (!project || (!options.allowDeleting && project.deletion)) return null;
  const [row] = await tx
    .select()
    .from(remotes)
    .where(owner(ref))
    .for(
      options.shared ? "no key update" : "update",
      options.shared === "skip_busy" ? { skipLocked: true } : undefined,
    );
  return row ?? null;
}

async function holdsRestore(tx: Tx, row: Remote, restore: Restore) {
  if (!restore) {
    // An interactive registration can restore the installed hook by exact marker CAS.
    return true;
  }
  if (row.webhookCutoverIntegrationId !== restore.marker) return false;
  const [demand] = await tx
    .select({ remoteId: demands.remoteId })
    .from(demands)
    .where(
      and(
        eq(demands.remoteId, row.id),
        eq(demands.projectId, row.projectId),
        eq(demands.claimToken, restore.claimToken),
        eq(demands.demandGeneration, restore.demandGeneration),
        sql`${demands.claimUntil} > clock_timestamp()`,
      ),
    )
    .for("update");
  return !!demand;
}

async function assertRestore(tx: Tx, row: Remote, restore: Restore) {
  if (!(await holdsRestore(tx, row, restore))) throw new WebhookRegistrationChangedError();
}

async function appDelivery(db: AppDbOrTx, ref: RemoteRef) {
  const [connection] = await remoteConnections(db, [ref]);
  return connection?.kind === "github_app";
}

function sameRegistrar(row: Remote, witness: RemoteHookCredentialWitness) {
  return (
    row.webhookRegistrarKind === witness.kind && row.webhookIntegrationId === witness.integrationId
  );
}

const storedWitnessSchema = remoteHookCredentialWitnessSchema.extend({
  restore: remoteHookRegistrationFenceSchema.shape.restore,
});

function witnessOf(row: Attempt) {
  const { restore, ...credentialWitness } = storedWitnessSchema.parse(row.credentialWitness);
  return { credentialWitness, restore };
}

function installedTarget(row: Remote): RemoteHookCleanupTarget {
  if (!row.webhookId || !row.webhookCallbackUrl || !row.webhookInstalledGeneration)
    throw new WebhookRegistrationChangedError();
  const credentialWitness = remoteHookCredentialWitnessSchema.parse(row.webhookCredentialWitness);
  if (!sameRegistrar(row, credentialWitness)) throw new WebhookRegistrationChangedError();
  return {
    target: target(row),
    callback: callback(target(row), row.webhookCallbackUrl),
    credentialWitness,
    installedGeneration: row.webhookInstalledGeneration,
    hookId: row.webhookId,
  };
}

function mutateFence(row: Remote, journal: Attempt, restore: Restore): RemoteHookRegistrationFence {
  if (!journal.callbackUrl) throw new WebhookRegistrationChangedError();
  const ref = target(row);
  return {
    kind: "registration",
    target: ref,
    callback: callback(ref, journal.callbackUrl),
    attemptId: journal.id,
    expectedHookId: journal.expectedWebhookId,
    expectedInstalledGeneration: journal.expectedInstalledGeneration,
    ...(journal.purpose === "update" ? { expectedEventsVersion: row.webhookEventsVersion } : {}),
    credentialWitness: witnessOf(journal).credentialWitness,
    ...(restore ? { restore } : {}),
  };
}

const remoteAttempt = (ref: RemoteRef, id: string) =>
  and(
    eq(attempts.id, id),
    eq(attempts.remoteId, ref.remoteId),
    eq(attempts.projectId, ref.projectId),
  );

async function lockAttempt(tx: Tx, ref: RemoteRef, id: string) {
  const [row] = await tx
    .select({
      attempt: attempts,
      dispatchLive: sql<boolean>`coalesce(${attempts.providerDispatchLeaseUntil} > clock_timestamp(), false)`,
    })
    .from(attempts)
    .where(remoteAttempt(ref, id))
    .for("update");
  return row;
}

async function retireAttempt(tx: Tx, ref: RemoteRef, id: string, disabledCandidate = false) {
  await tx
    .update(attempts)
    .set({
      state: "retired",
      updatedAt: sql`clock_timestamp()`,
      ...(disabledCandidate ? { failedAt: sql`clock_timestamp()` } : {}),
    })
    .where(remoteAttempt(ref, id));
}

/** The hook stayed disabled. The next owner of the attempt records what that means for the bot. */
async function keepRefusedActivation(db: AppDb, ref: RemoteRef, id: string, hookId: string) {
  await db
    .update(attempts)
    .set({ failedAt: sql`clock_timestamp()`, updatedAt: sql`clock_timestamp()` })
    .where(
      and(remoteAttempt(ref, id), eq(attempts.state, "ready"), eq(attempts.webhookId, hookId)),
    );
}

async function createAttempt(
  tx: Tx,
  row: Remote,
  prepared: PreparedRemoteHookAdmin,
  callbackUrl: string,
  restore: Restore,
  upgrade = false,
) {
  const [journal] = await tx
    .insert(attempts)
    .values({
      id: randomUUID(),
      projectId: row.projectId,
      remoteId: row.id,
      repoUrl: prepared.target.repoUrl,
      provider: row.gitProvider,
      forgeRepoId: prepared.target.forgeRepoId,
      callbackUrl,
      credentialWitness: {
        ...prepared.credentialWitness,
        ...(restore ? { restore } : {}),
      },
      purpose: upgrade ? "update" : "register",
      expectedWebhookId: row.webhookId,
      expectedInstalledGeneration: row.webhookInstalledGeneration,
      webhookId: upgrade ? row.webhookId : null,
      targetEventsVersion: upgrade ? WEBHOOK_EVENTS_VERSION : null,
      state: upgrade ? "ready" : "creating",
    })
    .returning();
  if (!journal) throw new WebhookRegistrationChangedError();
  return journal;
}

function callbackChanged(error: Error) {
  return (
    error instanceof GitProviderError &&
    error.errorClass === "invalid" &&
    error.message === HOOK_CALLBACK_MISMATCH
  );
}

function botDenied(error: Error, prepared: PreparedRemoteHookAdmin) {
  return (
    prepared.credentialWitness.kind === "gitlab_bot" &&
    error instanceof GitProviderError &&
    error.statusCode === 403 &&
    !error.mutationUnsent &&
    !rateLimited(error) &&
    !["ambiguous", "deadline", "transient"].some((kind) => kind === error.errorClass)
  );
}

function rateLimited(error: GitProviderError) {
  return (
    error.statusCode === 429 ||
    error.wireDetail?.httpStatus === 429 ||
    error.errorClass === "rate_limited" ||
    error.wireDetail?.providerClass === "rate_limited"
  );
}

function definitelyNotCreated(error: Error) {
  return (
    hookMutationUnsent(error) ||
    (error instanceof GitProviderError &&
      [401, 403, 404, 422, 429].some((status) => status === error.statusCode) &&
      !["ambiguous", "deadline", "transient"].some((kind) => kind === error.errorClass))
  );
}

function matchingInstallation(row: Remote, journal: Attempt) {
  return (
    row.webhookId === journal.expectedWebhookId &&
    row.webhookInstalledGeneration === journal.expectedInstalledGeneration
  );
}

function deniedDisabledCandidate(
  row: Remote,
  work: Cleanup,
  proof: Attempt | null,
  replacement: RemoteHookCredentialWitness,
) {
  if (
    row.gitProvider !== "gitlab" ||
    replacement.kind !== "git_pat" ||
    !proof ||
    proof.id !== work.id ||
    proof.state !== "retired" ||
    proof.purpose !== "register" ||
    !proof.failedAt ||
    proof.projectId !== row.projectId ||
    proof.remoteId !== row.id ||
    proof.provider !== row.gitProvider ||
    proof.repoUrl !== hookEndpoint(row).repoUrl ||
    proof.forgeRepoId !== row.forgeRepoId ||
    proof.webhookId !== work.hookId ||
    proof.callbackUrl !== work.callbackUrl ||
    work.projectId !== row.projectId ||
    work.provider !== row.gitProvider ||
    work.repoUrl !== hookEndpoint(row).repoUrl ||
    work.forgeRepoId !== row.forgeRepoId ||
    work.registrationId ||
    work.completedAt ||
    work.deletionRequestId ||
    work.retryLastError !== "hook_admin_denied" ||
    !matchingInstallation(row, proof)
  )
    return false;
  const saved = storedWitnessSchema.safeParse(proof.credentialWitness);
  if (!saved.success) return false;
  const bot = { ...saved.data };
  delete bot.restore;
  return (
    bot.kind === "gitlab_bot" &&
    isDeepStrictEqual(bot, work.credentialWitness) &&
    row.webhookBotDenied?.integrationId === bot.integrationId &&
    row.webhookBotDenied.lifecycleRevision === bot.lifecycleRevision
  );
}

/** A person waits for a registration from settings. Background work gives way to a busy account. */
async function lockForRegistration(tx: Tx, ref: RemoteRef, settings?: Settings) {
  if (!settings) return lockShared(tx, ref);
  await lockRemoteCoverage(tx, ref.accountId);
  return lockRemote(tx, ref);
}

async function currentPrepared(
  tx: Tx,
  prepared: PreparedRemoteHookAdmin,
  restore?: Restore,
  settings?: Settings,
) {
  const row = await lockForRegistration(tx, prepared.target, settings);
  return checkPrepared(tx, prepared, row, restore);
}

async function lockShared(tx: Tx, ref: RemoteRef, skipBusy?: "skip_busy") {
  await limitLockWaits(tx);
  await lockProjectCoverage(tx, ref.accountId, [ref.projectId]);
  return lockRemote(tx, ref, { shared: skipBusy ?? true });
}

/** Check the locked row and its current credential against what was prepared. */
async function checkPrepared(
  tx: Tx,
  prepared: PreparedRemoteHookAdmin,
  row: Remote | null,
  restore?: Restore,
) {
  if (row?.state !== "attached" || !sameTarget(row, prepared.target))
    throw new CoverageChangedError();
  const { anchor, target: ref, credentialWitness } = prepared;
  if (
    anchor.accountId !== ref.accountId ||
    anchor.projectId !== ref.projectId ||
    anchor.remoteId !== ref.remoteId ||
    anchor.provider !== ref.provider ||
    anchor.repoUrl !== ref.repoUrl ||
    anchor.forgeRepoId !== ref.forgeRepoId ||
    anchor.purpose !== "webhook_admin" ||
    anchor.kind !== (credentialWitness.kind === "git_pat" ? "pat" : "gitlab_bot") ||
    anchor.integrationId !== credentialWitness.integrationId ||
    anchor.lifecycleRevision !== credentialWitness.lifecycleRevision ||
    anchor.accessRevision !== credentialWitness.accessRevision ||
    !isDeepStrictEqual(anchor.slot, credentialWitness.slot)
  )
    throw new CoverageChangedError();
  await currentRemoteSelection(tx, anchor);
  await assertRestore(tx, row, restore);
  return row;
}

function compensationFilter(row: RemoteRef) {
  return and(
    eq(cleanups.remoteId, row.remoteId),
    eq(cleanups.remoteProjectId, row.projectId),
    eq(cleanups.accountId, row.accountId),
    isNull(cleanups.installedGeneration),
    isNull(cleanups.completedAt),
  );
}

/** The journal may transfer an unknown provider result to compensation. */
export async function registrationState(db: AppDbOrTx, ref: RemoteRef) {
  const remote = await readRemote(db, ref);
  if (remote) {
    const gate = await legacyRegistrationGate(
      { inspect: db },
      remote,
      new Date(await databaseTime(db)),
    );
    if (gate) return gate === "failed" ? "failed" : "pending";
  }
  const [attempt] = await db
    .select({
      failed: sql<boolean>`${unconfirmedGithubCreate} and
      (${attempts.state}='unknown' or coalesce(${attempts.providerDispatchLeaseUntil},${attempts.createdAt}+interval '180 seconds') <= clock_timestamp())`,
    })
    .from(attempts)
    .where(
      and(
        eq(attempts.remoteId, ref.remoteId),
        eq(attempts.projectId, ref.projectId),
        eq(attempts.purpose, "register"),
        ne(attempts.state, "retired"),
      ),
    )
    .limit(1);
  if (attempt) return attempt.failed ? "failed" : "pending";
  const [cleanup] = await db
    .select({ id: cleanups.id })
    .from(cleanups)
    .where(compensationFilter(ref))
    .limit(1);
  return cleanup ? "pending" : null;
}

interface CaptureScope {
  restore?: Restore;
  settings?: Settings;
  prepared?: PreparedRemoteHookAdmin;
}

async function captureFailure(
  db: AppDb,
  ref: RemoteRef,
  captured: Remote,
  at: string,
  error: Error | "no_public_origin" | "bot_denied",
  { restore, settings, prepared }: CaptureScope,
) {
  const code = classifyWebhookSetupFailure(error);
  if (!code) return;
  await db.transaction(async (tx) => {
    const row = prepared
      ? await currentPrepared(tx, prepared, restore, settings)
      : await (async () => {
          const locked = await lockForRegistration(tx, ref, settings);
          if (locked) await assertRestore(tx, locked, restore);
          return locked;
        })();
    if (
      !row ||
      !sameTarget(row, target(captured)) ||
      row.state !== "attached" ||
      row.webhookCutoverIntegrationId !== captured.webhookCutoverIntegrationId ||
      row.webhookId ||
      (row.webhookSetupFailure && row.webhookSetupFailure.at >= at) ||
      (await appDelivery(tx, ref))
    )
      return;
    await tx.update(remotes).set({ webhookSetupFailure: { code, at } }).where(owner(ref));
  });
}

type Admission =
  | { kind: "ready"; row: Remote; journal: Attempt }
  | { kind: "recover"; row: Remote; journal: Attempt; restore: Restore }
  | { kind: "pending"; notBefore?: Date | null }
  | { kind: "denied" }
  | { kind: "skip"; outcome: RemoteHookSetupOutcome };

export function createRemoteHookRegistration(
  dispatch: RemoteHookDispatchApi,
  cleanup: RemoteHookCleanupApi,
): RemoteHookRegistration {
  async function status(db: AppDbOrTx, ref: RemoteRef) {
    const row = await readRemote(db, ref);
    if (!row || !["attached", "retiring"].includes(row.state))
      throw new WebhookRegistrationChangedError();
    const app = row.state === "attached" && (await appDelivery(db, ref));
    const installed = !!(row.webhookId && row.webhookSecret && row.webhookInstalledGeneration);
    const authentication =
      !app && row.gitProvider === "gitlab" && installed && row.webhookSecret
        ? decryptAppSecret(aad(row.id), row.webhookSecret).startsWith("whsec_")
          ? ("signed" as const)
          : ("secret_token" as const)
        : undefined;
    return {
      isSet: app || installed,
      source: app ? ("github_app" as const) : installed ? ("remote" as const) : null,
      ...(authentication ? { authentication } : {}),
      registrar:
        installed && row.webhookRegistrarKind && row.webhookIntegrationId
          ? { kind: row.webhookRegistrarKind, integrationId: row.webhookIntegrationId }
          : null,
      replacementPending: row.webhookReplacementPendingAt !== null,
      setupFailure: app ? null : row.webhookSetupFailure,
    };
  }

  async function reserve(
    db: AppDb,
    prepared: PreparedRemoteHookAdmin,
    webhookUrl: string,
    restore: Restore,
    settings?: Settings,
  ): Promise<Admission> {
    const ref = prepared.target;
    const attempt = async (tx: Tx): Promise<Admission> => {
      if (settings) {
        await lockRemoteCoverage(tx, ref.accountId);
        await checkHookActor(tx, ref, settings);
      }
      const row = await currentPrepared(tx, prepared, restore, settings);
      if (await appDelivery(tx, ref)) return { kind: "skip", outcome: "app_delivery" };
      const at = new Date(await databaseTime(tx));
      if (row.webhookId && !row.webhookCredentialWitness)
        return { kind: "skip", outcome: "failed" };
      const gate = await legacyRegistrationGate({ reserve: tx }, row, at);
      if (gate === "failed") return { kind: "skip", outcome: "failed" };
      if (gate) return { kind: "pending", notBefore: gate };
      const [incomplete] = await tx
        .select()
        .from(attempts)
        .where(
          and(
            eq(attempts.remoteId, row.id),
            eq(attempts.projectId, row.projectId),
            eq(attempts.purpose, "register"),
            ne(attempts.state, "retired"),
          ),
        )
        .orderBy(desc(attempts.createdAt))
        .limit(1)
        .for("update");
      if (incomplete) {
        const buildingUntil = new Date(incomplete.createdAt.getTime() + PREDISPATCH_GRACE_MS);
        const liveUntil = incomplete.providerDispatchLeaseUntil ?? buildingUntil;
        if (
          incomplete.provider === "github" &&
          !incomplete.webhookId &&
          incomplete.state === "unknown"
        )
          return { kind: "skip", outcome: "failed" };
        if (liveUntil > at) return { kind: "pending", notBefore: liveUntil };
        if (
          incomplete.repoUrl !== ref.repoUrl ||
          incomplete.forgeRepoId !== ref.forgeRepoId ||
          incomplete.provider !== ref.provider
        ) {
          await tx
            .update(attempts)
            .set({ state: "failed" })
            .where(remoteAttempt(ref, incomplete.id));
          return { kind: "skip", outcome: "failed" };
        }
        if (incomplete.state === "failed") return { kind: "skip", outcome: "failed" };
        const original = witnessOf(incomplete);
        if (
          incomplete.webhookId &&
          !isDeepStrictEqual(original.credentialWitness, prepared.credentialWitness)
        )
          return { kind: "skip", outcome: "failed" };
        if (incomplete.webhookId && incomplete.callbackUrl) {
          await cleanup.recordTarget(tx, {
            target: ref,
            callback: callback(ref, incomplete.callbackUrl),
            credentialWitness: original.credentialWitness,
            installedGeneration: null,
            hookId: incomplete.webhookId,
            ...(await applyRefusedActivation(tx, row, incomplete)),
          });
          await retireAttempt(tx, ref, incomplete.id);
          // Settle the prior returned hook before considering a replacement.
          return { kind: "pending" };
        }
        if (incomplete.providerDispatchStartedAt || incomplete.state === "unknown") {
          if (
            row.gitProvider === "gitlab" &&
            isDeepStrictEqual(original.credentialWitness, prepared.credentialWitness)
          ) {
            await tx
              .update(attempts)
              .set({ state: "unknown" })
              .where(remoteAttempt(ref, incomplete.id));
            return {
              kind: "recover",
              row,
              journal: { ...incomplete, state: "unknown" },
              restore: original.restore,
            };
          }
          await tx
            .update(attempts)
            .set({
              state: "unknown",
            })
            .where(remoteAttempt(ref, incomplete.id));
          return { kind: "skip", outcome: "failed" };
        }
        await retireAttempt(tx, ref, incomplete.id);
      }

      if (
        row.webhookId &&
        row.webhookSecret &&
        row.webhookCallbackUrl &&
        row.webhookInstalledGeneration &&
        sameRegistrar(row, prepared.credentialWitness) &&
        !row.webhookReplacementPendingAt &&
        !row.webhookCutoverIntegrationId
      )
        return { kind: "skip", outcome: "registered" };

      if (row.gitProvider === "github") {
        const retention = await retainPatHook(tx, row, ref, prepared.credentialWitness);
        if (retention.kind === "retained") return { kind: "skip", outcome: "registered" };
        if (retention.kind === "pending") return retention;
      }

      if (row.webhookId) {
        const previous = installedTarget(row);
        const [work] = await tx
          .select()
          .from(cleanups)
          .where(
            and(
              eq(cleanups.remoteId, row.id),
              eq(cleanups.remoteProjectId, row.projectId),
              eq(cleanups.accountId, row.accountId),
              eq(cleanups.hookId, previous.hookId),
              eq(cleanups.callbackUrl, previous.callback.url),
              sql`${cleanups.installedGeneration} IS NOT DISTINCT FROM ${previous.installedGeneration}::uuid`,
              eq(cleanups.forgeRepoId, ref.forgeRepoId),
            ),
          )
          .for("update");
        if (work?.retryLastError === "hook_admin_denied") {
          const leaseUntil = new Date(
            Math.max(
              work.claimUntil?.getTime() ?? 0,
              work.providerDispatchLeaseUntil?.getTime() ?? 0,
            ),
          );
          if (leaseUntil > at) return { kind: "pending", notBefore: leaseUntil };
        }
        const oldRegistrar = work?.credentialWitness;
        const denied =
          row.gitProvider === "gitlab" &&
          work?.deletionRequestId === null &&
          work.retryLastError === "hook_admin_denied" &&
          (work.claimUntil === null || work.claimUntil <= at) &&
          (work.providerDispatchLeaseUntil === null || work.providerDispatchLeaseUntil <= at) &&
          oldRegistrar?.kind === "gitlab_bot" &&
          oldRegistrar.integrationId === previous.credentialWitness.integrationId;
        if (
          denied &&
          prepared.credentialWitness.kind === "gitlab_bot" &&
          prepared.credentialWitness.integrationId === oldRegistrar.integrationId &&
          prepared.credentialWitness.lifecycleRevision === oldRegistrar.lifecycleRevision
        ) {
          await tx
            .update(remotes)
            .set({
              webhookBotDenied: {
                integrationId: oldRegistrar.integrationId,
                lifecycleRevision: oldRegistrar.lifecycleRevision,
              },
            })
            .where(owner(ref));
          return { kind: "denied" };
        }
        const allowBotFallback =
          denied &&
          prepared.credentialWitness.kind === "git_pat" &&
          row.webhookBotDenied?.integrationId === oldRegistrar.integrationId &&
          row.webhookBotDenied.lifecycleRevision === oldRegistrar.lifecycleRevision;
        if (!allowBotFallback && work?.outcome !== "deleted") {
          if (
            work &&
            !work.completedAt &&
            !work.dueAt &&
            (!work.claimToken || work.retryLastError === "deletion_dispatch_unknown")
          )
            return { kind: "skip", outcome: "failed" };
          if (!work || work.outcome === "cancelled") await cleanup.recordTarget(tx, previous);
          if (!row.webhookReplacementPendingAt)
            await tx.update(remotes).set({ webhookReplacementPendingAt: at }).where(owner(ref));
          return { kind: "pending", notBefore: work?.retryNotBefore };
        }
      }

      const compensations = await tx
        .select({ work: cleanups, proof: attempts })
        .from(cleanups)
        .leftJoin(attempts, eq(attempts.id, cleanups.id))
        .where(compensationFilter(ref))
        .orderBy(cleanups.createdAt, cleanups.id)
        .for("update", { of: cleanups });
      for (const { work, proof } of compensations) {
        if (proof && deniedDisabledCandidate(row, work, proof, prepared.credentialWitness)) {
          const leaseUntil = new Date(
            Math.max(
              work.claimUntil?.getTime() ?? 0,
              work.providerDispatchLeaseUntil?.getTime() ?? 0,
              proof.providerDispatchLeaseUntil?.getTime() ?? 0,
            ),
          );
          if (leaseUntil > at) return { kind: "pending", notBefore: leaseUntil };
          continue;
        }
        return !work.dueAt && !work.claimToken
          ? { kind: "skip", outcome: "failed" }
          : { kind: "pending", notBefore: work.retryNotBefore };
      }

      const journal = await createAttempt(tx, row, prepared, webhookUrl, restore);
      return { kind: "ready", row, journal };
    };
    return withDbRetry(() => db.transaction(attempt), hookSetupRetry);
  }

  async function recover(
    db: AppDb,
    admission: Extract<Admission, { kind: "recover" }>,
    settings?: Settings,
  ) {
    const { row, journal, restore } = admission;
    const fence = { ...mutateFence(row, journal, restore), ...(settings ? { settings } : {}) };
    let foundId: string | null = null;
    try {
      const found = await dispatch.send(db, {
        fence,
        operation: {
          type: "findWebhookRegistration",
          expectedRepositoryId: fence.target.forgeRepoId,
          registrationId: journal.id,
          webhookUrl: fence.callback.url,
        },
      });
      foundId = found.id;
    } catch (error) {
      if (!(error instanceof Error) || !callbackChanged(error)) throw error;
    }
    const recovered = await db.transaction(async (tx) => {
      if (!settings) await limitLockWaits(tx);
      await lockAccountDeletionAuthority(tx, fence.target.accountId);
      const live = await lockRemote(tx, fence.target, {
        allowDeleting: true,
        shared: settings ? undefined : true,
      });
      const current = await lockAttempt(tx, fence.target, journal.id);
      if (
        !live ||
        !sameTarget(live, fence.target) ||
        current?.attempt.state !== "unknown" ||
        current.attempt.purpose !== "register" ||
        current.attempt.webhookId !== null ||
        current.attempt.provider !== fence.target.provider ||
        current.attempt.repoUrl !== fence.target.repoUrl ||
        current.attempt.forgeRepoId !== fence.target.forgeRepoId ||
        current.attempt.callbackUrl !== fence.callback.url ||
        current.attempt.expectedWebhookId !== fence.expectedHookId ||
        current.attempt.expectedInstalledGeneration !== fence.expectedInstalledGeneration ||
        !isDeepStrictEqual(witnessOf(current.attempt), {
          credentialWitness: fence.credentialWitness,
          restore,
        })
      )
        throw new WebhookRegistrationChangedError();
      // A lookup with no match does not establish that an unconfirmed POST never took effect.
      if (!foundId || live.webhookId === foundId) {
        return false;
      }
      await cleanup.recordTarget(tx, {
        target: fence.target,
        callback: fence.callback,
        credentialWitness: fence.credentialWitness,
        installedGeneration: null,
        hookId: foundId,
      });
      await retireAttempt(tx, fence.target, journal.id);
      return true;
    });
    if (recovered) throw pending();
    return "failed" as const;
  }

  /** Settle an answer of the forge that needs the parents of its attempt. */
  function settleWithParents<T>(
    db: AppDb,
    settings: Settings | undefined,
    settle: (tx: Tx) => Promise<T>,
  ) {
    if (settings) return db.transaction(settle);
    const bounded = async (tx: Tx) => {
      await limitLockWaits(tx);
      return settle(tx);
    };
    return withDbRetry(() => db.transaction(bounded), hookSetupRetry);
  }

  async function recordCreateFailure(
    db: AppDb,
    row: Remote,
    journal: Attempt,
    prepared: PreparedRemoteHookAdmin,
    error: Error,
    restore: Restore,
    settings?: Settings,
  ) {
    const ref = prepared.target;
    const denied = async (tx: Tx) => {
      const account = await lockAccountDeletionAuthority(tx, ref.accountId);
      const live = await lockRemote(tx, ref, { shared: settings ? undefined : true });
      return (
        !account.deletionStartedAt &&
        live?.state === "attached" &&
        sameTarget(live, ref) &&
        matchingInstallation(live, journal) &&
        live.webhookCutoverIntegrationId === row.webhookCutoverIntegrationId &&
        (await holdsRestore(tx, live, restore))
      );
    };
    const settle = async (tx: Tx, denialCurrent: boolean) => {
      const current = await lockAttempt(tx, ref, journal.id);
      if (current?.attempt.state !== "creating") return null;
      // Runtime waits can repeat indefinitely. Only the untouched reservation
      // has no evidence to retain; even an expired lease counts as dispatch history.
      if (
        error instanceof RuntimeRequiredError &&
        error.mutationUnsent &&
        current.attempt.purpose === "register" &&
        current.attempt.webhookId === null &&
        current.attempt.providerDispatchStartedAt === null &&
        current.attempt.providerDispatchLeaseUntil === null &&
        isDeepStrictEqual(current.attempt, journal)
      ) {
        await tx.delete(attempts).where(remoteAttempt(ref, journal.id));
        return null;
      }
      if (!definitelyNotCreated(error) && !botDenied(error, prepared)) {
        await tx
          .update(attempts)
          .set({
            state: "unknown",
            updatedAt: sql`clock_timestamp()`,
          })
          .where(remoteAttempt(ref, journal.id));
        return row.gitProvider === "github" || callbackChanged(error) ? ("failed" as const) : null;
      }
      await retireAttempt(tx, ref, journal.id);
      if (denialCurrent) {
        const { integrationId, lifecycleRevision } = prepared.credentialWitness;
        await tx
          .update(remotes)
          .set({ webhookBotDenied: { integrationId, lifecycleRevision } })
          .where(owner(ref));
        return "bot_denied" as const;
      }
      return null;
    };
    // Only a denial changes the repository. Every other answer, or a request that never left,
    // settles on its attempt alone, also while other work holds the parents.
    const settleAlone = () => db.transaction((tx) => settle(tx, false));
    if (!botDenied(error, prepared)) return settleAlone();
    try {
      return await settleWithParents(db, settings, async (tx) => settle(tx, await denied(tx)));
    } catch (busy) {
      if (settings || !(busy instanceof Error) || !isHookContention(busy)) throw busy;
      // The refused CREATE left no hook, so the next pass can ask the forge again.
      await settleAlone();
      throw busy;
    }
  }

  async function compensate(
    db: AppDb,
    fence: RemoteHookRegistrationFence,
    hookId: string,
    error: Error,
    deniedMarker?: string | null,
    disabledCandidate = false,
    settings?: Settings,
  ) {
    const ref = fence.target;
    const shared = settings ? undefined : true;
    return settleWithParents(db, settings, async (tx) => {
      const account = await lockAccountDeletionAuthority(tx, ref.accountId);
      const attachedOwner =
        deniedMarker !== undefined && !account.deletionStartedAt
          ? await lockRemote(tx, ref, { shared })
          : null;
      const live = attachedOwner ?? (await lockRemote(tx, ref, { allowDeleting: true, shared }));
      const denialCurrent =
        attachedOwner?.state === "attached" &&
        sameTarget(attachedOwner, ref) &&
        attachedOwner.webhookId === fence.expectedHookId &&
        attachedOwner.webhookInstalledGeneration === fence.expectedInstalledGeneration &&
        attachedOwner.webhookCutoverIntegrationId === deniedMarker &&
        (await holdsRestore(tx, attachedOwner, fence.restore));
      const current = await lockAttempt(tx, ref, fence.attemptId);
      if (live?.webhookId === hookId) {
        // IDs may overlap with a concurrent winner. Never compensate its installed pointer.
        if (current && current.attempt.state !== "retired")
          await tx
            .update(attempts)
            .set({
              state: "failed",
              webhookId: hookId,
            })
            .where(remoteAttempt(ref, fence.attemptId));
        return false;
      }
      if (callbackChanged(error) && current && current.attempt.state !== "retired") {
        await tx
          .update(attempts)
          .set({
            state: "failed",
            webhookId: hookId,
          })
          .where(remoteAttempt(ref, fence.attemptId));
        return false;
      }
      const denied =
        denialCurrent &&
        current?.attempt.state === "ready" &&
        current.attempt.purpose === "register" &&
        current.attempt.provider === ref.provider &&
        current.attempt.repoUrl === ref.repoUrl &&
        current.attempt.forgeRepoId === ref.forgeRepoId &&
        current.attempt.webhookId === hookId &&
        current.attempt.callbackUrl === fence.callback.url &&
        current.attempt.expectedWebhookId === fence.expectedHookId &&
        current.attempt.expectedInstalledGeneration === fence.expectedInstalledGeneration &&
        isDeepStrictEqual(witnessOf(current.attempt), {
          credentialWitness: fence.credentialWitness,
          restore: fence.restore,
        });
      const provenDisabled = denied && disabledCandidate;
      await cleanup.recordTarget(tx, {
        target: ref,
        callback: fence.callback,
        credentialWitness: fence.credentialWitness,
        installedGeneration: null,
        hookId,
        ...(provenDisabled ? { disabledCandidateAttemptId: fence.attemptId } : {}),
      });
      // Exact late CREATE evidence converts the original marker debt to
      // known-ID cleanup in this transaction. A concurrent lookup loses its token.
      if (
        current &&
        ref.provider === "gitlab" &&
        current.attempt.callbackUrl === fence.callback.url &&
        current.attempt.repoUrl === ref.repoUrl &&
        current.attempt.forgeRepoId === ref.forgeRepoId &&
        isDeepStrictEqual(witnessOf(current.attempt).credentialWitness, fence.credentialWitness)
      ) {
        const [marker] = await tx
          .update(cleanups)
          .set({
            outcome: "cancelled",
            completedAt: sql`clock_timestamp()`,
            dueAt: null,
            claimToken: null,
            claimUntil: null,
          })
          .where(
            and(
              eq(cleanups.remoteId, ref.remoteId),
              eq(cleanups.remoteProjectId, ref.projectId),
              eq(cleanups.accountId, ref.accountId),
              eq(cleanups.registrationId, fence.attemptId),
              eq(cleanups.callbackUrl, fence.callback.url),
              eq(cleanups.repoUrl, ref.repoUrl),
              eq(cleanups.forgeRepoId, ref.forgeRepoId),
              isNull(cleanups.completedAt),
              sql`${cleanups.credentialWitness}->>'integrationId'=${fence.credentialWitness.integrationId} and ${cleanups.credentialWitness}->>'kind'=${fence.credentialWitness.kind}`,
            ),
          )
          .returning();
        if (marker?.deletionRequestId) {
          await tx
            .update(cleanups)
            .set({ deletionRequestId: marker.deletionRequestId })
            .where(
              and(
                eq(cleanups.remoteId, ref.remoteId),
                eq(cleanups.hookId, hookId),
                isNull(cleanups.completedAt),
                isNull(cleanups.deletionRequestId),
              ),
            );
          await wakeDeletion(
            tx,
            account.deletionStartedAt ? ref.accountId : marker.deletionRequestId,
          );
        }
      }
      if (current) await retireAttempt(tx, ref, fence.attemptId, provenDisabled);
      if (denied) {
        const { integrationId, lifecycleRevision } = fence.credentialWitness;
        await tx
          .update(remotes)
          .set({ webhookBotDenied: { integrationId, lifecycleRevision } })
          .where(owner(ref));
        return true;
      }
      return false;
    });
  }

  async function create(
    db: AppDb,
    admission: Extract<Admission, { kind: "ready" }>,
    prepared: PreparedRemoteHookAdmin,
    restore: Restore,
    settings?: Settings,
  ) {
    const { row, journal } = admission;
    const fence = { ...mutateFence(row, journal, restore), ...(settings ? { settings } : {}) };
    const ref = fence.target;
    const tokenSecret = randomBytes(32).toString("hex");
    const signingSecret = `whsec_${randomBytes(32).toString("base64")}`;
    let hookId: string | null = null;
    let saved = false;
    let activating = false;
    try {
      const created = await dispatch.send(db, {
        fence,
        operation: {
          type: "registerWebhook",
          expectedRepositoryId: ref.forgeRepoId,
          webhookUrl: fence.callback.url,
          secret: tokenSecret,
          ...(ref.provider === "gitlab"
            ? { signingSecret, deferActivation: true, registrationId: journal.id }
            : {}),
        },
      });
      hookId = created.id;
      const secret = created.signed ? signingSecret : tokenSecret;
      const ownedId = hookId;
      await db.transaction(async (tx) => {
        // Preserve the returned ID even if the current credential or install changed, and
        // while other work holds the account or the repository.
        const current = await lockAttempt(tx, ref, journal.id);
        if (current?.attempt.state !== "creating" || current.attempt.webhookId)
          throw new WebhookRegistrationChangedError();
        await tx
          .update(attempts)
          .set({
            webhookId: ownedId,
            state: "ready",
            updatedAt: sql`clock_timestamp()`,
          })
          .where(remoteAttempt(ref, journal.id));
      });
      saved = true;
      if (ref.provider === "gitlab" && created.pendingActivation) {
        for (const disabled of [true, false]) {
          activating = true;
          await dispatch.send(db, {
            fence,
            operation: {
              type: "updateWebhookEvents",
              expectedRepositoryId: ref.forgeRepoId,
              webhookId: ownedId,
              webhookUrl: fence.callback.url,
              secret,
              ...(disabled ? { disabled } : {}),
            },
          });
          activating = false;
          if (disabled) {
            const checkpoint = async (tx: Tx) => {
              const live = await currentPrepared(tx, prepared, restore, settings);
              const current = await lockAttempt(tx, ref, journal.id);
              if (
                !matchingInstallation(live, journal) ||
                current?.attempt.state !== "ready" ||
                current.attempt.webhookId !== ownedId ||
                live.webhookCutoverIntegrationId !== row.webhookCutoverIntegrationId
              )
                throw new WebhookRegistrationChangedError();
              await tx
                .update(attempts)
                .set({ updatedAt: sql`clock_timestamp()` })
                .where(remoteAttempt(ref, journal.id));
            };
            await withDbRetry(() => db.transaction(checkpoint), hookSetupRetry);
          }
        }
      }
      const install = async (tx: Tx) => {
        const live = await currentPrepared(tx, prepared, restore, settings);
        const current = await lockAttempt(tx, ref, journal.id);
        if (
          !matchingInstallation(live, journal) ||
          current?.attempt.state !== "ready" ||
          current.attempt.webhookId !== ownedId ||
          live.webhookCutoverIntegrationId !== row.webhookCutoverIntegrationId ||
          (await appDelivery(tx, ref))
        )
          throw new WebhookRegistrationChangedError();
        await tx
          .update(remotes)
          .set({
            webhookId: ownedId,
            webhookSecret: encryptAppSecret(aad(ref.remoteId), secret),
            webhookIntegrationId: prepared.credentialWitness.integrationId,
            webhookRegistrarKind: prepared.credentialWitness.kind,
            webhookCredentialWitness: prepared.credentialWitness,
            webhookInstalledGeneration: randomUUID(),
            webhookCallbackUrl: fence.callback.url,
            webhookEventsVersion: WEBHOOK_EVENTS_VERSION,
            webhookCutoverIntegrationId: null,
            webhookReplacementPendingAt: null,
            webhookSetupFailure: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(owner(ref));
        await retireAttempt(tx, ref, journal.id);
      };
      await withDbRetry(() => db.transaction(install), hookSetupRetry);
      return "registered" as const;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      // The attempt owns the saved hook. Its next owner hands it to cleanup after the lease.
      if (saved && !settings && isHookContention(error)) throw error;
      if (hookId !== null) {
        // Deferred creation acknowledges disabled events. A definitive refusal
        // of either update (including its callback read) cannot enable them.
        const provenDisabled =
          activating &&
          prepared.credentialWitness.kind === "gitlab_bot" &&
          definitiveGitlabHookDenial(error);
        const refused = provenDisabled || (activating && botDenied(error, prepared));
        let denied = false;
        try {
          denied = await compensate(
            db,
            fence,
            hookId,
            error,
            refused ? row.webhookCutoverIntegrationId : undefined,
            provenDisabled,
            settings,
          );
        } catch (busy) {
          // The attempt still owns the saved hook and hands it to cleanup after the lease, with a
          // proven refusal. A failure that changes nothing else is charged as the forge answered it.
          if (provenDisabled) await keepRefusedActivation(db, ref, journal.id, hookId);
          if (settings || refused || !(busy instanceof Error) || !isHookContention(busy))
            throw busy;
        }
        if (denied) return "bot_denied" as const;
        if (callbackChanged(error)) return "failed" as const;
      } else {
        const outcome = await recordCreateFailure(
          db,
          row,
          journal,
          prepared,
          error,
          restore,
          settings,
        );
        if (outcome) return outcome;
      }
      throw error;
    }
  }

  async function register(db: AppDb, ref: RemoteRef, restore?: Restore, settings?: Settings) {
    const captured = await readRemote(db, ref);
    if (captured?.state !== "attached") throw new WebhookRegistrationChangedError();
    if (await appDelivery(db, ref)) return "app_delivery" as const;
    const at = await databaseTime(db);
    const origin = resolveExternalPublicOrigin();
    if (!origin) {
      await captureFailure(db, ref, captured, at, "no_public_origin", { restore, settings });
      return "no_public_origin" as const;
    }
    const url = new URL(path(ref, "remote"), origin).toString();
    let prepared: PreparedRemoteHookAdmin | undefined;
    let fallback = false;
    for (let round = 0; round < 2; round += 1) {
      try {
        prepared = undefined;
        prepared = await dispatch.prepare(db, ref);
        if (!sameTarget(captured, prepared.target)) throw new CoverageChangedError();
        const admission = await reserve(db, prepared, url, restore, settings);
        if (admission.kind === "skip") return admission.outcome;
        if (admission.kind === "pending") throw pending(admission.notBefore);
        if (admission.kind === "recover") return await recover(db, admission, settings);
        if (admission.kind === "ready") {
          const outcome = await create(db, admission, prepared, restore, settings);
          if (outcome !== "bot_denied") return outcome;
        }
        fallback = true;
      } catch (error) {
        if (!settings && error instanceof Error && isHookContention(error)) throw error;
        if (
          fallback &&
          (error instanceof CoverageChangedError ||
            (error instanceof Error && error.name === "WebhookAdminUnavailableError"))
        ) {
          await captureFailure(db, ref, captured, at, "bot_denied", { restore, settings }).catch(
            () => undefined,
          );
          return "bot_denied" as const;
        }
        if (error instanceof Error && !(error instanceof RemoteHookRegistrationPendingError))
          await captureFailure(db, ref, captured, at, error, {
            restore,
            settings,
            prepared,
          }).catch(() => undefined);
        throw error;
      }
    }
    return "bot_denied" as const;
  }

  async function upgrade(db: AppDb, input: RemoteHookRetryEnvelope) {
    if (input.source.kind !== "direct") return;
    const { target: ref, source } = input;
    const captured = await readRemote(db, ref);
    const matches = (row: Remote) =>
      row.state === "attached" &&
      sameTarget(row, ref) &&
      !!row.webhookCredentialWitness &&
      row.webhookId === source.hookId &&
      row.webhookInstalledGeneration === source.installedGeneration &&
      row.webhookCallbackUrl === source.callback.url &&
      callback(ref, row.webhookCallbackUrl).route === source.callback.route &&
      row.webhookEventsVersion < WEBHOOK_EVENTS_VERSION &&
      !row.webhookCutoverIntegrationId &&
      !row.webhookReplacementPendingAt &&
      !!row.webhookSecret;
    const attempted = async (db: AppDbOrTx) => {
      const [prior] = await db
        .select({ id: attempts.id })
        .from(attempts)
        .where(
          and(
            eq(attempts.remoteId, ref.remoteId),
            eq(attempts.projectId, ref.projectId),
            eq(attempts.purpose, "update"),
            eq(attempts.expectedInstalledGeneration, source.installedGeneration),
            eq(attempts.webhookId, source.hookId),
            eq(attempts.targetEventsVersion, WEBHOOK_EVENTS_VERSION),
            sql`((${attempts.state} = 'failed')
          OR (${attempts.state} = 'ready' AND greatest(${attempts.createdAt}, ${attempts.providerDispatchLeaseUntil})
            > clock_timestamp() - ${`${String(UPGRADE_RETRY_MS)} milliseconds`}::interval)
          OR ${attempts.failedAt} > clock_timestamp() - ${`${String(UPGRADE_RETRY_MS)} milliseconds`}::interval)`,
          ),
        )
        .limit(1);
      return prior !== undefined;
    };
    if (!captured || !matches(captured) || (await appDelivery(db, ref)) || (await attempted(db)))
      return;

    const prepared = await dispatch.prepare(db, ref);
    const reservation = await db.transaction(async (tx) => {
      // Deliveries and other upgrades keep the remote busy; a later delivery upgrades the hook.
      const free = await lockShared(tx, prepared.target, "skip_busy");
      if (!free) return null;
      const row = await checkPrepared(tx, prepared, free);
      if (
        !matches(row) ||
        !sameRegistrar(row, prepared.credentialWitness) ||
        (await appDelivery(tx, ref)) ||
        (await attempted(tx))
      )
        return null;
      // A crashed ready attempt that no longer owns its send window must not look live to dispatch.
      await tx
        .update(attempts)
        .set({ state: "retired" })
        .where(
          and(
            eq(attempts.remoteId, ref.remoteId),
            eq(attempts.projectId, ref.projectId),
            eq(attempts.purpose, "update"),
            eq(attempts.state, "ready"),
            sql`greatest(${attempts.createdAt}, ${attempts.providerDispatchLeaseUntil})
          <= clock_timestamp() - ${`${String(UPGRADE_RETRY_MS)} milliseconds`}::interval`,
          ),
        );
      if (!row.webhookSecret) return null;
      return {
        row,
        journal: await createAttempt(tx, row, prepared, source.callback.url, undefined, true),
        secret: decryptAppSecret(aad(row.id), row.webhookSecret),
      };
    });
    if (!reservation) return;
    const { row, journal, secret } = reservation;
    const fence = mutateFence(row, journal, undefined);
    try {
      await dispatch.send(db, {
        fence,
        operation: {
          type: "updateWebhookEvents",
          expectedRepositoryId: ref.forgeRepoId,
          webhookUrl: source.callback.url,
          webhookId: source.hookId,
          secret,
        },
      });
      await db.transaction(async (tx) => {
        const live = await checkPrepared(tx, prepared, await lockShared(tx, prepared.target));
        const current = await lockAttempt(tx, ref, journal.id);
        if (
          !matches(live) ||
          current?.attempt.state !== "ready" ||
          live.webhookEventsVersion !== fence.expectedEventsVersion ||
          (await appDelivery(tx, ref))
        )
          throw new WebhookRegistrationChangedError();
        await tx
          .update(remotes)
          .set({ webhookEventsVersion: WEBHOOK_EVENTS_VERSION })
          .where(owner(ref));
        await retireAttempt(tx, ref, journal.id);
      });
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      await db.transaction(async (tx) => {
        await limitLockWaits(tx);
        await lockAccountDeletionAuthority(tx, ref.accountId, "share");
        await lockRemote(tx, ref, { allowDeleting: true, shared: true });
        const current = await lockAttempt(tx, ref, journal.id);
        if (current?.attempt.state !== "ready") return;
        const mismatch = callbackChanged(error);
        await tx
          .update(attempts)
          .set({
            state: mismatch ? "failed" : "retired",
            failedAt: sql`clock_timestamp()`,
          })
          .where(remoteAttempt(ref, journal.id));
      });
      if (!callbackChanged(error)) throw error;
    }
  }

  return { status, register, upgrade };
}
