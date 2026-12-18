import { claimRuntimeAdmissionRow } from "@/server/runtime/runtime-row-lock";
import { clearedToolchainsInstall } from "@/server/runtime/toolchains-install-status";
import { sendConfigureToolchains } from "@/server/runtime/toolchains-sync";
import { lockAccountKeyGenerations, persistRuntimeStoreReport } from "@/server/kbs/account-custody";
import { armAccountKeyReseal } from "@/server/kbs/account-key-reseal-demand";
import { withRuntimeFencedFrameRetry } from "../fenced-frame-retry";
import { verifyTrusteeAdmission, sameTrusteeIdentity } from "@/server/kbs/trustee-verifier";
import { sealTrusteePop } from "@/server/kbs/trustee-pop";
import { withAdmissionTransaction } from "../admission-db";
import { serverEnv } from "@/env/server";
import { lockRuntimeAuthorityGates } from "../authority-gate";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { ADMISSION_POP_INFO, decodeBase64Url } from "@/lib/sealed-secret";
import { RuntimeAlreadyConnectedError, StaleAdmissionError } from "@/server/kbs/admission-errors";
import { errors as joseErrors } from "jose";
import { sealBytes } from "@/server/kbs/hpke-node";
import {
  apiKeyHashDigest,
  verifyAdmissionToken,
  type AdmissionTokenClaims,
} from "@/server/kbs/admission-token";
import { runtimeKeySetDigest } from "@/server/kbs/runtime-key-set";
import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import {
  logAdmissionError,
  isRuntimeSessionMarkedReady,
  markRuntimeReady,
  markRuntimeDraining,
  markRuntimeUnready,
  type RuntimeSignalContext,
  type PendingAdmission,
} from "@/server/runtime/connection";
import { dbNow } from "@/server/db/sql-clock";
import { requestDispatch } from "@/server/scheduler/wakeups";
import {
  isRuntimeAsleep,
  statusAfterConnectionLossSql,
  type AsleepRuntimeStatus,
} from "@/server/runtime/presence";
import { getDb } from "@/server/db/client";
import { accounts, projects, roles, runtimes, runtimeStateStreamCursors } from "@/server/db/schema";
import type { AgentConfig, RuntimeAdapterEntry } from "@/server/db/json-types";
import type { RuntimeAdapterType } from "@/lib/adapter-types";
import { recordRejection } from "@/server/tracing";
import type { Span } from "@opentelemetry/api";
import { publishForRuntime, publishRoleChanged } from "@/server/engine/user-signals";
import {
  sessionAuthority,
  SessionSupersededError,
  type AppDbOrTx,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import {
  RUNTIME_PROTOCOL_VERSION,
  type AdmissionProofMessage,
  type RuntimeSignal,
  RUNTIME_ALREADY_CONNECTED_CLOSE_CODE,
} from "@/server/runtime/protocol";
import {
  allocateRuntimeConnectionSeq,
  runtimeTakeoverAllowed,
} from "@/server/runtime/connection-lease";

/**
 * adapter id → model id → set of that model's supported reasoning-effort
 * levels (empty set = the model has no effort setting). Model ids are the
 * map's keys, so adapter+model availability is still a plain two-level `has`.
 */
export type AvailableAdapterMap = Map<string, Map<string, Set<string>>>;

/** Build the adapter→model→efforts availability map from one or more runtimes' `availableAdapters` snapshots. */
export function buildAvailableAdapterMap(
  entries: readonly (readonly RuntimeAdapterEntry[])[],
): AvailableAdapterMap {
  const available: AvailableAdapterMap = new Map();
  for (const list of entries) {
    for (const a of list) {
      const models = available.get(a.id) ?? new Map<string, Set<string>>();
      for (const m of a.models) {
        const efforts = models.get(m.id) ?? new Set<string>();
        for (const e of m.efforts ?? []) efforts.add(e);
        models.set(m.id, efforts);
      }
      available.set(a.id, models);
    }
  }
  return available;
}

/** Whether `agent`'s adapter+model both appear in `available` (effort is not considered — see `isEffortAvailable`). */
export function isAgentConfigAvailable(
  agent: AgentConfig,
  available: AvailableAdapterMap,
): boolean {
  return available.get(agent.type)?.has(agent.model) ?? false;
}

/**
 * Whether `agent.effort` (if set) is within its model's supported efforts.
 * An absent effort is always "available" — there's nothing to validate, the
 * adapter's own default wins. Callers should check `isAgentConfigAvailable`
 * separately; this doesn't re-validate adapter/model presence.
 */
export function isEffortAvailable(agent: AgentConfig, available: AvailableAdapterMap): boolean {
  if (!agent.effort) return true;
  return available.get(agent.type)?.get(agent.model)?.has(agent.effort) ?? false;
}

/**
 * After a runtime connects, ensure every role's agent config references an
 * adapter+model that is actually available across connected runtimes.
 *
 * Scoped to the accounts reachable from the runtime's owner:
 * - account-owned runtime → that account
 * - user-owned runtime → its account pin while the owner remains a member
 */
async function reconcileRoleAdapters(
  db: ReturnType<typeof getDb>,
  runtimeId: string,
  authority?: SessionAuthority,
): Promise<void> {
  const [runtime] = await db
    .select({ accountId: runtimes.accountId })
    .from(runtimes)
    .where(eq(runtimes.id, runtimeId))
    .limit(1);
  if (!runtime) return;
  const connectedRts = await db
    .select({ availableAdapters: runtimes.availableAdapters })
    .from(runtimes)
    .where(and(eq(runtimes.status, "connected"), eq(runtimes.accountId, runtime.accountId)));

  const available = buildAvailableAdapterMap(connectedRts.map((crt) => crt.availableAdapters));

  const firstEntry = [...available.entries()][0];
  if (!firstEntry) return;
  const [fallbackType, fallbackModels] = firstEntry;
  const fallbackModel = [...fallbackModels.keys()][0];
  if (!fallbackModel) return;

  // Find all roles in projects belonging to the runtime account.
  const projectRows = await db
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.accountId, runtime.accountId));
  const projectIds = projectRows.map((p) => p.id);
  if (projectIds.length === 0) return;

  const roleRows = await db
    .select({ id: roles.id, projectId: roles.projectId, agent: roles.agent })
    .from(roles)
    .where(or(...projectIds.map((pid) => eq(roles.projectId, pid))));

  for (const role of roleRows) {
    if (isAgentConfigAvailable(role.agent, available)) {
      // Adapter+model are still valid. An effort that's no longer in this
      // model's supported list is dropped in place — adapter+model untouched.
      if (role.agent.effort && !isEffortAvailable(role.agent, available)) {
        const update = async (writer: AppDbOrTx) => {
          await writer
            .update(roles)
            .set({ agent: { type: role.agent.type, model: role.agent.model } })
            .where(eq(roles.id, role.id));
        };
        if (authority) {
          const applied = await authority.runFenced(db, async (tx) => {
            await update(tx);
            return true;
          });
          if (applied === undefined) return;
        } else {
          await update(db);
        }
        await publishRoleChanged(db, role.projectId);
      }
      continue;
    }
    // Try to keep the adapter if it exists, just fix the model. The old
    // effort (if any) was validated against the old model — it doesn't carry
    // over to a different model, so it's dropped here too (new `agent` value
    // simply omits it).
    let newType: RuntimeAdapterType = role.agent.type;
    let newModel = role.agent.model;
    const adapterModels = available.get(role.agent.type);
    if (!adapterModels) {
      // Adapter not available at all — use fallback.
      newType = fallbackType as RuntimeAdapterType;
      newModel = fallbackModel;
    } else {
      // Adapter available but model isn't — use first available model.
      newModel = [...adapterModels.keys()][0] ?? fallbackModel;
    }
    const update = async (writer: AppDbOrTx) => {
      await writer
        .update(roles)
        .set({ agent: { type: newType, model: newModel } })
        .where(eq(roles.id, role.id));
    };
    if (authority) {
      const applied = await authority.runFenced(db, async (tx) => {
        await update(tx);
        return true;
      });
      if (applied === undefined) return;
    } else {
      await update(db);
    }
    await publishRoleChanged(db, role.projectId);
  }
}

