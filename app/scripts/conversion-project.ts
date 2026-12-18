import { sql } from "drizzle-orm";
import { integer, jsonb, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { ForgeAutomation } from "@/lib/forge-automation";
import type { WebhookBotDenied, WebhookSetupFailure } from "@/server/db/json-types";
import type { GitProvider } from "@/server/db/schema";
import type { Tx } from "./convert-pins";

// Only columns read or cleared between repository_owners and remote_forge_seed_scopes.
// This mapping is private to the stopped copy, not part of schema generation.
export const conversionProjects = pgTable("projects", {
  id: text("id").notNull(),
  accountId: text("account_id").notNull(),
  repoUrl: text("repo_url"),
  defaultBranch: text("default_branch"),
  gitProvider: text("git_provider").$type<GitProvider>(),
  forgeRepoId: text("forge_repo_id"),
  forgeAutomation: jsonb("forge_automation").$type<ForgeAutomation>(),
  forgeAutomationEpoch: text("forge_automation_epoch").notNull(),
  gitTokenLogin: text("git_token_login"),
  gitTokenEmail: text("git_token_email"),
  webhookSecret: text("webhook_secret_ciphertext"),
  webhookId: text("webhook_id"),
  webhookCutoverIntegrationId: text("webhook_cutover_integration_id"),
  webhookEventsVersion: integer("webhook_events_version").notNull(),
  webhookIntegrationId: text("webhook_integration_id"),
  webhookReplacementPendingAt: timestamp("webhook_replacement_pending_at", { withTimezone: true }),
  webhookBotDenied: jsonb("webhook_bot_denied").$type<WebhookBotDenied>(),
  webhookSetupFailure: jsonb("webhook_setup_failure").$type<WebhookSetupFailure>(),
});

export const projectTokenName = "git_token";

// Only validated GitHub roots reach this lookup. App candidates all have equal
// rank and match by immutable ID even after a rename. Signing affects readiness,
// not credential choice. PAT presence here is independent of envelope eligibility.
export async function conversionHookMode(tx: Tx, project: typeof conversionProjects.$inferSelect) {
  const {
    rows: [choice],
  } = await tx.execute<{ apps: number; pat: boolean }>(sql`
    select count(*)::int as apps, exists (
      select from secrets where scope='project' and scope_id=${project.id} and name=${projectTokenName}
    ) as pat
    from account_integrations i
    where i.account_id=${project.accountId} and i.provider='github_app' and i.id<>''
      and i.disabled_at is null and i.health_error is null and i.config->>'suspendedAt' is null
      and (i.access_mode='all_projects' or exists (
        select from account_integration_projects g
        where g.account_integration_id=i.id and g.project_id=${project.id}
      ))
      and ${project.repoUrl}::text ~* '^https?://(www[.])?github[.]com(:443)?/[a-z0-9_.-]+/[a-z0-9_.-]+/?$'
      and i.coverage @> jsonb_build_array(jsonb_build_object('repoId', ${project.forgeRepoId}::text))
  `);
  if (!choice) throw new Error("Missing hook selection");
  if (choice.apps === 1) return "app";
  if (!project.webhookCutoverIntegrationId) return "none";
  return choice.apps === 0 && choice.pat ? "restore" : "waiting";
}
