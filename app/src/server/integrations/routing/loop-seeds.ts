import {
  forgeSeedTargetsQuery,
  listRemoteForgeSeedTargets,
  remoteForgeSeedTargetsQuery,
} from "../forge/loop-seeds";
import { forgeConnectionKey } from "../forge/contracts";
import { lockForgeRemoteAuthority } from "../forge/remote-authority";
import { lockRemoteCoverage } from "@/server/git/remote-connection";
import { slackSeedTargetsQuery } from "../slack/loop-seeds";
import type {
  TasklessExpiryCandidate,
  TasklessExpiryGuards,
} from "@/server/scheduler/taskless-expiry";
import { BACKGROUND_SWEEP_WATCHDOG_MS, runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import { prepareLoopSeed, withRoutingMetadataRetry } from "./metadata-authority";
import { assertAccountNotDeletingAuthorityHeld } from "@/server/db/account-deletion-authority";
import { assertNormalWorkProjectAuthorityHeld } from "@/server/db/normal-work-authority";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { DueWorkPassJob } from "@/server/scheduler/due-work";
import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { sharedState } from "@/server/engine/commit-collector-registry";
import { logRoutingDiagnostic } from "./diagnostics";
import { getIntegrationProvider, listIntegrationProviders, type SeedTarget } from "./registry";

import { and, eq, inArray, sql } from "drizzle-orm";
import { integrationLoopSeedDemands, integrationLoopSeedStates } from "@/server/db/schema";
import { seedTargetPendingSql, seedTargetStorageKey, LOOP_SEED_SCHEMA_VERSION } from "./seed-state";

class SeedPublicationDeferredError extends Error {
  constructor() {
    super("seed_publication_deferred");
  }
}

/** Provider seed hooks lock their installation/binding before inserting the seed head. */
export async function seedLoopsForBinding(tx: Tx, target: SeedTarget): Promise<void> {
  await assertAccountNotDeletingAuthorityHeld(tx, target.connection.accountId);
  await assertNormalWorkProjectAuthorityHeld(tx, target.projectId);
  const provider = getIntegrationProvider(target.connection.provider);
  const version = provider.seedCatalogVersion;
  const { remoteAuthority } = target;
  const storageKey = seedTargetStorageKey(target);
  if (
    remoteAuthority &&
    (remoteAuthority.accountId !== target.connection.accountId ||
      remoteAuthority.anchor.projectId !== target.projectId ||
      remoteAuthority.provider !== target.connection.provider ||
      forgeConnectionKey(remoteAuthority.provider, remoteAuthority.config) !==
        target.connection.connectionKey ||
      !(await lockForgeRemoteAuthority(tx, remoteAuthority, {
        coverageHeld: true,
        activation: "enabled",
      })))
  )
    throw new SeedPublicationDeferredError();
  const publish = async () => {
    if ((await provider.seedLoops?.(tx, target)) !== "published")
      throw new SeedPublicationDeferredError();
  };
  if (version === undefined) {
    await publish();
    return;
  }
  // Capture identities, never a sequence watermark: allocation order is not commit order.
  const demands = await tx
    .select({ id: integrationLoopSeedDemands.id })
    .from(integrationLoopSeedDemands)
    .where(
      and(
        eq(integrationLoopSeedDemands.projectId, target.projectId),
        eq(integrationLoopSeedDemands.provider, target.connection.provider),
        eq(integrationLoopSeedDemands.connectionKey, storageKey),
      ),
    );
  const previous = await tx.execute<{ previous: string | null }>(sql`
    SELECT current_setting('unc.loop_seed_target', true) AS previous`);
  await tx.execute(sql`SELECT set_config('unc.loop_seed_target',
    jsonb_build_array(${target.projectId}::text, ${target.connection.provider}::text,
      ${storageKey}::text)::text, true)`);
  await publish();
  await tx.execute(
    sql`SELECT set_config('unc.loop_seed_target', ${previous.rows[0]?.previous ?? ""}, true)`,
  );
  // Applied versions and demand acknowledgement commit only with completed publication.
  // Deferred/failed hooks throw before this boundary, rolling back even partial catalogs.
  // Last writes after provider/project/workflow/head ownership: no target-row lock
  // is retained while acquiring publication owners. Input writers only append demands.
  const settled = await tx
    .insert(integrationLoopSeedStates)
    .values({
      projectId: target.projectId,
      provider: target.connection.provider,
      connectionKey: storageKey,
      schemaVersion: LOOP_SEED_SCHEMA_VERSION,
      catalogVersion: version,
    })
    .onConflictDoUpdate({
      target: [
        integrationLoopSeedStates.projectId,
        integrationLoopSeedStates.provider,
        integrationLoopSeedStates.connectionKey,
      ],
      set: {
        schemaVersion: LOOP_SEED_SCHEMA_VERSION,
        catalogVersion: version,
        retryAfter: null,
      },
      setWhere: and(
        sql`${integrationLoopSeedStates.schemaVersion} <= ${LOOP_SEED_SCHEMA_VERSION}`,
        sql`${integrationLoopSeedStates.catalogVersion} <= ${version}`,
      ),
    })
    .returning();
  if (settled.length && demands.length)
    await tx.delete(integrationLoopSeedDemands).where(
      inArray(
        integrationLoopSeedDemands.id,
        demands.map((d) => d.id),
      ),
    );
}

function seedTargetLockKey(projectId: string, provider: string, connectionKey: string) {
  return JSON.stringify(["loop-seed", projectId, provider, connectionKey]);
}

export async function expireLoopSeedDemand(
  tx: Tx,
  candidate: TasklessExpiryCandidate,
  guards: TasklessExpiryGuards,
): Promise<boolean> {
  const [id] = candidate.keys;
  if (!id) return false;
  const [snapshot] = await tx
    .select()
    .from(integrationLoopSeedDemands)
    .where(eq(integrationLoopSeedDemands.id, id));
  if (!snapshot) return false;
  const key = seedTargetLockKey(snapshot.projectId, snapshot.provider, snapshot.connectionKey);
  const lock = await tx.execute<{ locked: boolean }>(sql`
    SELECT pg_try_advisory_xact_lock(hashtextextended(${key}, 0)) AS locked
  `);
  if (!lock.rows[0]?.locked) return false;
  const state = integrationLoopSeedStates;
  const target = and(
    eq(state.projectId, snapshot.projectId),
    eq(state.provider, snapshot.provider),
    eq(state.connectionKey, snapshot.connectionKey),
  );
  // Publication locks its state before deleting the acknowledged demands.
  await tx.select({ projectId: state.projectId }).from(state).where(target).for("update");
  if (!(await guards.lock())) return false;
  await tx
    .update(state)
    .set({ schemaVersion: 0, catalogVersion: 0, retryAfter: null })
    .where(target);
  return guards.delete();
}

export interface SeedRecoveryProgress {
  providerIndex: number;
  cursor?: string;
  pending?: SeedTarget[];
  nextCursor?: string | null;
  done?: boolean;
  unfinished?: boolean;
  held?: number;
}

/** Bounded recovery; settled rows and outstanding demands survive process restarts. */
export async function reconcileIntegrationLoopSeeds(
  db: AppDb,
  options: {
    signal?: AbortSignal;
    pageSize?: number;
    maxTargets?: number;
    maxPages?: number;
    maxMs?: number;
    progress?: SeedRecoveryProgress;
    startup?: boolean;
    /** Explicit staged Forge lane; keep scalar Forge and Slack on their own job. */
    mode?: "scalar" | "remote-forge" | "slack";
  } = {},
): Promise<{ attempted: number; failed: number }> {
  const limit = options.pageSize ?? 25;
  const maxTargets = options.maxTargets ?? 25;
  const maxPages = options.maxPages ?? 5;
  const maxMs = options.maxMs ?? 1000;
  for (const value of [limit, maxTargets, maxPages, maxMs])
    if (!Number.isInteger(value) || value < 1 || value > 60_000)
      throw new Error("invalid_seed_page_size");
  if (limit > 1000) throw new Error("invalid_seed_page_size");
  const progress = options.progress ?? { providerIndex: 0 };
  if (progress.done) Object.assign(progress, { providerIndex: 0, cursor: undefined, done: false });
  const providers = listIntegrationProviders().filter(
    (p) =>
      p.listSeedTargets !== undefined &&
      p.seedLoops !== undefined &&
      (options.mode === "remote-forge"
        ? p.id === "github" || p.id === "gitlab"
        : options.mode !== "slack" || p.id === "slack"),
  );
  let attempted = 0,
    failed = 0,
    visited = 0,
    pages = 0;
  const started = performance.now();
  while (progress.providerIndex < providers.length) {
    options.signal?.throwIfAborted();
    if (visited >= maxTargets || pages >= maxPages || performance.now() - started >= maxMs) break;
    const provider = providers[progress.providerIndex];
    if (!provider?.listSeedTargets) break;
    if (!progress.pending) {
      try {
        const pageInput = {
          cursor: progress.cursor,
          limit,
          ...(options.startup ? { includeSettled: true } : {}),
        };
        const page =
          options.mode === "remote-forge" && (provider.id === "github" || provider.id === "gitlab")
            ? await listRemoteForgeSeedTargets(
                db,
                provider.id,
                pageInput,
                options.startup
                  ? () => {
                      progress.held = (progress.held ?? 0) + 1;
                    }
                  : undefined,
              )
            : await provider.listSeedTargets(db, pageInput);
        options.signal?.throwIfAborted();
        pages++;
        progress.pending = page.targets;
        progress.nextCursor = page.nextCursor;
        if (page.nextCursor !== null && page.nextCursor <= (progress.cursor ?? ""))
          throw new Error("invalid_seed_cursor");
      } catch {
        options.signal?.throwIfAborted();
        failed++;
        progress.providerIndex++;
        progress.cursor = undefined;
        progress.pending = undefined;
        continue;
      }
      // A ready PGlite promise is not a scheduling boundary.
      await yieldToEventLoop();
    }
    while (progress.pending.length && visited < maxTargets && performance.now() - started < maxMs) {
      options.signal?.throwIfAborted();
      const target = progress.pending.shift();
      if (!target) break;
      visited++;
      const storageKey = seedTargetStorageKey(target);
      try {
        if (target.connection.provider !== provider.id) throw new Error("invalid_seed_target");
        const entered = await withRoutingMetadataRetry(() =>
          db.transaction(async (tx) => {
            // Nonwaiting and scheduler-only: never wait here while retaining provider owners.
            const lock = await tx.execute<{ locked: boolean }>(sql`SELECT pg_try_advisory_xact_lock(
            hashtextextended(${seedTargetLockKey(target.projectId, provider.id, storageKey)}, 0)) AS locked`);
            if (!lock.rows[0]?.locked) {
              if (options.startup) progress.unfinished = true;
              return false;
            }
            if (provider.seedCatalogVersion !== undefined) {
              const check = await tx.execute<{ pending: boolean }>(
                sql`SELECT ${seedTargetPendingSql(
                  target.projectId,
                  provider.id,
                  storageKey,
                  provider.seedCatalogVersion,
                )} AS pending`,
              );
              if (options.startup) {
                const verification = await tx.execute<{ outstanding: boolean }>(
                  sql`SELECT ${seedTargetPendingSql(
                    target.projectId,
                    provider.id,
                    storageKey,
                    provider.seedCatalogVersion,
                    true,
                  )} AS outstanding`,
                );
                if (verification.rows[0]?.outstanding) progress.unfinished = true;
              }
              if (!check.rows[0]?.pending) return false;
            }
            options.signal?.throwIfAborted();
            if (target.remoteAuthority) await lockRemoteCoverage(tx, target.connection.accountId);
            await prepareLoopSeed(tx, target);
            options.signal?.throwIfAborted();
            await seedLoopsForBinding(tx, target);
            options.signal?.throwIfAborted();
            return true;
          }),
        );
        if (entered) attempted++;
      } catch (error) {
        options.signal?.throwIfAborted();
        attempted++;
        failed++;
        // Deferred authority can recover on the next tick without another semantic change.
        // Keep its outstanding demand and applied versions entirely untouched.
        if (
          provider.seedCatalogVersion !== undefined &&
          !(error instanceof SeedPublicationDeferredError)
        ) {
          // Failure never acknowledges demand or advances an applied version.
          await db
            .insert(integrationLoopSeedStates)
            .values({
              projectId: target.projectId,
              provider: provider.id,
              connectionKey: storageKey,
              retryAfter: new Date(Date.now() + 60_000),
            })
            .onConflictDoUpdate({
              target: [
                integrationLoopSeedStates.projectId,
                integrationLoopSeedStates.provider,
                integrationLoopSeedStates.connectionKey,
              ],
              set: { retryAfter: new Date(Date.now() + 60_000) },
            })
            .catch(() => undefined);
        }
      }
      await yieldToEventLoop();
    }
    if (progress.pending.length) break;
    progress.pending = undefined;
    if (progress.nextCursor === null) {
      progress.providerIndex++;
      progress.cursor = undefined;
    } else progress.cursor = progress.nextCursor;
  }
  if (options.startup && (failed || attempted || !providers.length)) progress.unfinished = true;
  progress.done = progress.providerIndex >= providers.length;
  if (failed)
    logRoutingDiagnostic({ stage: "worker", code: "retryable_failure", reason: "delivery_failed" });
  return { attempted, failed };
}

// Process-global, so a request from the Next bundle reaches the native scheduler's job.
const requests = sharedState("integration-loop-seed-requests", () => ({ generation: 0 }));
/** Local wake is an optimization; durable input demands repair missed wakes across replicas. */
export function requestIntegrationLoopSeedReconciliation(): void {
  requests.generation++;
  wakeDueWorkJobs(["integration-loop-seeds"]);
}

export function createIntegrationLoopSeedJob(
  db: AppDb,
  mode: "scalar" | "remote-forge" | "slack" = "scalar",
): DueWorkPassJob {
  let nextSweep = 0;
  let seenGeneration = -1;
  let running: object | null = null;
  let progress: SeedRecoveryProgress = { providerIndex: 0 };
  return {
    planCases: () =>
      mode === "remote-forge"
        ? (["github", "gitlab"] as const).flatMap((provider) =>
            (["first", "resume", "project", "settled"] as const).map((variant) => ({
              key: `integration-remote-forge-loop-seeds:${provider}:${variant}`,
              selectiveOn: ["project_git_remotes.git_provider", "project_git_remotes.id"],
              build: (db: AppDb) =>
                remoteForgeSeedTargetsQuery(
                  db,
                  provider,
                  {
                    limit: 4,
                    cursor: variant === "resume" ? "plan-cursor" : undefined,
                    projectId: variant === "project" ? "plan-project" : undefined,
                    includeSettled: variant === "settled",
                  },
                  4,
                ).getSQL(),
            })),
          )
        : (["github", "gitlab", "slack"] as const)
            .filter((p) => mode !== "slack" || p === "slack")
            .flatMap((provider) =>
              (["first", "resume", "project", "settled"] as const).map((variant) => ({
                key: `integration-loop-seeds:${provider}:${variant}`,
                selectiveOn:
                  provider === "slack"
                    ? [
                        "account_integrations.provider",
                        "project_integrations.account_integration_id",
                        "project_integrations.project_id",
                      ]
                    : variant === "project"
                      ? ["projects.git_provider", "projects.id"]
                      : ["projects.git_provider"],
                build: (db: AppDb) => {
                  const input = {
                    limit: 4,
                    cursor: variant === "resume" ? "plan-cursor" : undefined,
                    projectId: variant === "project" ? "plan-project" : undefined,
                    includeSettled: variant === "settled",
                  };
                  return (
                    provider === "slack"
                      ? slackSeedTargetsQuery(db, input, 4)
                      : forgeSeedTargetsQuery(db, provider, input, 4)
                  ).getSQL();
                },
              })),
            ),
    name:
      mode === "remote-forge" ? "integration-remote-forge-loop-seeds" : "integration-loop-seeds",
    pollMs: 1000,
    concurrency: 1,
    claim: async (_connection, options) => {
      const now = options.now?.getTime() ?? Date.now();
      if (running) return { worked: false };
      if (now < nextSweep && seenGeneration === requests.generation)
        return { worked: false, nextDueInMs: nextSweep - now };
      const thisRun = {};
      running = thisRun;
      seenGeneration = requests.generation;
      const started = performance.now();
      let attempted = 0;
      try {
        await runWithTickWatchdog(
          { name: "routing loop seed sweep", deadlineMs: BACKGROUND_SWEEP_WATCHDOG_MS },
          async (signal) => {
            const nextProgress = { ...progress, pending: progress.pending?.slice() };
            const swept = await reconcileIntegrationLoopSeeds(db, {
              progress: nextProgress,
              signal,
              mode,
            });
            if (signal.aborted) return;
            attempted = swept.attempted;
            progress = nextProgress;
            // Backlog resumes next poll; an idle interval begins after the completed cycle.
            nextSweep = progress.done
              ? now + (performance.now() - started) + BACKGROUND_SWEEP_WATCHDOG_MS
              : 0;
          },
        );
      } finally {
        if (running === thisRun) running = null;
      }
      // An unfinished cycle continues at base cadence.
      return { worked: attempted > 0 || !progress.done };
    },
  };
}

/** Volatile cursors only accelerate a single scan. Durable applied versions and
 * demands, including those in backoff, are authoritative on every restart. */
export function createSeedCatchUp(db: AppDb, mode: "slack" | "remote-forge") {
  let progress: SeedRecoveryProgress = { providerIndex: 0 };
  return async (
    budget: { maxPages?: number; maxTargets?: number; maxMs?: number; pageSize?: number } = {},
  ) => {
    const result = await reconcileIntegrationLoopSeeds(db, {
      ...budget,
      mode,
      startup: true,
      progress,
    });
    const { done, unfinished, held = 0 } = progress;
    if (done) progress = { providerIndex: 0 };
    return {
      ...result,
      held,
      status: !done ? "scanning" : unfinished ? "retry" : held ? "held" : "settled",
      retryInMs: done && unfinished ? 1000 : 0,
    } as const;
  };
}