async function rollbackAbandonedTakeover(
  db: ReturnType<typeof getDb>,
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
  /** The asleep status the takeover overwrote; a runtime that never installed gets it back. */
  restoreAsleep: AsleepRuntimeStatus | null,
): Promise<void> {
  const authority = sessionAuthority(runtimeId, connectionId, activeConnectionSeq);
  const rolledBack = await withRuntimeFencedFrameRetry(() =>
    db.transaction(async (tx) => {
      await lockRuntimeAuthorityGates(tx, [runtimeId], "update");
      await authority.assertHeld(tx);
      return tx
        .update(runtimes)
        .set({
          status: restoreAsleep ?? statusAfterConnectionLossSql(),
          activeConnectionId: null,
          // activeConnectionSeq is a monotonic high-water mark. Do not reset it:
          // a delayed stale handshake must not be able to win a later takeover.
          // connectedAt is likewise intentionally retained for the first-ever gate.
        })
        .where(
          and(
            eq(runtimes.id, runtimeId),
            eq(runtimes.activeConnectionId, connectionId),
            eq(runtimes.activeConnectionSeq, activeConnectionSeq),
          ),
        )
        .returning();
    }),
  ).catch((error: Error) => {
    if (error instanceof SessionSupersededError) return undefined;
    throw error;
  });

  if (rolledBack && rolledBack.length > 0) {
    console.warn(
      `[runtime-ws] Rolled back abandoned handshake takeover for runtime ${runtimeId}: connection ${connectionId}, sequence ${String(activeConnectionSeq)}`,
    );
  } else {
    console.debug(
      `[runtime-ws] Abandoned handshake takeover for runtime ${runtimeId} was already superseded: connection ${connectionId}, sequence ${String(activeConnectionSeq)}`,
    );
  }
}

