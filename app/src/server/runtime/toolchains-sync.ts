import { publishForRuntime } from "@/server/engine/user-signals";
import { recordToolchainsPreparing } from "./toolchains-install-status";
import { setTimeout as sleepTimer } from "node:timers/promises";
import { and, asc, eq, sql } from "drizzle-orm";
import { assertGitTransportProvider, effectiveGitRepoUrl } from "@/server/git/repo-url";
import {
  savedGitRepoUrlSchema,
  verifiedGitRepositorySchema,
} from "@/server/git/verified-repository-owner";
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

type RetentionPolicy = ConfigureCommand["repoRetentionDays"][number];
const RETENTION_LOG_ID_LIMIT = 20;

function retentionRepository(
  remote: Pick<
    typeof projectGitRemotes.$inferSelect,
    "state" | "repoUrl" | "gitProvider" | "origin" | "forgeRepoId" | "repositoryConflictRevision"
  >,
) {
  if (
    remote.state === "quarantined" ||
    remote.repositoryConflictRevision !== null ||
    !savedGitRepoUrlSchema.safeParse(remote.repoUrl).success
  )
    return null;
  try {
    const repoUrl = effectiveGitRepoUrl(remote.repoUrl);
    assertGitTransportProvider(repoUrl, remote.gitProvider);
    const parsed = verifiedGitRepositorySchema.safeParse({
      repoUrl,
      verifiedOwner: {
        provider: remote.gitProvider,
        forgeOrigin: remote.origin,
        repositoryId: remote.forgeRepoId,
      },
    });
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function omittedScope(ids: readonly (string | null)[]) {
  return { count: ids.length, ids: ids.slice(0, RETENTION_LOG_ID_LIMIT) };
}

/** Retention follows repository records for the projects that have checkouts on this runtime. */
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

      const projectId = sql<string | null>`case
        when ${agents.executionRepo} is null then ${tasks.projectId}
        else ${agents.executionRepo}->>'projectId'
      end`;
      const scope = tx
        .select({
          projectId: projectId.as("execution_project_id"),
          hasGit: sql<boolean>`bool_or(${agents.executionRepo}->>'kind' = 'git')`.as("has_git"),
          unknownCheckout: sql<boolean>`bool_or(${agents.executionRepo} is null)`.as(
            "unknown_checkout",
          ),
        })
        .from(agents)
        .innerJoin(tasks, eq(tasks.id, agents.taskId))
        .where(
          and(
            eq(agents.runtimeId, runtimeId),
            sql`(${agents.executionRepo} is not null or ${agents.worktreePath} <> '')`,
          ),
        )
        .groupBy(projectId)
        .as("runtime_projects");
      const rows = await tx
        .select({
          projectId: scope.projectId,
          hasGit: scope.hasGit,
          unknownCheckout: scope.unknownCheckout,
          remote: {
            id: projectGitRemotes.id,
            state: projectGitRemotes.state,
            repoUrl: projectGitRemotes.repoUrl,
            gitProvider: projectGitRemotes.gitProvider,
            origin: projectGitRemotes.origin,
            forgeRepoId: projectGitRemotes.forgeRepoId,
            repositoryConflictRevision: projectGitRemotes.repositoryConflictRevision,
          },
          days: projects.taskDataRetentionDays,
        })
        .from(scope)
        .leftJoin(projects, eq(projects.id, scope.projectId))
        .leftJoin(
          projectGitRemotes,
          and(
            eq(projectGitRemotes.projectId, projects.id),
            eq(projectGitRemotes.accountId, projects.accountId),
          ),
        )
        .orderBy(scope.projectId, projectGitRemotes.id);

      const unknownProjects = new Set<string | null>();
      const withoutRepository = new Set<string | null>();
      const usableProjects = new Set<string | null>();
      const invalidRemotes: string[] = [];
      const policies = new Map<string, { remoteId: string; policy: RetentionPolicy }>();
      for (const { projectId, unknownCheckout, hasGit, remote, days } of rows) {
        if (unknownCheckout) unknownProjects.add(projectId);
        if (hasGit) withoutRepository.add(projectId);
        if (!remote) continue;
        const repository = retentionRepository(remote);
        if (!repository) {
          invalidRemotes.push(remote.id);
          continue;
        }
        usableProjects.add(projectId);
        const { repoUrl, verifiedOwner } = repository;
        const { provider, forgeOrigin, repositoryId } = verifiedOwner;
        const key = JSON.stringify([repoUrl, provider, forgeOrigin, repositoryId]);
        const prior = policies.get(key)?.policy.days;
        policies.set(key, {
          remoteId: remote.id,
          policy: {
            ...repository,
            days: prior === null || days === null ? null : Math.max(prior ?? days, days),
          },
        });
      }
      for (const projectId of usableProjects) withoutRepository.delete(projectId);
      const ordered = [...policies].sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0,
      );
      const excess = ordered.slice(TOOLCHAINS_RETENTION_KEYS_MAX);
      const retentionComplete = !(
        unknownProjects.size ||
        withoutRepository.size ||
        invalidRemotes.length ||
        excess.length
      );
      if (!retentionComplete) {
        console.warn(
          `[toolchains-sync] runtime ${runtimeId}: incomplete repository retention scope`,
          {
            unknownCheckoutProjects: omittedScope([...unknownProjects]),
            projectsWithoutRepository: omittedScope([...withoutRepository]),
            invalidRemotes: omittedScope(invalidRemotes),
            excessRemotes: omittedScope(excess.map(([, { remoteId }]) => remoteId)),
          },
        );
      }
      return {
        type: "ConfigureToolchains",
        toolchains,
        repoRetentionDays: ordered
          .slice(0, TOOLCHAINS_RETENTION_KEYS_MAX)
          .map(([, { policy }]) => policy),
        retentionComplete,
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
