import { publishForRuntime } from "@/server/engine/user-signals";
import { recordToolchainsPreparing } from "./toolchains-install-status";
import { setTimeout as sleepTimer } from "node:timers/promises";
import { and, asc, eq, sql } from "drizzle-orm";
import { verifiedGitRepositorySchema } from "@/server/git/verified-repository-owner";
import { TOOLCHAINS_RETENTION_KEYS_MAX } from "@/lib/runtime-toolchains";
import { getDb, type AppDb } from "@/server/db/client";
import { agents, projectGitRemotes, projects, runtimeToolchains, tasks } from "@/server/db/schema";
import { runWithTickWatchdog } from "@/server/lib/tick-watchdog";
import { isRuntimeDrainingError } from "./command-errors";
import { sendRuntimeCommand } from "./commands";
import { isLocalRuntimeSessionReady, runtimeHasCapability } from "./connection";
import {
  TOOLCHAINS_CAPABILITY,
  configureToolchainsAckResultSchema,
  type RuntimeCommandBody,
} from "./protocol";
import type { SessionAuthority } from "./session-authority";

const TOOLCHAINS_SYNC_QUERY_TIMEOUT = 5_000;
const TOOLCHAINS_SYNC_ACK_TIMEOUT = 8_000;
const TOOLCHAINS_SYNC_BACKOFF_MAX = 30_000;
const TOOLCHAINS_SYNC_BACKOFF_INITIAL = 1_000;

type ConfigureCommand = Extract<RuntimeCommandBody, { type: "ConfigureToolchains" }>;

class RetentionScopeError extends Error {}

