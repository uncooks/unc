import { mergeDirectRelease } from "@/server/integrations/forge/tag-receipt";
import { journaled } from "./verified-intake";
import { authenticatedWebhookRepository } from "./remote-webhook-receiver";
import {
  tagRepoKey,
  tagTransportId,
  unboundTagKey,
} from "@/server/integrations/forge/tag-identity";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "@/server/integrations/forge/staged-fact-namespace";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, asc, eq, isNull, ne, or, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import {
  accounts,
  projectGitRemotes,
  projects,
  webhookDeliveries as receipts,
  webhookInstallationTargets as targets,
} from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import type { Tx } from "@/server/task-state/tx";
import { RETRY_GIVE_UP_MS, retryAfterFailure } from "@/server/retry-policy";
import { CoverageChangedError } from "./coverage-changed-error";
import { legacyOriginId } from "./legacy-authority";
import {
  lockRemoteCoverage,
  requireRemoteSelection,
  type RemoteAnchor,
  type RemoteRef,
} from "./remote-connection";
import {
  remoteHookInstallationEnvelopeSchema,
  remoteHookInstallationSourceSchema,
  remoteHookRetryEnvelopeSchema,
  remoteHookTargetSchema,
  type RemoteHookAdmissionOutcome,
  type RemoteHookAdmittedDelivery,
  type RemoteHookConsumer,
  type RemoteHookDeliveryApi,
  type RemoteHookInstallationEnvelope,
  type RemoteHookRetryEnvelope,
  type RemoteHookTerminalOutcome,
} from "./remote-hook-contracts";
import { WEBHOOK_CLAIM_LEASE_MS, WebhookDeliveryConflictError } from "./webhook-deliveries";

type Receipt = typeof receipts.$inferSelect;
type InstallationInput = RemoteHookInstallationEnvelope & { deliveryId: string };
type InitialTargets =
  | readonly RemoteHookRetryEnvelope[]
  | ((tx: Tx) => Promise<readonly RemoteHookRetryEnvelope[]>);
interface Claim {
  receipt: Receipt;
  token: string;
}
type Admission = { claimed: Claim } | { outcome: RemoteHookAdmissionOutcome };

const owner = (ref: RemoteRef) =>
  and(
    eq(projectGitRemotes.id, ref.remoteId),
    eq(projectGitRemotes.projectId, ref.projectId),
    eq(projectGitRemotes.accountId, ref.accountId),
  );
const remoteReceipt = (ref: RemoteRef, deliveryId: string) =>
  and(
    eq(receipts.scope, "remote"),
    eq(receipts.remoteId, ref.remoteId),
    eq(receipts.projectId, ref.projectId),
    eq(receipts.deliveryId, deliveryId),
  );
const ownedReceipt = or(
  eq(receipts.scope, "remote"),
  sql`${receipts.installationFanout} IS NOT NULL`,
);
const pendingTarget = (ref: RemoteRef) =>
  and(
    eq(targets.remoteId, ref.remoteId),
    eq(targets.projectId, ref.projectId),
    eq(targets.accountId, ref.accountId),
    isNull(targets.outcome),
  );
const tokenFence = (claim: Claim) =>
  and(
    eq(receipts.id, claim.receipt.id),
    eq(receipts.status, "claimed"),
    eq(receipts.claimToken, claim.token),
  );

async function receiptClock(db: AppDb | Tx, at?: Date) {
  if (at) return at;
  const result = await db.execute<{ at: string }>(
    sql`SELECT date_trunc('milliseconds', clock_timestamp()) AS at`,
  );
  const row = result.rows[0];
  if (!row) throw new Error("Remote receipt clock is unavailable");
  return new Date(row.at);
}

