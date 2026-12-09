import { lockRuntimeForRouting } from "@/server/engine/runtime-dispatchability";
import { slackSeedDefinitions } from "./seed-definitions";
import { seedTargetPendingSql } from "../routing/seed-state";
import { assertLoopMetadataPrepared } from "../routing/metadata-authority";
import { assertNormalWorkProjectAuthorityHeld } from "@/server/db/normal-work-authority";
import { assertAccountNotDeletingAuthorityHeld } from "@/server/db/account-deletion-authority";
import { and, asc, eq, gt, isNull, or, isNotNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  accountIntegrationProjects,
  projectIntegrations,
  workflows,
} from "@/server/db/schema";
import { lockProviderSystemBindingContext } from "@/server/integrations/access";
import type { IntegrationProvider } from "@/server/integrations/routing/registry";
import { setConnectionDefaultProject } from "@/server/integrations/routing/admission";
import { seedProjectLoopCatalog } from "@/server/integrations/routing/loop-publication";

/** Advance whenever the authored Slack seed set changes. */
export const SLACK_SEED_CATALOG_VERSION = 1;

export const seedLoops: NonNullable<IntegrationProvider["seedLoops"]> = async (tx, target) => {
  assertLoopMetadataPrepared(tx, target.projectId, {
    provider: "slack",
    authorityConfig: { connectionId: target.connection.connectionKey },
  });
  await assertAccountNotDeletingAuthorityHeld(tx, target.connection.accountId);
  await assertNormalWorkProjectAuthorityHeld(tx, target.projectId);
  const [row] = await tx
    .select({ integration: accountIntegrations, binding: projectIntegrations })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
    )
    .where(
      and(
        eq(accountIntegrations.id, target.connection.connectionKey),
        eq(accountIntegrations.accountId, target.connection.accountId),
        eq(accountIntegrations.provider, "slack"),
        eq(projectIntegrations.projectId, target.projectId),
      ),
    )
    .limit(1);
  if (!row) throw new Error("slack_seed_binding_unavailable");
  const context = await lockProviderSystemBindingContext(tx, {
    accountIntegrationId: row.integration.id,
    bindingId: row.binding.id,
    projectId: target.projectId,
    provider: "slack",
    lifecycleRevision: row.integration.lifecycleRevision,
    accessRevision: row.integration.accessRevision,
    bindingRevision: row.binding.bindingRevision,
  });
  if (!context) throw new Error("slack_seed_binding_unavailable");
  await setConnectionDefaultProject(tx, target.connection, context.integration.defaultProjectId);
  const [workflow] = await tx
    .select()
    .from(workflows)
    .where(eq(workflows.id, context.binding.workflowId))
    .limit(1)
    .for("share");
  if (
    !workflow ||
    workflow.projectId !== target.projectId ||
    workflow.deletedAt !== null ||
    workflow.isManagerWorkflow ||
    workflow.isGoalWorkflow
  )
    throw new Error("slack_seed_workflow_unavailable");
  if (context.binding.runtimeId !== null) {
    const runtime = await lockRuntimeForRouting(tx, {
      runtimeId: context.binding.runtimeId,
      projectId: target.projectId,
      accountId: target.connection.accountId,
      actorUserId: null,
      creatorUserId: context.binding.createdBy,
    });
    if (runtime.kind === "blocked") throw new Error(runtime.reason);
  }
  await seedProjectLoopCatalog(
    tx,
    slackSeedDefinitions(
      target.projectId,
      context.binding.createdBy,
      workflow.id,
      context.binding.runtimeId,
      row.integration.id,
    ),
    context.binding.createdBy,
  );
  return "published";
};

export function slackSeedTargetsQuery(
  db: AppDb,
  input: Parameters<NonNullable<IntegrationProvider["listSeedTargets"]>>[1],
  limit: number,
) {
  // Seek each enabled Slack installation's binding page, then merge using the
  // public binding-id cursor. A row beyond a per-installation page also lies
  // beyond the global page.
  const bindingPage = db
    .select({
      id: projectIntegrations.id,
      projectId: projectIntegrations.projectId,
      createdBy: projectIntegrations.createdBy,
    })
    .from(projectIntegrations)
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(
          accountIntegrationProjects.accountIntegrationId,
          projectIntegrations.accountIntegrationId,
        ),
        eq(accountIntegrationProjects.projectId, projectIntegrations.projectId),
      ),
    )
    .where(
      and(
        eq(projectIntegrations.accountIntegrationId, accountIntegrations.id),
        input.projectId ? eq(projectIntegrations.projectId, input.projectId) : undefined,
        input.includeSettled
          ? undefined
          : seedTargetPendingSql(
              projectIntegrations.projectId,
              "slack",
              accountIntegrations.id,
              SLACK_SEED_CATALOG_VERSION,
            ),
        isNull(projectIntegrations.disabledAt),
        input.cursor ? gt(projectIntegrations.id, input.cursor) : undefined,
        or(
          eq(accountIntegrations.accessMode, "all_projects"),
          isNotNull(accountIntegrationProjects.projectId),
        ),
      ),
    )
    .orderBy(asc(projectIntegrations.id))
    .limit(limit + 1)
    .as("seed_binding_page");
  // Cap each installation at one page before merging on the original binding id order.
  return db
    .select({
      id: bindingPage.id,
      accountId: accountIntegrations.accountId,
      installationId: accountIntegrations.id,
      projectId: bindingPage.projectId,
      createdBy: bindingPage.createdBy,
    })
    .from(accountIntegrations)
    .innerJoinLateral(bindingPage, sql`true`)
    .where(and(eq(accountIntegrations.provider, "slack"), isNull(accountIntegrations.disabledAt)))
    .orderBy(asc(bindingPage.id))
    .limit(limit + 1);
}

/** Stable binding-id keyset pages keep reconciliation bounded. */
export const listSeedTargets: NonNullable<IntegrationProvider["listSeedTargets"]> = async (
  db: AppDb,
  input,
) => {
  const limit = Math.max(1, Math.min(500, input.limit));
  const rows = await slackSeedTargetsQuery(db, input, limit);
  const page = rows.slice(0, limit);
  return {
    targets: page.map((row) => ({
      connection: {
        accountId: row.accountId,
        provider: "slack",
        connectionKey: row.installationId,
      },
      projectId: row.projectId,
      createdBy: row.createdBy,
    })),
    nextCursor: rows.length > limit ? (page.at(-1)?.id ?? null) : null,
  };
};
