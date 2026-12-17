import { and, eq, isNotNull, isNull } from "drizzle-orm";
import type { Notice } from "@/lib/notices";
import type { WebhookSetupFailureCode } from "@/server/db/json-types";
import { remoteConnections } from "@/server/git/remote-connection";
import { members, projects, projectGitRemotes as remotes } from "@/server/db/schema";
import { projectAccessSql } from "@/server/db/normal-work-authority";
import { loadProjectHookMode } from "@/server/git/github-app/project-hook-mode";
import type { NoticeContext, NoticeSource } from "@/server/notices/types";

function failureDetails(
  code: WebhookSetupFailureCode,
  provider: "GitHub" | "GitLab",
  host: string,
) {
  switch (code) {
    case "token_invalid":
      return [
        "The token was rejected or has expired.",
        "Save a new token in Repository & Git, then click Register.",
      ];
    case "token_permission":
      return [
        "The token doesn't have permission to register the webhook.",
        provider === "GitHub"
          ? "Use a token from a repository admin with webhook permission (classic: repo or admin:repo_hook; fine-grained: Webhooks read and write), save it in Repository & Git, then click Register."
          : "Use a token with the api scope from a project Maintainer, then click Register.",
      ];
    case "repo_not_found":
      return [
        "The repository is missing, or the token can't see it.",
        "Check that the repository exists and that the token's owner has admin access, then click Register.",
      ];
    case "provider_rejected":
      return [
        `${provider} rejected the webhook.`,
        "Check the repository's existing webhooks, then click Register.",
      ];
    case "rate_limited":
      return [`${provider} rate limited the request.`, "Click Register in a few minutes."];
    case "token_missing":
      return [
        "No token is available to register the webhook.",
        "Add a personal access token with webhook permission in Repository & Git, then click Register.",
      ];
    case "bot_denied":
      return [
        "The GitLab bot doesn't have permission to register the webhook.",
        "Make the GitLab bot a Maintainer of the project, click Refresh on the GitLab bot integration in Organization settings → Integrations, then click Register — or add a project token in Repository & Git.",
      ];
    case "connection_problem":
      return [
        "The repository connection isn't ready.",
        "Fix the problem shown in Repository & Git, then click Register.",
      ];
    case "runtime_unavailable":
      return [
        "No eligible runtime is connected.",
        `Connect a runtime that can reach ${host}, then click Register.`,
      ];
    case "public_origin":
      return [
        "The public URL is missing or invalid.",
        "Set UNC_PUBLIC_URL to this instance's public URL, then click Register.",
      ];
    case "unknown":
      return ["Webhook registration failed.", "Click Register to retry."];
  }
}

async function run({ accountId, db, userId }: NoticeContext): Promise<Notice[]> {
  if (!accountId) return [];
  const { appRouter } = await import("@/server/trpc/router");
  const { remoteSurfaces } = await import("@/server/trpc/routers/remote-cutover");
  if (remoteSurfaces(appRouter._def.procedures).remotes) {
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
      const [cause] = failureDetails(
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
  const rows = await db
    .select({
      id: projects.id,
      slug: projects.slug,
      repoUrl: projects.repoUrl,
      provider: projects.gitProvider,
      failure: projects.webhookSetupFailure,
    })
    .from(projects)
    .innerJoin(
      members,
      and(eq(members.organizationId, projects.accountId), eq(members.userId, userId)),
    )
    .where(
      and(
        eq(projects.accountId, accountId),
        isNotNull(projects.repoUrl),
        isNull(projects.webhookId),
        isNotNull(projects.webhookSetupFailure),
        projectAccessSql(projects.id),
      ),
    )
    .orderBy(projects.slug, projects.id);
  const notices: Notice[] = [];
  for (const project of rows) {
    if (!project.repoUrl || !project.failure) continue;
    if ((await loadProjectHookMode(db, project.id))?.mode === "app") continue;
    const provider = project.provider === "gitlab" ? "GitLab" : "GitHub";
    const repoUrl = URL.parse(project.repoUrl);
    const path = repoUrl?.pathname.replace(/^\/+|\/+$/g, "").replace(/\.git$/, "");
    const { code } = project.failure;
    const [cause, fix] = failureDetails(code, provider, repoUrl?.host ?? "the repository host");
    notices.push({
      key: `webhookRegistrationFailed:${accountId}:${project.id}`,
      kind: "webhookRegistrationFailed",
      level: "warning",
      fingerprint: code,
      message: `${project.slug} (${path ?? "linked repository"}): ${cause} Until it's registered, ${provider} events won't reach unc: loops started from issues, pull requests, comments and reviews, CI/deployment/release follow-ups, and replies on linked issues and PRs. ${fix}`,
      action: {
        type: "projectSettings",
        projectId: project.id,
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