async function lockRemoteOwner(tx: Tx, ref: RemoteRef) {
  const [project] = await tx
    .select({ deletion: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(and(eq(projects.id, ref.projectId), eq(projects.accountId, ref.accountId)))
    .for("share");
  if (!project) return null;
  const [remote] = await tx.select().from(projectGitRemotes).where(owner(ref)).for("update");
  return remote ? { remote, projectDeleting: project.deletion !== null } : null;
}

async function lockCoverage(tx: Tx, accountId: string) {
  const [account] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (!account) return false;
  const authority = await lockAccountDeletionAuthority(tx, accountId, "update");
  if (authority.deletionStartedAt) return false;
  await lockRemoteCoverage(tx, accountId);
  return true;
}

function wireId(value: JsonValue | undefined) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0
    ? String(value)
    : typeof value === "string" && /^[1-9][0-9]{0,19}$/.test(value)
      ? value
      : null;
}

function payloadRepoId(input: RemoteHookRetryEnvelope) {
  const { payload, target } = input;
  const repository = payload.repository ?? null;
  const project = payload.project ?? null;
  if (target.provider === "github") return isJsonObject(repository) ? wireId(repository.id) : null;
  return (isJsonObject(project) ? wireId(project.id) : null) ?? wireId(payload.project_id);
}

/** No default lookup and no scalar authority. Retain the locks through the consumer commit. */
async function validateSource(
  tx: Tx,
  input: RemoteHookRetryEnvelope,
  liveOwner: Awaited<ReturnType<typeof lockRemoteOwner>>,
  selectAutomation = true,
) {
  const { source, target } = input;
  if (!liveOwner || liveOwner.projectDeleting) return null;
  const { remote } = liveOwner;
  if (
    remote.state !== "attached" ||
    remote.gitProvider !== target.provider ||
    remote.origin !== target.origin ||
    remote.repoUrl !== target.repoUrl ||
    remote.forgeRepoId !== target.forgeRepoId ||
    payloadRepoId(input) !== target.forgeRepoId
  )
    return null;
  let automation: RemoteAnchor | null = null;
  if (source.kind === "installation" || selectAutomation) {
    try {
      automation = (await requireRemoteSelection(tx, target)).anchor;
    } catch (error) {
      if (!(error instanceof CoverageChangedError)) throw error;
    }
  }
  if (source.kind === "direct") {
    if (
      !remote.webhookSecret ||
      remote.webhookId !== source.hookId ||
      remote.webhookInstalledGeneration !== source.installedGeneration ||
      remote.webhookCallbackUrl !== source.callback.url ||
      (source.callback.route === "legacy" && legacyOriginId(target) !== target.remoteId)
    )
      return null;
    return { input, automation };
  }
  const installation = input.payload.installation ?? null;
  if (
    target.provider !== "github" ||
    !isJsonObject(installation) ||
    wireId(installation.id) !== source.installationId ||
    automation?.kind !== "github_app" ||
    automation.integrationId !== source.integrationId ||
    automation.installationId !== source.installationId
  )
    return null;
  return {
    input: {
      ...input,
      source: {
        ...source,
        lifecycleRevision: automation.lifecycleRevision,
        accessRevision: automation.accessRevision,
      },
    },
    automation,
  };
}

function checkEnvelope(row: Receipt, event: string, hash: string) {
  if (row.event !== event || row.bodySha256 !== hash) throw new WebhookDeliveryConflictError();
}

const missingInstallationSnapshot = "native_snapshot_missing";

function doneOutcome(row: Receipt): RemoteHookAdmissionOutcome {
  return (row.scope === "installation" &&
    !row.installationFanout &&
    row.lastError === missingInstallationSnapshot) ||
    row.remoteOutcome === "rejected" ||
    row.remoteOutcome === "deletion_cancelled" ||
    row.remoteOutcome === "exhausted"
    ? "rejected"
    : "duplicate";
}

function claimAvailable(row: Receipt, now: Date, scheduled: boolean) {
  return (
    !(row.claimToken && row.leaseUntil && row.leaseUntil > now) &&
    !(row.recoveryClaimToken && row.recoveryClaimUntil && row.recoveryClaimUntil > now) &&
    (!scheduled || !row.nextAttemptAt || row.nextAttemptAt <= now)
  );
}

function exhausted(row: Receipt, now: Date) {
  return now.getTime() >= (row.retryFirstFailedAt ?? row.createdAt).getTime() + RETRY_GIVE_UP_MS;
}

/** One token fences both signed HTTP deliveries and database replay. */
async function claimReceipt(tx: Tx, row: Receipt, now: Date): Promise<Claim> {
  const token = randomUUID();
  await tx
    .update(receipts)
    .set({
      status: "claimed",
      claimToken: token,
      leaseUntil: new Date(now.getTime() + WEBHOOK_CLAIM_LEASE_MS),
      completedAt: null,
      nextAttemptAt: null,
      recoveryClaimToken: null,
      recoveryClaimUntil: null,
      updatedAt: now,
    })
    .where(eq(receipts.id, row.id));
  return { receipt: row, token };
}

async function lockClaim(tx: Tx, claim: Claim, at?: Date) {
  // At real runtime use the database clock after crossing the lock wait.
  const [row] = await tx.select().from(receipts).where(tokenFence(claim)).for("update");
  return row?.leaseUntil && row.leaseUntil > (await receiptClock(tx, at)) ? row : null;
}

async function finish(
  tx: Tx,
  id: string,
  outcome: RemoteHookTerminalOutcome | null,
  now: Date,
  lastError?: string,
) {
  await tx
    .update(receipts)
    .set({
      status: "done",
      remoteOutcome: outcome,
      ...(lastError ? { lastError } : {}),
      completedAt: now,
      updatedAt: now,
      claimToken: null,
      leaseUntil: null,
      recoveryClaimToken: null,
      recoveryClaimUntil: null,
      nextAttemptAt: null,
      retryGaveUpAt: outcome === "exhausted" ? now : null,
    })
    .where(eq(receipts.id, id));
}

async function fail(tx: Tx, claim: Claim, at?: Date) {
  const row = await lockClaim(tx, claim, at);
  if (!row) return;
  const now = await receiptClock(tx, at);
  const retry = retryAfterFailure(
    { attempts: row.retryAttempts, firstFailedAt: row.retryFirstFailedAt ?? row.createdAt },
    now,
  );
  await tx
    .update(receipts)
    .set({
      status: "failed",
      claimToken: null,
      leaseUntil: null,
      lastError: "remote_ingest_failed",
      retryFirstFailedAt: retry.firstFailedAt,
      retryAttempts: retry.attempts,
      // At the deadline the replay path terminalizes the parent and all unfinished targets.
      nextAttemptAt: retry.notBefore ?? now,
      updatedAt: now,
    })
    .where(eq(receipts.id, row.id));
}

async function claimDirect(
  db: AppDb,
  input: RemoteHookRetryEnvelope,
  scheduled: boolean,
  at?: Date,
  expectedReceiptId?: string,
  firstBind?: RemoteHookConsumer["firstBind"],
  signedStages = false,
): Promise<Admission> {
  return db.transaction(async (tx) => {
    const { target } = input;
    const liveAccount = await lockCoverage(tx, target.accountId);
    // Deletion cancels journal ownership explicitly; no new work takes its place.
    if (!liveAccount) return { outcome: "rejected" };
    const locked = await lockRemoteOwner(tx, target);
    if (!locked || locked.projectDeleting) return { outcome: "rejected" };
    const key =
      signedStages || input.forgeRouting?.machine?.staged?.startsWith("tag:")
        ? tagTransportId(input)
        : input.deliveryId;
    const candidates = await tx
      .select()
      .from(receipts)
      .where(or(remoteReceipt(target, key), remoteReceipt(target, input.deliveryId)))
      .for("update");
    const matching = candidates.filter((row) => {
      if (key === input.deliveryId) {
        if (signedStages && row.remoteRetry && row.remoteRetry.deliveryId !== input.deliveryId)
          throw new WebhookDeliveryConflictError();
        return true;
      }
      const saved = remoteHookRetryEnvelopeSchema.parse(row.remoteRetry);
      if (
        saved.source.kind !== "direct" ||
        input.source.kind !== "direct" ||
        saved.deliveryId !== input.deliveryId ||
        !isDeepStrictEqual(saved.target, target)
      )
        throw new WebhookDeliveryConflictError();
      if (
        saved.source.installedGeneration !== input.source.installedGeneration &&
        row.deliveryId === input.deliveryId
      )
        return false;
      if (!isDeepStrictEqual(saved.source, input.source)) throw new WebhookDeliveryConflictError();
      return true;
    });
    if (matching.length > 1) throw new WebhookDeliveryConflictError();
    const [existing] = matching;
    const now = await receiptClock(tx, at);
    const accepted = scheduled ? null : await validateSource(tx, input, locked, !existing);
    if (!scheduled && !accepted) return { outcome: "rejected" };
    if (existing) {
      if (expectedReceiptId && existing.id !== expectedReceiptId) return { outcome: "rejected" };
      checkEnvelope(existing, input.event, input.bodySha256);
      if (signedStages && accepted && existing.remoteRetry)
        await mergeDirectRelease(tx, input, existing.remoteRetry);
      await journaled(tx);
      if (existing.status === "done") return { outcome: doneOutcome(existing) };
      if (!claimAvailable(existing, now, scheduled)) return { outcome: "in_progress" };
      return { claimed: await claimReceipt(tx, existing, now) };
    }
    if (!accepted) return { outcome: "rejected" };
    const winner = accepted.automation;
    if (signedStages) await mergeDirectRelease(tx, input);
    const forgeRouting = await firstBind?.(tx, {
      input: { ...input, forgeRouting: undefined, automationWitness: undefined },
      automation: winner,
    });
    // A project-scoped historical receipt is not evidence that this remote admitted it.
    const [row] = await tx
      .insert(receipts)
      .values({
        id: ulid(),
        scope: "remote",
        projectId: target.projectId,
        remoteId: target.remoteId,
        deliveryId: key,
        event: input.event,
        action: input.action,
        bodySha256: input.bodySha256,
        status: "failed",
        remoteRetry: {
          ...input,
          forgeRouting,
          automationWitness: winner && {
            kind: winner.kind,
            integrationId: winner.integrationId,
            installationId: winner.installationId,
            lifecycleRevision: winner.lifecycleRevision,
            accessRevision: winner.accessRevision,
            ...(forgeRouting === undefined ? {} : { slot: winner.slot }),
          },
        },
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error("Remote receipt was not recorded");
    await journaled(tx);
    return { claimed: await claimReceipt(tx, row, now) };
  });
}

async function runDirect(
  db: AppDb,
  claim: Claim,
  consumer: RemoteHookConsumer,
  at?: Date,
): Promise<RemoteHookAdmissionOutcome> {
  const claimedInput = remoteHookRetryEnvelopeSchema.parse(claim.receipt.remoteRetry);
  try {
    return await db.transaction(async (tx) => {
      if (!(await lockCoverage(tx, claimedInput.target.accountId))) return "in_progress";
      const owner = await lockRemoteOwner(tx, claimedInput.target);
      if (!owner || owner.projectDeleting) return "in_progress";
      const now = await receiptClock(tx, at);
      const row = await lockClaim(tx, claim, at);
      if (!row) return "in_progress";
      // A destination can retire its routes while this worker waits on coverage.
      const input = remoteHookRetryEnvelopeSchema.parse(row.remoteRetry);
      if (exhausted(row, now)) {
        await finish(tx, row.id, "exhausted", now);
        return "rejected";
      }
      const witness = input.automationWitness;
      const accepted = await validateSource(tx, input, owner, witness != null);
      const current = accepted?.automation;
      // Old unbound evidence cannot discover authority on retry. An explicitly
      // empty witness still admits machine facts without automation.
      const matching =
        witness === null ||
        (witness !== undefined &&
          current?.kind === witness.kind &&
          current.integrationId === witness.integrationId &&
          current.installationId === witness.installationId &&
          (input.forgeRouting === undefined || isDeepStrictEqual(current.slot, witness.slot)));
      const outcome =
        accepted && (matching || input.forgeRouting !== undefined)
          ? await consumer(tx, {
              input,
              automation: matching && witness !== null ? accepted.automation : null,
            })
          : "rejected";
      await finish(tx, row.id, outcome, await receiptClock(tx, at));
      return outcome;
    });
  } catch (error) {
    await db.transaction(async (tx) => {
      if (!(await lockCoverage(tx, claimedInput.target.accountId))) return;
      const owner = await lockRemoteOwner(tx, claimedInput.target);
      if (owner?.remote.state === "attached" && !owner.projectDeleting) await fail(tx, claim, at);
    });
    throw error;
  }
}

async function ingest(
  db: AppDb,
  value: RemoteHookRetryEnvelope,
  consumer: RemoteHookConsumer,
): Promise<RemoteHookAdmissionOutcome> {
  const input = remoteHookRetryEnvelopeSchema.parse(value);
  if (input.source.kind !== "direct")
    throw new Error("Installation delivery requires a fanout receipt");
  const admission = await claimDirect(
    db,
    input,
    false,
    undefined,
    undefined,
    consumer.firstBind,
    consumer.signedStages,
  );
  return "claimed" in admission ? runDirect(db, admission.claimed, consumer) : admission.outcome;
}

const installationKey = (input: InstallationInput) =>
  and(
    eq(receipts.scope, "installation"),
    eq(receipts.installationId, input.installationId),
    eq(receipts.deliveryId, input.deliveryId),
  );

/** Serialize first binding without taking the parent row before any remote owner locks. */
async function claimFanout(
  db: AppDb,
  input: InstallationInput,
  candidates: InitialTargets,
  firstBind?: RemoteHookConsumer["firstBind"],
): Promise<Admission> {
  return db.transaction(async (tx) => {
    const { deliveryId, ...envelope } = input;
    const { installationId, ...deliveryEnvelope } = envelope;
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["remote-hook-installation-v1", envelope.installationId, deliveryId])}, 0))`,
    );
    const [seen] = await tx.select().from(receipts).where(installationKey(input));
    if (seen) {
      checkEnvelope(seen, envelope.event, envelope.bodySha256);
      await journaled(tx);
    }
    // Installation receipts already identify this exact provider delivery, even
    // without an attached fanout envelope or original remote designation.
    if (seen?.status === "done") return { outcome: doneOutcome(seen) };
    if (seen) {
      const [row] = await tx.select().from(receipts).where(eq(receipts.id, seen.id)).for("update");
      if (row) return claimBoundFanout(tx, row, input, false);
    }

    const initial = typeof candidates === "function" ? await candidates(tx) : candidates;
    const parsed = initial.map((target) => remoteHookRetryEnvelopeSchema.parse(target));
    const accountId = parsed[0]?.target.accountId;
    const integrationId =
      parsed[0]?.source.kind === "installation" ? parsed[0].source.integrationId : null;
    const byRemote = new Map<string, RemoteHookRetryEnvelope>();
    for (const candidate of parsed) {
      if (
        candidate.source.kind !== "installation" ||
        candidate.source.installationId !== installationId ||
        candidate.target.accountId !== accountId ||
        candidate.source.integrationId !== integrationId ||
        candidate.event !== envelope.event ||
        candidate.bodySha256 !== envelope.bodySha256 ||
        candidate.deliveryId !== deliveryId ||
        candidate.target.provider !== "github" ||
        byRemote.has(candidate.target.remoteId)
      )
        throw new WebhookDeliveryConflictError();
      byRemote.set(candidate.target.remoteId, candidate);
    }

    const rows: (typeof targets.$inferInsert)[] = [];
    const bindings: RemoteHookAdmittedDelivery[] = [];
    if (accountId && (await lockCoverage(tx, accountId))) {
      const ordered = [...byRemote.values()].sort(
        (a, b) =>
          a.target.projectId.localeCompare(b.target.projectId) ||
          a.target.remoteId.localeCompare(b.target.remoteId),
      );
      for (const entry of ordered) {
        if (entry.source.kind !== "installation") continue;
        const source = { ...entry.source, forgeRouting: undefined };
        const accepted = await validateSource(
          tx,
          { ...deliveryEnvelope, deliveryId, target: entry.target, source },
          await lockRemoteOwner(tx, entry.target),
        );
        if (accepted?.input.source.kind !== "installation") continue;
        bindings.push(accepted);
        rows.push({
          receiptId: "",
          installationId,
          accountId,
          projectId: entry.target.projectId,
          remoteId: entry.target.remoteId,
          target: entry.target,
          source,
          sourceWitness: accepted.input.source,
        });
      }
    }

    let [row] = await tx.select().from(receipts).where(installationKey(input)).for("update");
    const now = await receiptClock(tx);
    if (row) {
      checkEnvelope(row, envelope.event, envelope.bodySha256);
      await journaled(tx);
      return claimBoundFanout(tx, row, input, false);
    }
    for (const [index, binding] of bindings.entries()) {
      const target = rows[index];
      if (target)
        target.source = { ...target.source, forgeRouting: await firstBind?.(tx, binding) };
    }
    [row] = await tx
      .insert(receipts)
      .values({
        id: ulid(),
        scope: "installation",
        installationId,
        deliveryId,
        event: envelope.event,
        action: envelope.action,
        bodySha256: envelope.bodySha256,
        installationFanout: envelope,
        status: "failed",
        createdAt: now,
        updatedAt: now,
      })
      .returning();
    if (!row) throw new Error("Installation receipt was not recorded");
    if (rows.length)
      await tx.insert(targets).values(rows.map((item) => ({ ...item, receiptId: row.id })));
    const unobserved =
      envelope.event === "push" &&
      typeof envelope.payload.ref === "string" &&
      envelope.payload.ref.startsWith("refs/tags/") &&
      rows.length === 0;
    // A locked installation with no candidates can already have resolved
    // this slot in discovery. Otherwise the verified body is the only scope.
    if (!unobserved) await journaled(tx);
    else if (parsed[0]) await journaled(tx, tagRepoKey(parsed[0].target));
    else {
      const repository = authenticatedWebhookRepository("github", envelope.payload);
      await journaled(
        tx,
        repository
          ? {
              unbound: unboundTagKey({
                provider: "github",
                origin: repository.origin,
                forgeRepoId: repository.id,
              }),
            }
          : true,
      );
    }
    return { claimed: await claimReceipt(tx, row, now) };
  });
}

async function claimBoundFanout(
  tx: Tx,
  row: Receipt,
  input: InstallationInput,
  scheduled: boolean,
  at?: Date,
): Promise<Admission> {
  checkEnvelope(row, input.event, input.bodySha256);
  if (row.status === "done") return { outcome: doneOutcome(row) };
  const now = await receiptClock(tx, at);
  if (!claimAvailable(row, now, scheduled)) return { outcome: "in_progress" };
  if (!row.installationFanout) {
    // An unfinished legacy parent has no durable target set. Never rediscover one on resend.
    await finish(tx, row.id, null, now, missingInstallationSnapshot);
    return { outcome: "rejected" };
  }
  return { claimed: await claimReceipt(tx, row, now) };
}

async function expireFanoutClaim(db: AppDb, claim: Claim, at?: Date) {
  return db.transaction(async (tx) => {
    const pending = await tx
      .select({ target: targets.target })
      .from(targets)
      .where(and(eq(targets.receiptId, claim.receipt.id), isNull(targets.outcome)))
      .orderBy(asc(targets.accountId), asc(targets.projectId), asc(targets.remoteId));
    for (const { target } of pending)
      await lockRemoteOwner(tx, remoteHookTargetSchema.parse(target));
    const now = await receiptClock(tx, at);
    const row = await lockClaim(tx, claim, at);
    if (!row) return "in_progress";
    await tx
      .update(targets)
      .set({
        outcome: "exhausted",
        claimToken: null,
        claimUntil: null,
        completedAt: now,
        updatedAt: now,
      })
      .where(and(eq(targets.receiptId, row.id), isNull(targets.outcome)));
    await finish(tx, row.id, "exhausted", now);
    return "rejected";
  });
}

async function runFanout(
  db: AppDb,
  claim: Claim,
  consumer: RemoteHookConsumer,
  at?: Date,
): Promise<RemoteHookAdmissionOutcome> {
  const { installationId, ...envelope } = remoteHookInstallationEnvelopeSchema.parse(
    claim.receipt.installationFanout,
  );
  if (installationId !== claim.receipt.installationId) throw new WebhookDeliveryConflictError();
  const clock = await receiptClock(db, at);
  if (exhausted(claim.receipt, clock)) return expireFanoutClaim(db, claim, at);
  const pending = await db
    .select()
    .from(targets)
    .where(and(eq(targets.receiptId, claim.receipt.id), isNull(targets.outcome)))
    .orderBy(asc(targets.remoteId));
  let failure: Error | null = null;
  for (const item of pending) {
    const target = remoteHookTargetSchema.parse(item.target);
    try {
      await db.transaction(async (tx) => {
        if (!(await lockCoverage(tx, target.accountId))) return;
        const owner = await lockRemoteOwner(tx, target);
        if (!owner || owner.projectDeleting) return;
        const now = await receiptClock(tx, at);
        if (!(await lockClaim(tx, claim, at))) return;
        const key = and(eq(targets.receiptId, item.receiptId), pendingTarget(target));
        const [live] = await tx.select().from(targets).where(key).for("update");
        if (!live || (live.claimUntil && live.claimUntil > now)) return;
        const source = remoteHookInstallationSourceSchema.parse(live.source);
        const input = {
          ...envelope,
          deliveryId: claim.receipt.deliveryId,
          target,
          source,
          forgeRouting: source.forgeRouting,
        };
        const accepted =
          consumer.firstBind && !source.forgeRouting
            ? null
            : await validateSource(tx, input, owner);
        const outcome = accepted ? await consumer(tx, accepted) : "rejected";
        await tx
          .update(targets)
          .set({
            outcome,
            completedAt: now,
            updatedAt: now,
            claimToken: null,
            claimUntil: null,
            ...(accepted?.input.source.kind === "installation"
              ? { sourceWitness: { ...accepted.input.source, forgeRouting: undefined } }
              : {}),
          })
          .where(key);
      });
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error("Remote target admission failed");
      await db.transaction(async (tx) => {
        if (!(await lockCoverage(tx, target.accountId))) return;
        const owner = await lockRemoteOwner(tx, target);
        if (owner?.remote.state !== "attached" || owner.projectDeleting) return;
        const now = await receiptClock(tx, at);
        if (!(await lockClaim(tx, claim, at))) return;
        const retry = retryAfterFailure(
          { attempts: item.retryAttempts, firstFailedAt: item.retryFirstFailedAt },
          now,
        );
        await tx
          .update(targets)
          .set({
            retryAttempts: retry.attempts,
            retryFirstFailedAt: retry.firstFailedAt,
            retryNotBefore: retry.notBefore,
            retryLastError: "remote_ingest_failed",
            updatedAt: now,
          })
          .where(and(eq(targets.receiptId, item.receiptId), pendingTarget(target)));
      });
    }
  }
  const outcome = await db.transaction(async (tx) => {
    const now = await receiptClock(tx, at);
    const row = await lockClaim(tx, claim, at);
    if (!row) return "in_progress";
    const [progress] = await tx
      .select({
        pending: sql<boolean>`coalesce(bool_or(${targets.outcome} IS NULL), false)`,
        admitted: sql<boolean>`coalesce(bool_or(${targets.outcome} = 'admitted'), false)`,
        duplicate: sql<boolean>`coalesce(bool_or(${targets.outcome} = 'duplicate'), false)`,
      })
      .from(targets)
      .where(eq(targets.receiptId, row.id));
    if (progress?.pending) {
      await fail(tx, claim, at);
      return "in_progress";
    }
    const result = progress?.admitted ? "admitted" : progress?.duplicate ? "duplicate" : "rejected";
    await finish(tx, row.id, result, now);
    return result;
  });
  if (failure) throw failure;
  return outcome;
}

async function fanout(
  db: AppDb,
  value: InstallationInput,
  candidates: InitialTargets,
  consumer: RemoteHookConsumer,
): Promise<RemoteHookAdmissionOutcome> {
  const { deliveryId, ...fields } = value;
  if (!deliveryId || deliveryId.length > 1024) throw new WebhookDeliveryConflictError();
  const input = { ...remoteHookInstallationEnvelopeSchema.parse(fields), deliveryId };
  const admission = await claimFanout(db, input, candidates, consumer.firstBind);
  return "claimed" in admission ? runFanout(db, admission.claimed, consumer) : admission.outcome;
}

/** @public No provider log refetch or rediscovery. Stale candidates cannot acquire a live claim. */
export async function recoverRemoteHookDeliveries(
  db: AppDb,
  consumer: RemoteHookConsumer,
  options: { limit?: number; now?: Date } = {},
) {
  const now = await receiptClock(db, options.now);
  const due = await db
    .select()
    .from(receipts)
    .where(
      and(
        ownedReceipt,
        ne(receipts.status, "done"),
        or(isNull(receipts.nextAttemptAt), sql`${receipts.nextAttemptAt} <= ${now}`),
        or(isNull(receipts.leaseUntil), sql`${receipts.leaseUntil} <= ${now}`),
        or(isNull(receipts.recoveryClaimUntil), sql`${receipts.recoveryClaimUntil} <= ${now}`),
      ),
    )
    .orderBy(asc(receipts.updatedAt), asc(receipts.id))
    .limit(options.limit ?? 20);
  let retried = 0;
  let failed = 0;
  for (const row of due) {
    try {
      if (row.scope === "remote") {
        const input = remoteHookRetryEnvelopeSchema.parse(row.remoteRetry);
        const admission = await claimDirect(db, input, true, options.now, row.id);
        if ("claimed" in admission) {
          retried++;
          await runDirect(db, admission.claimed, consumer, options.now);
        }
      } else {
        const envelope = remoteHookInstallationEnvelopeSchema.parse(row.installationFanout);
        const admission = await db.transaction(async (tx): Promise<Admission> => {
          const [current] = await tx
            .select()
            .from(receipts)
            .where(eq(receipts.id, row.id))
            .for("update");
          return current?.installationFanout
            ? claimBoundFanout(
                tx,
                current,
                { ...envelope, deliveryId: row.deliveryId },
                true,
                options.now,
              )
            : { outcome: "rejected" };
        });
        if ("claimed" in admission) {
          retried++;
          await runFanout(db, admission.claimed, consumer, options.now);
        }
      }
    } catch {
      // Retry metadata, not request payload or exception text, is the durable diagnostic.
      failed++;
    }
  }
  return { retried, failed };
}

/** @public Retain the parent and every initial target through recovery and terminal retention. */
export async function expireRemoteHookDeliveries(
  db: AppDb,
  options: { limit?: number; now?: Date } = {},
) {
  return db.transaction(async (tx) => {
    const now = await receiptClock(tx, options.now);
    const cutoff = new Date(now.getTime() - 23 * 60 * 60 * 1000);
    const rows = await tx
      .select({ id: receipts.id })
      .from(receipts)
      .where(
        and(
          ownedReceipt,
          eq(receipts.status, "done"),
          isNull(receipts.claimToken),
          isNull(receipts.recoveryClaimToken),
          sql`${receipts.completedAt} <= ${cutoff}`,
          // Before transfer only the exact signed journal proves a legacy observation.
          sql`not exists(select from integration_inbox i
            where i.connection_key=${FORGE_STAGED_FACT_CONNECTION_KEY}
            and i.event_type in ('github.tag.state','gitlab.tag.state')
            and i.access_target#>>'{frozen,version}'='1'
            and i.access_target#>'{frozen,legacy}' is null
            and ((webhook_deliveries.scope='remote'
              and i.access_target#>'{frozen,target}'=remote_retry->'target'
              and i.access_target#>>'{frozen,source,installedGeneration}'=remote_retry#>>'{source,installedGeneration}'
              and 'refs/tags/' || (i.payload->>'tag')=remote_retry#>>'{payload,ref}')
             or (webhook_deliveries.scope='installation' and exists(
              select from webhook_installation_targets t where t.receipt_id=webhook_deliveries.id
              and t.target=i.access_target#>'{frozen,target}'
              and 'refs/tags/' || (i.payload->>'tag')=installation_fanout#>>'{payload,ref}'))))`,
          sql`NOT EXISTS (SELECT 1 FROM webhook_installation_targets t WHERE t.receipt_id = webhook_deliveries.id AND t.outcome IS NULL)`,
        ),
      )
      .orderBy(asc(receipts.completedAt), asc(receipts.id))
      .limit(options.limit ?? 100)
      .for("update", { skipLocked: true });
    for (const row of rows) await tx.delete(receipts).where(eq(receipts.id, row.id));
    return rows.length;
  });
}

/** The settings/deletion caller retains its remote owner lock through its state transition. */
export async function hasPending(tx: Tx, ref: RemoteRef) {
  if (!(await lockRemoteOwner(tx, ref))) return false;
  const [direct] = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        eq(receipts.remoteId, ref.remoteId),
        eq(receipts.projectId, ref.projectId),
        ne(receipts.status, "done"),
      ),
    )
    .limit(1);
  if (direct) return true;
  const [native] = await tx
    .select({ id: targets.receiptId })
    .from(targets)
    .where(pendingTarget(ref))
    .limit(1);
  return native !== undefined;
}

