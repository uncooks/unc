import {
  resolveIntegrationUser,
  type IntegrationUserLookupFence,
} from "@/server/git/integration-user-lookup";
import { GitProviderError } from "@/server/git/errors";
import { ensureEntityName } from "./entity-names";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  accountIntegrations,
  accountIntegrationEntities,
  projectIntegrations,
  projectWakeBots,
  projects,
} from "@/server/db/schema";
import { resolveAccessibleIntegration } from "./access";
import { loadSlackAccountIntegration, recordSlackBotId } from "./slack/provider-storage";
import { defaultAccountSlackClientFactory } from "./slack/client";

import { MAX_PROJECT_WAKE_BOTS } from "./routing/wake-bots";
interface ResolvedBot {
  userId: string;
  name: string;
}

/** Member-safe identity labels, never provider credentials. */
export async function listProjectWakeBots(db: AppDb | Tx, projectId: string) {
  return db
    .select({
      entityId: accountIntegrationEntities.id,
      name: accountIntegrationEntities.name,
      accountIntegrationId: accountIntegrationEntities.accountIntegrationId,
    })
    .from(projectWakeBots)
    .innerJoin(
      accountIntegrationEntities,
      eq(accountIntegrationEntities.id, projectWakeBots.entityId),
    )
    .where(eq(projectWakeBots.projectId, projectId));
}

async function requireIntegration(db: AppDb | Tx, projectId: string, integrationId: string) {
  const [parent] = await db
    .select({ provider: accountIntegrations.provider })
    .from(accountIntegrations)
    .where(eq(accountIntegrations.id, integrationId))
    .limit(1);
  if (!parent || !["slack", "github_app", "gitlab_bot"].includes(parent.provider))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Wake bots require a Slack or Forge integration",
    });
  const integration = await resolveAccessibleIntegration(db, {
    projectId,
    accountIntegrationId: integrationId,
    provider: parent.provider,
  });
  if (!integration)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Integration is not accessible to this project",
    });
  if (parent.provider === "slack") {
    const [binding] = await db
      .select({ id: projectIntegrations.id })
      .from(projectIntegrations)
      .where(
        and(
          eq(projectIntegrations.accountIntegrationId, integrationId),
          eq(projectIntegrations.projectId, projectId),
          eq(projectIntegrations.accountId, integration.accountId),
          isNull(projectIntegrations.disabledAt),
        ),
      )
      .limit(1);
    if (!binding)
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Slack integration has no active project binding",
      });
  }
  return integration;
}

