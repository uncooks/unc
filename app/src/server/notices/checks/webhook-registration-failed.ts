import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Notice } from "@/lib/notices";
import type { WebhookSetupFailureCode } from "@/server/db/json-types";
import { remoteConnections } from "@/server/git/remote-connection";
import { members, projects, projectGitRemotes as remotes } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import type { NoticeContext, NoticeSource } from "@/server/notices/types";

function failureMessage(
  code: WebhookSetupFailureCode,
  provider: "GitHub" | "GitLab",
  host: string,
) {
  switch (code) {
    case "token_invalid":
      return "The token was rejected or expired. Verify a replacement in Organization settings → Integrations.";
    case "token_permission":
      return "The token does not have permission to register the webhook.";
    case "repo_not_found":
      return "The repository is missing, or the token cannot see it.";
    case "provider_rejected":
      return `${provider} rejected the webhook.`;
    case "rate_limited":
      return `${provider} rate limited the request. Try again in a few minutes.`;
    case "token_missing":
      return "No token is available to register the webhook. Verify a token in Organization settings → Integrations.";
    case "bot_denied":
      return "The GitLab bot needs Maintainer to register a webhook. Update its role and refresh the integration.";
    case "connection_problem":
      return "The repository connection is not ready.";
    case "runtime_unavailable":
      return `No eligible runtime can reach ${host}.`;
    case "public_origin":
      return "The public URL (UNC_PUBLIC_URL) is missing or invalid.";
    case "unknown":
      return "Webhook registration failed.";
  }
}

async function run({ accountId, db, userId }: NoticeContext): Promise<Notice[]> {
  if (!accountId) return [];
  const failures = await db
    .select({
      accountId: remotes.accountId,
      remoteId: remotes.id,
      projectId: projects.id,
      slug: projects.slug,
      name: remotes.name,
      provider: remotes.gitProvider,
      providerUrl: remotes.repoUrl,
      failure: remotes.webhookSetupFailure,
    })
    .from(remotes)
    .innerJoin(
      projects,
      and(eq(projects.id, remotes.projectId), eq(projects.accountId, remotes.accountId)),
    )
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(
      and(
        eq(projects.accountId, accountId),
        projectAccessSql(projects.id),
        eq(remotes.state, "attached"),
        isNull(remotes.webhookId),
        isNotNull(remotes.webhookSetupFailure),
      ),
    )
    .orderBy(projects.slug, remotes.name, remotes.id);
  if (!failures.length) return [];
  const connections = await remoteConnections(db, failures);
  const notices: Notice[] = [];
  for (const [i, row] of failures.entries()) {
    if (!row.failure || connections[i]?.kind === "github_app") continue;
    const { code } = row.failure;
    const cause = failureMessage(
      code,
      row.provider === "gitlab" ? "GitLab" : "GitHub",
      new URL(row.providerUrl).host,
    );
    notices.push({
      key: `webhookRegistrationFailed:${accountId}:${row.projectId}:${row.remoteId}`,
      kind: "webhookRegistrationFailed",
      level: "warning",
      fingerprint: code,
      message: `${row.slug} (${row.name}): ${cause} Review Webhook in Repository & Git. Check the original connection in Integrations.`,
      action: {
        type: "projectSettings",
        projectId: row.projectId,
        remoteId: row.remoteId,
        tab: "general",
        focus: "webhook",
        label: "Open webhook settings",
      },
    });
  }
  return notices;
}

export const webhookRegistrationFailedSource: NoticeSource = {
  kinds: ["webhookRegistrationFailed"],
  run,
};