/** Verify token-bound admission and stage a proof challenge without installing socket authority. */
export async function handleHandshakeSignal(
  db: ReturnType<typeof getDb>,
  signal: Extract<RuntimeSignal, { type: "Handshake" }>,
  ctx: RuntimeSignalContext,
  span: Span,
): Promise<void> {
  span.setAttribute("handshake.runtime_id", signal.runtimeId);
  const pop = Uint8Array.from(randomBytes(32));
  let staged = false;
  let admissionToken = "";
  try {
    const preparation = await withAdmissionTransaction(db, ctx, async (tx) => {
      await lockRuntimeAuthorityGates(tx, [signal.runtimeId], "update", { noWait: true });
      const runtime = await claimRuntimeAdmissionRow(tx, signal.runtimeId);
      if (!runtime) {
        // Legacy credentials request readmission even when their runtime has been retired.
        if (signal.admission.kind === "local") {
          try {
            await verifyAdmissionToken(signal.admission.admissionToken);
          } catch (error) {
            if (error instanceof StaleAdmissionError) throw error;
          }
        }
        ctx.rejectCredentials?.();
        throw new AdmissionFailedError();
      }
      if (ctx.isSocketValid?.() === false) throw new AdmissionFailedError();
      const admission = signal.admission;
      let credential:
        | { mode: "local"; apiKeyHash: string }
        | { mode: "trustee"; identity: Awaited<ReturnType<typeof verifyTrusteeAdmission>> };
      const { accountId } = runtime;
      const fingerprint = await runtimeKeySetDigest(tx, signal.runtimeId);
      if (fingerprint === null) throw new StaleAdmissionError();
      if (admission.kind === "trustee") {
        const identity = await verifyTrusteeAdmission(
          tx,
          runtime.id,
          admission.admissionToken,
          admission.teePublicKey,
        );
        credential = { mode: "trustee", identity };
      } else {
        const [account] = await tx
          .select({ url: accounts.kbsUrl })
          .from(accounts)
          .where(eq(accounts.id, accountId));
        if (account?.url) throw new StaleAdmissionError();
        let claims: AdmissionTokenClaims;
        try {
          claims = await verifyAdmissionToken(admission.admissionToken);
        } catch (error) {
          if (!(error instanceof joseErrors.JWTExpired || error instanceof StaleAdmissionError))
            ctx.rejectCredentials?.();
          throw new StaleAdmissionError();
        }
        if (
          claims.runtime_id !== signal.runtimeId ||
          claims.cnf.x25519 !== admission.runtimePublicKey
        )
          throw new AdmissionFailedError();
        if (
          claims.akh !== apiKeyHashDigest(runtime.apiKeyHash) ||
          claims.account_id !== accountId ||
          claims.fp !== fingerprint
        )
          throw new StaleAdmissionError();
        credential = { mode: "local", apiKeyHash: runtime.apiKeyHash };
      }
      const [stage] = await tx
        .update(runtimes)
        .set({ admissionOrdinal: sql<number>`${runtimes.admissionOrdinal} + 1` })
        .where(and(eq(runtimes.id, signal.runtimeId), runtimeTakeoverAllowed(signal.instanceId)))
        .returning({ ordinal: runtimes.admissionOrdinal });
      if (!stage) return null;
      return {
        admissionOrdinal: stage.ordinal,
        accountId,
        fingerprint,
        credential,
      };
    });
    if (!preparation) {
      recordRejection(span, "runtime_already_connected");
      ctx.ws.close(RUNTIME_ALREADY_CONNECTED_CLOSE_CODE, "runtime already connected");
      return;
    }
    admissionToken = signal.admission.admissionToken;
    const challenge =
      signal.admission.kind === "trustee"
        ? { popChallengeJwe: sealTrusteePop(signal.admission.teePublicKey, pop) }
        : {
            popChallenge: await sealBytes(
              signal.admission.runtimePublicKey,
              pop,
              ADMISSION_POP_INFO,
              signal.connectionId,
            ),
          };
    const pending: PendingAdmission = {
      ...preparation.credential,
      handshake: signal,
      admissionOrdinal: preparation.admissionOrdinal,
      accountId: preparation.accountId,
      fingerprint: preparation.fingerprint,
      admissionToken,
      pop,
    };
    staged =
      ctx.stageAdmission?.(pending, {
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "handshakeAck",
        maxAgentFileBytes: serverEnv().UNC_MAX_AGENT_FILE_BYTES,
        connectionId: signal.connectionId,
        ...challenge,
      }) ?? false;
    if (!staged) ctx.ws.close(1008, "admission_failed");
  } catch (error) {
    if (error instanceof Error) {
      logAdmissionError(error, [
        signal.admission.admissionToken,
        signal.admission.kind === "local"
          ? signal.admission.runtimePublicKey
          : JSON.stringify(signal.admission.teePublicKey),
        Buffer.from(pop).toString("base64url"),
      ]);
    } else {
      console.warn("[runtime-ws] Admission failed with a non-Error exception");
    }
    recordRejection(span, "admission_failed");
    ctx.ws.close(
      error instanceof StaleAdmissionError ? 4001 : 1008,
      error instanceof StaleAdmissionError ? "readmit" : "admission_failed",
    );
  } finally {
    if (!staged) pop.fill(0);
  }
}