/** Destination cancellation owns routes, not the source envelope or its fact stage.
 * Both replay paths read the locked snapshot before admitting any occurrence. */
export async function cancelDestinationRoutes(tx: Tx, accountId: string, projectId: string) {
  const routedToProject = (envelope: ReturnType<typeof sql>) => sql`exists (
    select from jsonb_array_elements(${envelope}#>'{forgeRouting,occurrences}') occurrence
    where coalesce(occurrence#>>'{routing,owner,projectId}', occurrence#>>'{routing,createProjectId}')=${projectId})`;
  const trim = (snapshot: NonNullable<RemoteHookRetryEnvelope["forgeRouting"]>) => {
    const occurrences = snapshot.occurrences.filter(
      ({ routing }) => (routing.owner?.projectId ?? routing.createProjectId) !== projectId,
    );
    return occurrences.length === snapshot.occurrences.length ? null : { ...snapshot, occurrences };
  };
  const direct = await tx
    .select()
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        ne(receipts.status, "done"),
        ne(receipts.projectId, projectId),
        sql`${receipts.remoteRetry}#>>'{target,accountId}'=${accountId} and ${routedToProject(sql`${receipts.remoteRetry}`)}`,
      ),
    )
    .orderBy(receipts.id)
    .for("update", { noWait: true });
  for (const row of direct) {
    if (!row.remoteRetry?.forgeRouting) continue;
    const forgeRouting = trim(row.remoteRetry.forgeRouting);
    if (forgeRouting)
      await tx
        .update(receipts)
        .set({ remoteRetry: { ...row.remoteRetry, forgeRouting } })
        .where(eq(receipts.id, row.id));
  }
  const native = await tx
    .select()
    .from(targets)
    .where(
      and(
        eq(targets.accountId, accountId),
        ne(targets.projectId, projectId),
        isNull(targets.outcome),
        routedToProject(sql`${targets.source}`),
      ),
    )
    .orderBy(targets.receiptId, targets.remoteId)
    .for("update", { noWait: true });
  for (const row of native) {
    if (!row.source.forgeRouting) continue;
    const forgeRouting = trim(row.source.forgeRouting);
    if (forgeRouting)
      await tx
        .update(targets)
        .set({ source: { ...row.source, forgeRouting } })
        .where(and(eq(targets.receiptId, row.receiptId), eq(targets.remoteId, row.remoteId)));
  }
}

