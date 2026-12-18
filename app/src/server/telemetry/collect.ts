import { mountedMetadataMode, projectPresenceSql } from "@/server/git/project-repository-metadata";
import { sql } from "drizzle-orm";
import { patHostSql } from "@/lib/manager-task";
import {
  ADAPTERS_V1,
  heartbeatSchemaV1,
  INTEGRATION_PROVIDERS_V1,
  RUNTIME_OWNER_TYPES_V1,
  TASK_KINDS_V1,
  TASK_SOURCES_V1,
  TELEMETRY_SCHEMA_VERSION,
  type HeartbeatAccountV1,
  type HeartbeatV1,
} from "@/lib/telemetry/schema";
import { getLoginProviderFlags } from "@/server/auth/login-provider-flags";
import type { AppDb } from "@/server/db/client";
import type { TelemetrySettingValue } from "@/server/db/json-types";
import {
  accounts,
  accountIntegrations,
  agents,
  analyticsArchivedAgents,
  analyticsArchivedDocuments,
  analyticsArchivedTasks,
  documents,
  members,
  projectLoops,
  projects,
  projectSubscriptions,
  roles,
  runtimes,
  sessions,
  tasks,
  userPushSubscriptions,
  validations,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { accountTid } from "./account-tid";
import {
  ADAPTER_MAP_V1,
  INTEGRATION_PROVIDER_MAP_V1,
  RUNTIME_OWNER_TYPE_MAP_V1,
  TASK_KIND_MAP_V1,
  TASK_SOURCE_MAP_V1,
} from "./enum-maps";
import { type TelemetryEnv, telemetryAppVersion, telemetryDeployMode } from "./env";

const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;
type RawCounts = Record<string, number>;
type Breakdown =
  | "launched_agents_7d_by_adapter"
  | "integrations_connected_by_provider"
  | "tasks_by_kind_7d"
  | "tasks_by_source_7d";
type RawAccount = Omit<HeartbeatAccountV1, "account_tid" | Breakdown> &
  Record<Breakdown, RawCounts | null> & { id: string };

function mapCounts<Label extends string>(
  raw: RawCounts | null,
  labels: readonly Label[],
  map: Readonly<Record<string, Label>>,
): Record<Label | "other", number> {
  const counts = { other: 0, ...Object.fromEntries(labels.map((label) => [label, 0])) } as Record<
    Label | "other",
    number
  >;
  for (const [key, count] of Object.entries(raw ?? {})) {
    const label = Object.hasOwn(map, key) ? map[key] : undefined;
    counts[label ?? "other"] += count;
  }
  return counts;
}

async function collectAccounts(db: AppDbOrTx, from: string, to: string) {
  const window = sql`${from}::timestamptz AND ${to}::timestamptz`;
  const patHost = patHostSql({ kind: sql`t.kind`, workflowId: sql`t.workflow_id` });
  const { rows } = await db.execute<{ total: string; selected: RawAccount[] }>(sql`
    WITH eligible_accounts AS MATERIALIZED (
      SELECT id FROM ${accounts} WHERE deletion_started_at IS NULL
    ), eligible_projects AS MATERIALIZED (
      SELECT projects.id, projects.account_id, projects.memory_enabled, ${projectPresenceSql(mountedMetadataMode)} AS has_repo, projects.task_data_retention_days
      FROM ${projects} JOIN eligible_accounts a ON a.id = projects.account_id
    ), recent_tasks AS MATERIALIZED (
      SELECT p.account_id, t.id, t.kind, t.source::text AS source, false AS archived
      FROM ${tasks} t JOIN eligible_projects p ON p.id = t.project_id
      WHERE t.created_at BETWEEN ${window} AND NOT ${patHost}
      UNION ALL
      SELECT p.account_id, t.task_id, t.kind, t.source::text, true
      FROM ${analyticsArchivedTasks} t JOIN eligible_projects p ON p.id = t.project_id
      WHERE t.created_at BETWEEN ${window}
    ), task_totals AS (
      SELECT account_id, count(*) AS total FROM recent_tasks GROUP BY account_id
    ), selected_accounts AS MATERIALIZED (
      SELECT a.id, coalesce(tt.total, 0) AS tasks_created_7d
      FROM eligible_accounts a LEFT JOIN task_totals tt ON tt.account_id = a.id
      ORDER BY tasks_created_7d DESC, a.id ASC LIMIT 100
    ), selected_projects AS MATERIALIZED (
      SELECT p.* FROM eligible_projects p JOIN selected_accounts a ON a.id = p.account_id
    ), worker_and_validation_counts AS (
      SELECT t.account_id, count(*) FILTER (WHERE worker) AS tasks_with_worker_7d,
        count(*) FILTER (WHERE NOT worker) AS tasks_without_worker_7d,
        count(*) FILTER (WHERE validated) AS tasks_validated_7d
      FROM (
        SELECT rt.account_id,
          EXISTS (
            SELECT 1 FROM ${agents} a JOIN ${roles} r ON r.id = a.role_id
            WHERE a.task_id = t.id AND a.source = 'runtime' AND a.last_spawn_at IS NOT NULL
              AND NOT r.is_validator
              AND NOT (t.workflow_id IS NOT NULL AND a.wire_name = 'coordinator')
          ) AS worker,
          EXISTS (
            SELECT 1 FROM ${validations} v WHERE v.task_id = t.id AND v.status = 'completed'
          ) AS validated
        FROM recent_tasks rt JOIN selected_accounts a ON a.id = rt.account_id
        JOIN ${tasks} t ON NOT rt.archived AND t.id = rt.id
        UNION ALL
        SELECT rt.account_id,
          EXISTS (
            SELECT 1 FROM ${analyticsArchivedAgents} a
            WHERE a.task_id = rt.id AND a.last_spawn_at IS NOT NULL
              AND NOT a.role_is_validator AND NOT a.role_is_coordinator
          ),
          t.validated
        FROM recent_tasks rt JOIN selected_accounts a ON a.id = rt.account_id
        JOIN ${analyticsArchivedTasks} t ON rt.archived AND t.task_id = rt.id
      ) t GROUP BY t.account_id
    ), launched AS (
      SELECT p.account_id, coalesce(a.agent_config->>'type', 'other') AS adapter
      FROM ${agents} a JOIN ${tasks} t ON t.id = a.task_id
      JOIN selected_projects p ON p.id = t.project_id
      WHERE a.source = 'runtime' AND a.last_spawn_at BETWEEN ${window} AND NOT ${patHost}
      UNION ALL
      SELECT p.account_id, coalesce(a.adapter_type, 'other')
      FROM ${analyticsArchivedAgents} a JOIN ${analyticsArchivedTasks} t ON t.task_id = a.task_id
      JOIN selected_projects p ON p.id = t.project_id
      WHERE a.last_spawn_at BETWEEN ${window} AND t.created_at IS NOT NULL
    ), launch_counts AS (
      SELECT account_id, jsonb_object_agg(adapter, n) AS counts
      FROM (SELECT account_id, adapter, count(*) AS n FROM launched GROUP BY account_id, adapter) g
      GROUP BY account_id
    ), integration_counts AS (
      SELECT account_id, jsonb_object_agg(provider, n) AS counts
      FROM (
        SELECT i.account_id, i.provider, count(*) AS n
        FROM ${accountIntegrations} i JOIN selected_accounts a ON a.id = i.account_id
        WHERE i.disabled_at IS NULL AND i.teardown_pending_at IS NULL AND i.provider <> 'git_pat'
        GROUP BY i.account_id, i.provider
      ) g GROUP BY account_id
    ), recent_selected_tasks AS MATERIALIZED (
      SELECT t.* FROM recent_tasks t JOIN selected_accounts a ON a.id = t.account_id
    ), task_kind_counts AS (
      SELECT account_id, jsonb_object_agg(kind, n) AS counts
      FROM (
        SELECT account_id, coalesce(kind, 'other') AS kind, count(*) AS n
        FROM recent_selected_tasks GROUP BY account_id, coalesce(kind, 'other')
      ) g GROUP BY account_id
    ), task_source_counts AS (
      SELECT account_id, jsonb_object_agg(source, n) AS counts
      FROM (
        SELECT account_id, coalesce(source, 'other') AS source, count(*) AS n
        FROM recent_selected_tasks GROUP BY account_id, coalesce(source, 'other')
      ) g GROUP BY account_id
    ), project_counts AS (
      SELECT account_id, count(*) FILTER (WHERE memory_enabled) AS memory_on,
        count(*) FILTER (WHERE NOT memory_enabled) AS memory_off,
        count(*) FILTER (WHERE has_repo) AS with_repo,
        count(*) FILTER (WHERE NOT has_repo) AS without_repo,
        count(*) FILTER (WHERE task_data_retention_days IS NOT NULL) AS retention_on,
        count(*) FILTER (WHERE task_data_retention_days IS NULL) AS retention_off
      FROM selected_projects GROUP BY account_id
    ), membership_counts AS (
      SELECT a.id,
        count(DISTINCT m.user_id) FILTER (WHERE EXISTS (
          SELECT 1 FROM ${sessions} s
          WHERE s.user_id = m.user_id AND s.updated_at BETWEEN ${window}
        )) AS active_users_7d,
        count(DISTINCT m.user_id) FILTER (WHERE EXISTS (
          SELECT 1 FROM ${userPushSubscriptions} s WHERE s.user_id = m.user_id
        )) AS users_with_push_subscription
      FROM selected_accounts a JOIN ${members} m ON m.organization_id = a.id
      GROUP BY a.id
    ), loop_counts AS (
      SELECT p.account_id, count(*) AS n FROM ${projectLoops} l
      JOIN selected_projects p ON p.id = l.project_id
      WHERE l.enabled AND l.deleted_at IS NULL GROUP BY p.account_id
    ), schedule_counts AS (
      SELECT s.account_id, count(*) AS n FROM ${projectSubscriptions} s
      JOIN selected_projects p ON p.id = s.project_id
      WHERE s.provider = 'schedule' AND s.enabled GROUP BY s.account_id
    ), document_counts AS (
      SELECT account_id, count(*) AS n FROM (
        SELECT p.account_id FROM ${documents} d JOIN selected_projects p ON p.id = d.project_id
        WHERE d.state = 'live' AND d.created_at BETWEEN ${window}
        UNION ALL
        SELECT p.account_id FROM ${analyticsArchivedDocuments} d
        JOIN selected_projects p ON p.id = d.project_id WHERE d.created_at BETWEEN ${window}
      ) d GROUP BY account_id
    ), metrics AS (
      SELECT a.id, a.tasks_created_7d, coalesce(m.active_users_7d, 0) AS active_users_7d,
        coalesce(m.users_with_push_subscription, 0) AS users_with_push_subscription,
        launch.counts AS launched_agents_7d_by_adapter,
        integrations.counts AS integrations_connected_by_provider,
        kinds.counts AS tasks_by_kind_7d, sources.counts AS tasks_by_source_7d,
        coalesce(w.tasks_with_worker_7d, 0) AS tasks_with_worker_7d,
        coalesce(w.tasks_without_worker_7d, 0) AS tasks_without_worker_7d,
        coalesce(w.tasks_validated_7d, 0) AS tasks_validated_7d,
        coalesce(p.memory_on, 0) AS projects_memory_on,
        coalesce(p.memory_off, 0) AS projects_memory_off,
        coalesce(p.with_repo, 0) AS projects_with_repo,
        coalesce(p.without_repo, 0) AS projects_without_repo,
        coalesce(p.retention_on, 0) AS projects_retention_on,
        coalesce(p.retention_off, 0) AS projects_retention_off,
        coalesce(l.n, 0) AS loops_enabled, coalesce(s.n, 0) AS schedules_enabled,
        coalesce(d.n, 0) AS documents_created_7d
      FROM selected_accounts a
      LEFT JOIN membership_counts m ON m.id = a.id
      LEFT JOIN launch_counts launch ON launch.account_id = a.id
      LEFT JOIN integration_counts integrations ON integrations.account_id = a.id
      LEFT JOIN task_kind_counts kinds ON kinds.account_id = a.id
      LEFT JOIN task_source_counts sources ON sources.account_id = a.id
      LEFT JOIN worker_and_validation_counts w ON w.account_id = a.id
      LEFT JOIN project_counts p ON p.account_id = a.id
      LEFT JOIN loop_counts l ON l.account_id = a.id
      LEFT JOIN schedule_counts s ON s.account_id = a.id
      LEFT JOIN document_counts d ON d.account_id = a.id
    )
    SELECT (SELECT count(*) FROM eligible_accounts) AS total,
      coalesce(jsonb_agg(to_jsonb(metrics) ORDER BY tasks_created_7d DESC, id ASC), '[]') AS selected
    FROM metrics
  `);
  const result = rows[0];
  if (!result) throw new Error("Missing telemetry account counts");
  return result;
}

export interface CollectHeartbeatOptions {
  env: TelemetryEnv;
  now?: Date;
  afterSnapshot?: () => Promise<void>;
}

export async function collectHeartbeat(
  db: AppDb,
  settings: Pick<TelemetrySettingValue, "instance_id" | "salt">,
  { env, now, afterSnapshot }: CollectHeartbeatOptions,
): Promise<HeartbeatV1> {
  return db.transaction(
    async (tx) => {
      const clock = await tx.execute<{ at: string }>(sql`SELECT transaction_timestamp() AS at`);
      const snapshot = clock.rows[0];
      if (!snapshot) throw new Error("Missing telemetry snapshot time");
      await afterSnapshot?.();
      const at = now ?? new Date(snapshot.at);
      const from = new Date(at.getTime() - SEVEN_DAYS_MS).toISOString();
      const to = at.toISOString();
      const { total, selected } = await collectAccounts(tx, from, to);
      const { rows } = await tx.execute<{ kind: string; n: string }>(sql`
      SELECT CASE WHEN assignee_user_id IS NULL THEN 'shared' ELSE 'dedicated' END AS kind, count(*) AS n FROM ${runtimes}
      WHERE connected_at BETWEEN ${from}::timestamptz AND ${to}::timestamptz
      GROUP BY kind
    `);
      const auth = await getLoginProviderFlags(tx);
      const ownerCounts = Object.fromEntries(rows.map((row) => [row.kind, Number(row.n)]));
      const accountsCount = Number(total);

      return heartbeatSchemaV1.parse({
        schema_version: TELEMETRY_SCHEMA_VERSION,
        instance_id: settings.instance_id,
        app_version: telemetryAppVersion(env),
        deploy_mode: telemetryDeployMode(env),
        accounts_count: accountsCount,
        accounts_truncated: accountsCount > 100,
        runtimes_connected_7d: Object.values(ownerCounts).reduce((sum, n) => sum + n, 0),
        runtimes_connected_7d_by_owner_type: mapCounts(
          ownerCounts,
          RUNTIME_OWNER_TYPES_V1,
          RUNTIME_OWNER_TYPE_MAP_V1,
        ),
        auth_password: true,
        auth_github: auth.github,
        auth_gitlab_com: auth.gitlabCom,
        auth_gitlab_self_hosted: auth.gitlabSelfHosted,
        github_app_configured: auth.github,
        accounts: selected.map(({ id, ...counts }) => ({
          ...counts,
          account_tid: accountTid(settings.salt, id),
          launched_agents_7d_by_adapter: mapCounts(
            counts.launched_agents_7d_by_adapter,
            ADAPTERS_V1,
            ADAPTER_MAP_V1,
          ),
          integrations_connected_by_provider: mapCounts(
            counts.integrations_connected_by_provider,
            INTEGRATION_PROVIDERS_V1,
            INTEGRATION_PROVIDER_MAP_V1,
          ),
          tasks_by_kind_7d: mapCounts(counts.tasks_by_kind_7d, TASK_KINDS_V1, TASK_KIND_MAP_V1),
          tasks_by_source_7d: mapCounts(
            counts.tasks_by_source_7d,
            TASK_SOURCES_V1,
            TASK_SOURCE_MAP_V1,
          ),
        })),
      });
    },
    { isolationLevel: "repeatable read", accessMode: "read only" },
  );
}