class AdmissionFailedError extends Error {
  constructor() {
    super("admission_failed");
    this.name = "AdmissionFailedError";
  }
}

/** Proof processing is transport-only. It has no signal receipt or event row. */
export async function handleAdmissionProof(
  db: ReturnType<typeof getDb>,
  proof: AdmissionProofMessage,
  pending: PendingAdmission,
  ctx: RuntimeSignalContext,
): Promise<void> {
  const signal = pending.handshake;
  const takeover = await withAdmissionTransaction(db, ctx, async (tx) => {
    // Serialize the proof with runtime deletion and connection takeover.
    await lockRuntimeAuthorityGates(tx, [signal.runtimeId], "update", { noWait: true });
    const runtime = await claimRuntimeAdmissionRow(tx, signal.runtimeId);
    if (
      !runtime ||
      runtime.admissionOrdinal !== pending.admissionOrdinal ||
      ctx.isSocketValid?.() === false ||
      proof.connectionId !== signal.connectionId ||
      proof.admissionToken !== pending.admissionToken
    )
      throw new AdmissionFailedError();
    const { accountId } = runtime;
    if (pending.mode === "trustee") {
      const identity = await verifyTrusteeAdmission(
        tx,
        runtime.id,
        proof.admissionToken,
        pending.identity.teePublicKey,
      );
      if (!sameTrusteeIdentity(pending.identity, identity)) throw new StaleAdmissionError();
    } else {
      if (signal.admission.kind !== "local") throw new AdmissionFailedError();
      if (runtime.apiKeyHash !== pending.apiKeyHash) throw new StaleAdmissionError();
      let claims: AdmissionTokenClaims;
      try {
        claims = await verifyAdmissionToken(proof.admissionToken);
      } catch (error) {
        if (!(error instanceof joseErrors.JWTExpired || error instanceof StaleAdmissionError))
          ctx.rejectCredentials?.();
        throw new StaleAdmissionError();
      }
      if (
        claims.runtime_id !== signal.runtimeId ||
        claims.cnf.x25519 !== signal.admission.runtimePublicKey ||
        claims.account_id !== pending.accountId
      )
        throw new AdmissionFailedError();
      const [account] = await tx
        .select({ url: accounts.kbsUrl })
        .from(accounts)
        .where(eq(accounts.id, accountId));
      if (
        account?.url ||
        claims.akh !== apiKeyHashDigest(runtime.apiKeyHash) ||
        claims.account_id !== accountId
      )
        throw new StaleAdmissionError();
    }
    const actualPop = decodeBase64Url(proof.pop);
    try {
      if (actualPop.length !== pending.pop.length || !timingSafeEqual(actualPop, pending.pop))
        throw new AdmissionFailedError();
    } finally {
      actualPop.fill(0);
    }
    await lockAccountKeyGenerations(tx, accountId, "update");
    if (
      accountId !== pending.accountId ||
      (await runtimeKeySetDigest(tx, signal.runtimeId)) !== pending.fingerprint
    )
      throw new StaleAdmissionError();
    const everConnected = await tx
      .select({ id: runtimes.id })
      .from(runtimes)
      .where(isNotNull(runtimes.connectedAt))
      .limit(1);
    if (ctx.isSocketValid?.() === false) throw new AdmissionFailedError();
    const activeConnectionSeq = await allocateRuntimeConnectionSeq(
      tx,
      signal.runtimeId,
      signal.instanceId,
    );
    if (activeConnectionSeq === null) throw new RuntimeAlreadyConnectedError();
    // Read under the row lock the sequence allocation holds.
    const [prior] = await tx
      .select({
        status: runtimes.status,
        activeInstanceId: runtimes.activeInstanceId,
        toolchainsInstanceId: runtimes.toolchainsInstanceId,
      })
      .from(runtimes)
      .where(eq(runtimes.id, signal.runtimeId));
    const takeoverRows = await tx
      .update(runtimes)
      .set({
        status: "connected",
        activeConnectionId: signal.connectionId,
        activeInstanceId: signal.instanceId ?? null,
        ...((prior?.activeInstanceId ?? prior?.toolchainsInstanceId ?? null) !==
        (signal.instanceId ?? null)
          ? clearedToolchainsInstall
          : {}),
        ...(signal.draining && signal.instanceId !== undefined
          ? { drainingInstanceId: signal.instanceId }
          : {}),
        connectionLeaseAt: sql`date_trunc('milliseconds', now())`,
        connectedAt: new Date(),
        availableAdapters: signal.availableAdapters,
        capabilities: [...(signal.capabilities ?? [])],
        cpuCores: signal.capacity?.cpuCores ?? null,
        totalRamBytes: signal.capacity?.totalRamBytes ?? null,
      })
      .where(
        and(
          eq(runtimes.id, signal.runtimeId),
          eq(runtimes.activeConnectionSeq, activeConnectionSeq),
        ),
      )
      .returning({ id: runtimes.id });
    if (takeoverRows.length === 0 || ctx.isSocketValid?.() === false)
      throw new AdmissionFailedError();
    await persistRuntimeStoreReport(tx, signal.runtimeId, accountId, signal.store);
    await armAccountKeyReseal(tx, accountId);
    const { taskRepositoryExecutionEnabled } = await import("@/server/git/task-repository");
    if (taskRepositoryExecutionEnabled()) {
      const { placeableAccount } = await import("@/server/integrations/forge/machine-access");
      await placeableAccount(tx, accountId);
    }
    return {
      pinned: taskRepositoryExecutionEnabled(),
      activeConnectionSeq,
      isFirstEverHandshake: everConnected.length === 0,
      priorAsleep: isRuntimeAsleep(prior?.status) ? prior.status : null,
    };
  });
  const { activeConnectionSeq, isFirstEverHandshake, priorAsleep } = takeover;

  let installed = false;
  try {
    const accepted = ctx.acceptHandshake(
      signal.runtimeId,
      signal.connectionId,
      activeConnectionSeq,
      signal.capabilities,
      pending.fingerprint,
      pending.mode === "trustee" ? pending.identity : { mode: "local" },
    );
    if (!accepted) {
      console.warn(
        `[runtime-ws] Handshake for runtime ${signal.runtimeId} ignored because its socket was closed or invalidated, or a newer connection sequence was installed`,
      );
      ctx.ws.close(1008, "admission_failed");
      return;
    }
    installed = true;
    markRuntimeUnready(signal.runtimeId, signal.connectionId, activeConnectionSeq);
    // A session opened during terminal shutdown must never become ready, so
    // it is draining before its ActiveAgents snapshot can reconcile.
    if (signal.draining) markRuntimeDraining(signal.runtimeId, signal.connectionId);
    // What this runtime can do, said once, where it is cheap to read. The
    // capability map is otherwise write-only: every consumer reads it as a
    // silent boolean at a use site far from here.
    console.info(
      `[runtime-ws] Runtime ${signal.runtimeId} handshake accepted: version ${signal.version}, ` +
        `${String(signal.capabilities?.length ?? 0)} capabilit(ies)`,
    );
  } finally {
    if (!installed) {
      await rollbackAbandonedTakeover(
        db,
        signal.runtimeId,
        signal.connectionId,
        activeConnectionSeq,
        priorAsleep,
      );
    }
  }

  db = getDb();
  const authority = sessionAuthority(signal.runtimeId, signal.connectionId, activeConnectionSeq);
  if (isFirstEverHandshake) {
    await reconcileRoleAdapters(db, signal.runtimeId, authority);
  }
  const stillAuthoritative = await authority.runFenced(db, () => Promise.resolve(true));
  if (stillAuthoritative === undefined) {
    console.warn(
      `[runtime-ws] Skipping runtime-changed publication for runtime ${signal.runtimeId}: handshake connection ${signal.connectionId} was superseded during reconciliation`,
    );
    return;
  }
  if (takeover.pinned) {
    const { wakeDueWorkJobs } = await import("@/server/scheduler/due-work-poke");
    wakeDueWorkJobs([
      "forge-pinned-ci",
      "forge-pinned-parked",
      "forge-pinned-ciLease",
      "forge-pinned-delivery",
      "forge-pinned-deliveryLease",
      "forge-pinned-tags",
      "forge-pinned-facts",
    ]);
  }
  await publishForRuntime(db, signal.runtimeId);
}