/** Call with account deletion authority already held, before the owning project cascades. */
export async function cancelForDeletion(tx: Tx, ref: RemoteRef) {
  const owner = await lockRemoteOwner(tx, ref);
  if (!owner) return;
  const [account] = await tx
    .select({ deletion: accounts.deletionStartedAt })
    .from(accounts)
    .where(eq(accounts.id, ref.accountId));
  if (!owner.projectDeleting && !account?.deletion)
    throw new Error("Remote delivery cancellation requires deletion authority");
  const now = await receiptClock(tx);
  // Admission and replay both hold the same remote row. Clearing the claim changes
  // its authority before any old owner can run or re-enqueue a failed admission.
  const direct = await tx
    .select({ id: receipts.id })
    .from(receipts)
    .where(
      and(
        eq(receipts.scope, "remote"),
        eq(receipts.projectId, ref.projectId),
        eq(receipts.remoteId, ref.remoteId),
        ne(receipts.status, "done"),
      ),
    )
    .for("update");
  for (const { id } of direct) await finish(tx, id, "deletion_cancelled", now);
  await tx
    .update(targets)
    .set({
      outcome: "deletion_cancelled",
      completedAt: now,
      updatedAt: now,
      claimToken: null,
      claimUntil: null,
    })
    .where(pendingTarget(ref));
}

/** @public Post-cutover transport. Consumers must use the supplied transaction and exact remote. */
export const remoteHookDelivery = {
  ingest,
  fanout,
  hasPending,
  cancelForDeletion,
} satisfies RemoteHookDeliveryApi & {
  fanout: typeof fanout;
  hasPending: typeof hasPending;
  cancelForDeletion: typeof cancelForDeletion;
};