async function resolveSlackBotNames(
  db: AppDb,
  expected: IntegrationUserLookupFence,
  names: string[],
): Promise<ResolvedBot[]> {
  if (!names.length) return [];
  const installation = await loadSlackAccountIntegration(db, expected.id);
  if (!installation)
    throw new TRPCError({ code: "NOT_FOUND", message: "Slack installation not found" });
  if (
    installation.accountId !== expected.accountId ||
    installation.lifecycleRevision !== expected.lifecycleRevision ||
    installation.accessRevision !== expected.accessRevision
  )
    throw new TRPCError({
      code: "CONFLICT",
      message: "Integration changed during bot lookup; retry",
    });
  const client = defaultAccountSlackClientFactory(installation);
  const auth = await client.authTest();
  if (
    !auth.bot_id ||
    auth.user_id !== installation.botUserId ||
    (auth.is_enterprise_install !== true && auth.team_id !== installation.externalWorkspaceId)
  )
    throw new TRPCError({ code: "BAD_REQUEST", message: "Slack bot identity unavailable" });
  if (
    !(await recordSlackBotId(
      db,
      {
        accountIntegrationId: installation.id,
        accountId: installation.accountId,
        lifecycleRevision: installation.lifecycleRevision,
        accessRevision: installation.accessRevision,
      },
      auth.bot_id,
    ))
  )
    throw new TRPCError({ code: "CONFLICT", message: "Slack integration changed; retry" });
  const matches = new Map<string, Map<string, ResolvedBot>>();
  for (const name of names) matches.set(name.toLowerCase(), new Map());
  let cursor: string | undefined;
  // An incomplete directory cannot prove a handle is unique.
  for (let page = 0; page < 250; page++) {
    const result = await client.usersList({
      cursor,
      limit: 200,
      ...(auth.is_enterprise_install === true ? { teamId: installation.externalWorkspaceId } : {}),
    });
    for (const user of result.members) {
      if (!user.name || !user.is_bot || user.deleted) continue;
      matches.get(user.name.toLowerCase())?.set(user.id, { userId: user.id, name: user.name });
    }
    if (!result.nextCursor) {
      return names.map((name) => {
        const found = [...(matches.get(name.toLowerCase())?.values() ?? [])];
        const resolved = found[0];
        if (found.length !== 1 || !resolved)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Bot @${name} is unknown or ambiguous`,
          });
        return resolved;
      });
    }
    cursor = result.nextCursor;
  }
  throw new TRPCError({
    code: "BAD_REQUEST",
    message: "Slack bot directory is too large to resolve names safely",
  });
}

export interface SetWakeBotsInput {
  projectId: string;
  accountIntegrationId: string;
  keep: string[];
  add: string[];
}

/** Resolve outside the write transaction, then fence approval and replace only this installation. */
export async function setProjectWakeBots(db: AppDb, input: SetWakeBotsInput) {
  const integration = await requireIntegration(db, input.projectId, input.accountIntegrationId);
  const names = [...new Set(input.add.map((name) => name.trim().replace(/^@/, "")))];
  if (names.some((name) => !name || name.length > 256))
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid bot name" });
  const resolved =
    integration.provider === "slack"
      ? await resolveSlackBotNames(db, integration, names)
      : await resolveForgeBotNames(db, integration, names);
  return db.transaction(async (tx) => {
    // Integration access mutations hold this row exclusively; it fences grant/credential changes.
    const [locked] = await tx
      .select({
        lifecycle: accountIntegrations.lifecycleRevision,
        access: accountIntegrations.accessRevision,
      })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, integration.id))
      .for("share");
    if (
      !locked ||
      locked.lifecycle !== integration.lifecycleRevision ||
      locked.access !== integration.accessRevision
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "Integration changed during bot lookup; retry",
      });
    const [project] = await tx
      .select({ accountId: projects.accountId })
      .from(projects)
      .where(eq(projects.id, input.projectId))
      .for("update");
    if (!project || project.accountId !== integration.accountId)
      throw new TRPCError({ code: "FORBIDDEN", message: "Integration belongs to another account" });
    await requireIntegration(tx, input.projectId, integration.id);
    const existing = await tx
      .select({ id: accountIntegrationEntities.id })
      .from(projectWakeBots)
      .innerJoin(
        accountIntegrationEntities,
        eq(accountIntegrationEntities.id, projectWakeBots.entityId),
      )
      .where(
        and(
          eq(projectWakeBots.projectId, input.projectId),
          eq(accountIntegrationEntities.accountIntegrationId, integration.id),
          eq(accountIntegrationEntities.kind, "user"),
        ),
      );
    const existingIds = new Set(existing.map((row) => row.id));
    if (input.keep.some((id) => !existingIds.has(id)))
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Kept bot is not approved for this integration",
      });
    const selected = new Set(input.keep);
    for (const bot of resolved) {
      await ensureEntityName(
        tx,
        { accountIntegrationId: integration.id, kind: "user", externalId: bot.userId },
        bot.name,
      );
      const [entity] = await tx
        .select({ id: accountIntegrationEntities.id })
        .from(accountIntegrationEntities)
        .where(
          and(
            eq(accountIntegrationEntities.accountIntegrationId, integration.id),
            eq(accountIntegrationEntities.kind, "user"),
            eq(accountIntegrationEntities.externalId, bot.userId),
          ),
        )
        .limit(1);
      if (!entity) throw new Error("Bot entity upsert did not retain an identity");
      selected.add(entity.id);
    }
    if (existingIds.size)
      await tx
        .delete(projectWakeBots)
        .where(
          and(
            eq(projectWakeBots.projectId, input.projectId),
            inArray(projectWakeBots.entityId, [...existingIds]),
          ),
        );
    const [count] = await tx
      .select({ value: sql<number>`count(*)::int` })
      .from(projectWakeBots)
      .where(eq(projectWakeBots.projectId, input.projectId));
    if ((count?.value ?? 0) + selected.size > MAX_PROJECT_WAKE_BOTS)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "A project can approve at most 50 wake bots",
      });
    if (selected.size)
      await tx
        .insert(projectWakeBots)
        .values([...selected].map((entityId) => ({ projectId: input.projectId, entityId })));
    return listProjectWakeBots(tx, input.projectId);
  });
}

async function resolveForgeBotNames(
  db: AppDb,
  expected: IntegrationUserLookupFence,
  names: string[],
): Promise<ResolvedBot[]> {
  const result: ResolvedBot[] = [];
  for (const name of names) {
    try {
      const user = await resolveIntegrationUser(db, expected, name);
      result.push({ userId: user.userId, name: user.login });
    } catch (error) {
      if (
        error instanceof GitProviderError &&
        (error.errorClass === "not_found" || error.errorClass === "ambiguous")
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Bot ${name} is unknown or ambiguous`,
          cause: error,
        });
      throw error;
    }
  }
  return result;
}