/** Worktree ownership follows every Git agent row, including those awaiting the sweeper. */
export async function readToolchainsConfiguration(
  db: AppDb,
  runtimeId: string,
): Promise<ConfigureCommand> {
  return db.transaction(
    async (tx) => {
      await tx.execute(
        sql`SELECT set_config('statement_timeout', ${`${String(TOOLCHAINS_SYNC_QUERY_TIMEOUT)}ms`}, true)`,
      );
      const toolchains = await tx
        .select({ tool: runtimeToolchains.tool, version: runtimeToolchains.version })
        .from(runtimeToolchains)
        .where(eq(runtimeToolchains.runtimeId, runtimeId))
        .orderBy(asc(runtimeToolchains.tool), asc(runtimeToolchains.version));

      const url = sql<string | null>`${agents.executionRepo}->>'effectiveRepoUrl'`;
      const owner = sql`${agents.executionRepo}->'verifiedOwner'`;
      const rows = await tx
        .select({
          url,
          owner,
          unsafe: sql<boolean>`bool_or(
            coalesce(length(${agents.executionRepo}->>'repoUrl') > 4096
            or (${agents.executionRepo}->>'repoUrl') !~* '^https?://[^@/?#]+/[^?#]+$', true)
          )`,
          days: sql<number | null>`case when bool_or(${projects.taskDataRetentionDays} is null)
          then null else max(${projects.taskDataRetentionDays}) end`,
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .leftJoin(
          projects,
          sql`${projects.id} = case when ${agents.executionRepo} is null
        then ${tasks.projectId} else ${agents.executionRepo}->>'projectId' end`,
        )
        .where(
          and(
            eq(agents.runtimeId, runtimeId),
            // A missing snapshot on a Git project is unresolved even if only
            // retired remotes remain. Include it so owner validation refuses
            // the entire scope rather than guessing a retention policy.
            sql`(${agents.executionRepo}->>'kind' = 'git' or
                 (${agents.executionRepo} is null and exists (
                     select 1 from ${projectGitRemotes}
                     where ${projectGitRemotes.projectId} = ${tasks.projectId}
                   )
                 ))`,
          ),
        )
        .groupBy(url, owner)
        .limit(TOOLCHAINS_RETENTION_KEYS_MAX + 1);

      if (rows.length > TOOLCHAINS_RETENTION_KEYS_MAX) {
        throw new RetentionScopeError(
          `Retention scope exceeds ${String(TOOLCHAINS_RETENTION_KEYS_MAX)} repository keys`,
        );
      }
      const byRepository = new Map<string, ConfigureCommand["repoRetentionDays"][number]>();
      for (const { url, owner, unsafe, days } of rows) {
        const repository = verifiedGitRepositorySchema.safeParse({
          repoUrl: url,
          verifiedOwner: owner,
        });
        if (unsafe || !repository.success) {
          throw new RetentionScopeError("Retention scope has an unsafe or unverified repository");
        }
        const { repoUrl, verifiedOwner } = repository.data;
        const { provider, forgeOrigin, repositoryId } = verifiedOwner;
        const key = JSON.stringify([repoUrl, provider, forgeOrigin, repositoryId]);
        const prior = byRepository.get(key)?.days;
        byRepository.set(key, {
          repoUrl,
          verifiedOwner,
          days: prior === null || days === null ? null : Math.max(prior ?? days, days),
        });
      }
      const repoRetentionDays = [...byRepository]
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
        .map(([, repository]) => repository);
      return {
        type: "ConfigureToolchains",
        toolchains,
        repoRetentionDays,
        retentionComplete: true,
      };
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}

interface SyncOptions {
  db?: AppDb;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/**
 * One sequence per newly ready session, with no overall deadline. Keep a
 * successfully read configuration fixed even when a failed send is retried.
 */
export async function sendConfigureToolchains(
  runtimeId: string,
  authority: SessionAuthority,
  options: SyncOptions = {},
): Promise<void> {
  const prefix = `[toolchains-sync] runtime ${runtimeId}, session ${authority.connectionId}`;
  const sleep = options.sleep ?? ((ms) => sleepTimer(ms, undefined, { ref: false }));
  const now = options.now ?? (() => performance.now());
  const isCurrent = () => isLocalRuntimeSessionReady(authority);

  try {
    if (
      runtimeId !== authority.runtimeId ||
      !runtimeHasCapability(runtimeId, TOOLCHAINS_CAPABILITY)
    )
      return;
    let configuration: ConfigureCommand | undefined;
    let backoff = TOOLCHAINS_SYNC_BACKOFF_INITIAL;
    while (isCurrent()) {
      const started = now();
      try {
        configuration ??= await runWithTickWatchdog(
          { name: "toolchains configuration query", deadlineMs: TOOLCHAINS_SYNC_QUERY_TIMEOUT },
          () => readToolchainsConfiguration(options.db ?? getDb(), runtimeId),
        );
        if (!isCurrent()) return;
        const command = configuration;
        const ack = await runWithTickWatchdog(
          { name: "ConfigureToolchains ack", deadlineMs: TOOLCHAINS_SYNC_ACK_TIMEOUT },
          () => sendRuntimeCommand(runtimeId, command, TOOLCHAINS_SYNC_ACK_TIMEOUT, authority),
        );
        const result = configureToolchainsAckResultSchema.parse(ack.result);
        if (result.outcome === "applied") {
          const db = options.db ?? getDb();
          try {
            await runWithTickWatchdog(
              {
                name: "toolchains preparing projection",
                deadlineMs: TOOLCHAINS_SYNC_QUERY_TIMEOUT,
              },
              async () => {
                const changed = await authority.runFenced(db, async (tx) => {
                  await tx.execute(
                    sql`SELECT set_config('statement_timeout', ${`${String(TOOLCHAINS_SYNC_QUERY_TIMEOUT)}ms`}, true)`,
                  );
                  return recordToolchainsPreparing(tx, runtimeId, result.installRunId);
                });
                if (changed) await publishForRuntime(db, runtimeId);
              },
            );
          } catch (error) {
            // The durable Started receipt independently projects this run.
            console.warn(`${prefix}: could not project the applied ack`, error);
          }
        }
        if (result.outcome === "ignored" || result.outcome === "late")
          console.warn(`${prefix}: ConfigureToolchains returned ${result.outcome}`);
        return;
      } catch (error) {
        if (
          !isCurrent() ||
          (error instanceof Error &&
            (error.name === "SessionSupersededError" || isRuntimeDrainingError(error)))
        )
          return;
        if (error instanceof RetentionScopeError) {
          console.error(`${prefix}: ${error.message}; not sending ConfigureToolchains`);
          return;
        }
        console.warn(
          `${prefix}: sync failed after ${String(Math.round(now() - started))}ms; retrying`,
          error,
        );
      }
      await sleep(backoff);
      backoff = Math.min(TOOLCHAINS_SYNC_BACKOFF_MAX, backoff * 2);
    }
  } catch (error) {
    console.error(`${prefix}: could not continue sync`, error);
  }
}
