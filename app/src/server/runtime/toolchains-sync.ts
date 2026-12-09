import { publishForRuntime } from "@/server/engine/user-signals";
import { recordToolchainsPreparing } from "./toolchains-install-status";
import { setTimeout as sleepTimer } from "node:timers/promises";
import { and, asc, eq, sql } from "drizzle-orm";
import { normalizeRepoName } from "@/lib/repo-name";
import { TOOLCHAINS_RETENTION_KEYS_MAX } from "@/lib/runtime-toolchains";
import { getDb, type AppDb } from "@/server/db/client";
import { agents, projects, runtimeToolchains, tasks } from "@/server/db/schema";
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

class RetentionScopeTooLargeError extends Error {
  constructor() {
    super(`Retention scope exceeds ${String(TOOLCHAINS_RETENTION_KEYS_MAX)} repository keys`);
    this.name = "RetentionScopeTooLargeError";
  }
}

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

      const url = sql<string | null>`case when ${agents.executionRepo} is null
      then ${projects.repoUrl} else ${agents.executionRepo}->>'repoUrl' end`;
      const rows = await tx
        .select({
          url,
          days: sql<number | null>`case when bool_or(${projects.taskDataRetentionDays} is null)
          then null else max(${projects.taskDataRetentionDays}) end`,
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .innerJoin(
          projects,
          sql`${projects.id} = case when ${agents.executionRepo} is null
        then ${tasks.projectId} else ${agents.executionRepo}->>'projectId' end`,
        )
        .where(
          and(
            eq(agents.runtimeId, runtimeId),
            sql`(${agents.executionRepo} is null or ${agents.executionRepo}->>'kind' = 'git')`,
            sql`${url} is not null and ${url} <> ''`,
          ),
        )
        .groupBy(url);

      const daysByRepo = new Map<string, number | null>();
      for (const { url, days } of rows) {
        if (!url) continue;
        const repo = normalizeRepoName(url);
        if (!repo) continue;
        const current = daysByRepo.get(repo);
        daysByRepo.set(
          repo,
          current === null || days === null ? null : Math.max(current ?? days, days),
        );
        if (daysByRepo.size > TOOLCHAINS_RETENTION_KEYS_MAX)
          throw new RetentionScopeTooLargeError();
      }
      const repoRetentionDays = [...daysByRepo.keys()].sort().map((repo) => ({
        repo,
        days: daysByRepo.get(repo) ?? null,
      }));
      return { type: "ConfigureToolchains", toolchains, repoRetentionDays };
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
        if (error instanceof RetentionScopeTooLargeError) {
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
