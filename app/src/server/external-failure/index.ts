/**
 * External failure integration contract
 *
 * 1. Build an ExternalCauseKey: stable credential identity, immutable scope,
 *    workKind = registered audit kind + ':' + exact operation (no head SHA).
 * 2. externalCauseGate(db,key,{firstFailedAt,owner}) captures credential epoch,
 *    episode and failure revision BEFORE runtime selection/I/O. Healthy admission
 *    is one lock-free read with a nullable cause id; healthy clear is a no-op,
 *    not a freshness or authorization fence. A blocked gate
 *    settles/links work through its registered owner; never arm a runtime wait.
 * 3. withExternalCause(admission,run) tags thrown errors; externalFailureFromError
 *    or externalFailureReport carries only a safe report through typed outcomes.
 * 4. Return externalSuccess: admission only for conclusive exact-operation success.
 *    Unknown/ambiguous/no-op outcomes must not clear episodes.
 *    Due descriptors provide externalAdmission; task effects register a DB-only
 *    registerExternalEffectAdmission gate; outbound adapters provide their
 *    ChannelOutboundSpec.externalAdmission hook. They all seed persisted clocks.
 *    owner.workKind is the DB owner table (task_effects/integration_outbox/etc.),
 *    distinct from cause.workKind's audit-kind:operation. Producers propagate
 *    admission.firstFailedAt into the row's effective retry clock so sleeping
 *    runtimes never hold/wake work past the shared cause deadline.
 * 5. Self-settling owners call recordExternalFailure + externalRetryDecision under
 *    their lease CAS. Register settleOutstanding/unblock hooks before using a kind.
 *    Hooks preserve origin/cycle/generation and must never replay ambiguous sends.
 * Rotation writers bumpCredentialEpoch and clearExternalFailureCauses atomically
 * with their credential write.
 * Every epoch/cause mutation first acquires the account-wide transaction advisory fence.
 * Owner-bearing acquisition is nonwaiting: busy requires complete-owner rollback, not
 * a savepoint retry. Released savepoints retain the fence; no JS ownership cache is safe.
 * Explicit cause-lock inventory: cause.ts, Slack settleReleasedSlackBlock, admin Retry.
 * E2E notice seeding fences its direct fixture inserts. Other table references are lock-free observations; unblock sweep locks causes through
 * lockExternalCauseForUnblock. CLI Retry delegates to clearExternalFailureCauses.
 * Root-only post-I/O/OAuth/Slack recovery may wait on sorted fences before ANY row locks;
 * provider calls and OAuth exchange are never inside a settlement retry boundary.
 * withExternalReadAttempt also supports inherited, idempotent provider reads: settlement
 * conflicts propagate to the whole caller; its retry may repeat reads, never mutations.
 * Under the fence, lock order: owner prefix -> credential epoch -> cause. Cause-first gates,
 * reset and rotation hooks MUST use SKIP LOCKED for every owner-prefix level
 * (lockOwnersSkipLocked), link skipped settlement owners, and markUnblockPending
 * for skipped unblocks. reset deletes only completed links. The unblock sweep
 * releases its short link claim, uses lockUnblockOwners for the full logical
 * owner prefix, then locks epoch/cause and checks unblockEpisode before revival.
 * Pending links continue suppressing runtime demand until revival.
 * Step 6 PostgreSQL races: rotation/unblock vs completion; block materialization
 * vs owner settlement; skipped pending unblock vs later reset/block.
 * Replay uses tombstone episodes, never timestamps.
 */
export * from "./types";
export * from "./classify";
export * from "./cause";
export * from "./registry";
export * from "./effects";

export * from "./locking";
export * from "./unblock-sweep";

export * from "./predicates";
export * from "./attempt-cache";
export * from "./attempt";