/** Finish readiness only after the accepted session has reconciled its process snapshot. */
export async function markReconciledRuntimeReady(
  db: ReturnType<typeof getDb>,
  authority: SessionAuthority,
  snapshot: { connectionId: string; streamEpoch?: string; stateSequenceHighWater?: number },
  ctx: RuntimeSignalContext,
): Promise<boolean> {
  return withRuntimeFencedFrameRetry(async () => {
    if (
      snapshot.connectionId !== authority.connectionId ||
      ctx.isSocketValid?.() === false ||
      !ctx.isSessionAuthoritative()
    )
      return false;
    const readiness = { marked: false, verified: false };
    try {
      await authority.runFenced(db, async (tx) => {
        const [runtime] = await tx
          .select({
            epoch: runtimeStateStreamCursors.epoch,
            sequence: runtimeStateStreamCursors.sequence,
          })
          .from(runtimeStateStreamCursors)
          .where(eq(runtimeStateStreamCursors.runtimeId, authority.runtimeId))
          .limit(1);
        if (
          !runtime ||
          snapshot.streamEpoch === undefined ||
          snapshot.stateSequenceHighWater === undefined ||
          runtime.epoch !== snapshot.streamEpoch ||
          runtime.sequence !== snapshot.stateSequenceHighWater
        )
          return;
        // A session's first readiness starts it with probes unblocked.
        // Retiring earlier probes and re-keying a retained intent keeps an
        // earlier probe's result or cached ACK from standing in for a fresh
        // one. A resnapshot on an already-ready session keeps the block.
        const usageProbeReset = isRuntimeSessionMarkedReady(authority)
          ? {}
          : {
              usageProbeBlockedAt: null,
              usageProbeSentSeq: null,
              usageProbeSeq: sql`${runtimes.usageProbeSeq} + 1`,
            };
        await tx
          .update(runtimes)
          .set({ worktreeSweepDueAt: dbNow(), ...usageProbeReset })
          .where(eq(runtimes.id, authority.runtimeId));
        await requestDispatch(tx, authority.runtimeId);
        await requestDispatch(tx, authority.runtimeId, { lane: "service" });
        if (ctx.isSocketValid?.() !== false && ctx.isSessionAuthoritative()) {
          readiness.verified = true;
          // Commit exposes both dispatch lanes: readiness must already be visible to their workers.
          readiness.marked = markRuntimeReady(
            authority.runtimeId,
            authority.connectionId,
            authority.activeConnectionSeq,
          );
        }
      });
    } catch (error) {
      // A failed COMMIT cannot leave tentative readiness visible during the next attempt's backoff.
      if (readiness.marked)
        markRuntimeUnready(
          authority.runtimeId,
          authority.connectionId,
          authority.activeConnectionSeq,
        );
      throw error;
    }
    if (readiness.marked) void sendConfigureToolchains(authority.runtimeId, authority, { db });
    return readiness.verified;
  });
}
