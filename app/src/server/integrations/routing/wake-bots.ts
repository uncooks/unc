import { RoutingRefusal } from "./settlement";
import { and, eq, isNull } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrations,
  accountIntegrationEntities,
  projectWakeBots,
  projects,
  members,
  projectLoopRevisions,
  taskBotWakes,
  integrationInboxDeliveries,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { resolveAccessibleIntegration } from "../access";
import { inboxForgeRoutingAuthority } from "../forge/sender";
import type { InboxOccurrence } from "./registry";
import { evaluateCandidateTrigger } from "./filter";
import { senderLinkingBlocksTrigger } from "./sender-linking";

/** Authenticated connection identity, never a project-wide installation guess. */
function botIntegration(inbox: InboxOccurrence) {
  if (inbox.provider === "slack") return { id: inbox.connectionKey, provider: "slack" as const };
  if (inbox.provider !== "github" && inbox.provider !== "gitlab") return null;
  const authority = inboxForgeRoutingAuthority(inbox);
  return authority?.config.via === "installation"
    ? {
        id: authority.config.integrationId,
        provider: inbox.provider === "github" ? ("github_app" as const) : ("gitlab_bot" as const),
      }
    : null;
}

export const MAX_PROJECT_WAKE_BOTS = 50;

/** Approval is scoped to the selected project and the occurrence's actual installation. */
export async function readWakeBot(
  db: AppDb | Tx,
  projectId: string,
  inbox: InboxOccurrence,
  lock = false,
) {
  if (
    !inbox.actor.isBot ||
    inbox.actor.machine ||
    inbox.envelope.ignoredReason ||
    !inbox.actor.botPrincipal
  )
    return null;
  const integration = botIntegration(inbox);
  if (
    !integration ||
    !(await resolveAccessibleIntegration(db, {
      projectId,
      accountIntegrationId: integration.id,
      provider: integration.provider,
    }))
  )
    return null;
  const query = db
    .select({ entityId: accountIntegrationEntities.id })
    .from(projectWakeBots)
    .innerJoin(
      accountIntegrationEntities,
      eq(accountIntegrationEntities.id, projectWakeBots.entityId),
    )
    .innerJoin(
      accountIntegrations,
      eq(accountIntegrations.id, accountIntegrationEntities.accountIntegrationId),
    )
    .innerJoin(projects, eq(projects.id, projectWakeBots.projectId))
    .where(
      and(
        eq(projectWakeBots.projectId, projectId),
        eq(projects.accountId, inbox.accountId),
        eq(accountIntegrations.accountId, inbox.accountId),
        eq(accountIntegrations.id, integration.id),
        eq(accountIntegrations.provider, integration.provider),
        isNull(accountIntegrations.disabledAt),
        eq(accountIntegrationEntities.kind, "user"),
        eq(accountIntegrationEntities.externalId, inbox.actor.botPrincipal.userId),
      ),
    )
    .limit(1);
  const [row] = await (lock
    ? query.for("share", { of: [projectWakeBots, accountIntegrationEntities, accountIntegrations] })
    : query);
  return row ?? null;
}

export interface WakeBotPrincipal {
  entityId: string;
  sponsorUserId: string;
  projectId: string;
}

/** Re-read listing and sponsorship; persisted authority cannot silently select a new sponsor. */
export async function readWakeBotPrincipal(
  db: AppDb | Tx,
  projectId: string,
  inbox: InboxOccurrence,
  sponsorUserId: string,
  lock = false,
): Promise<WakeBotPrincipal | null> {
  const persisted = inbox.wakeBotAuthority;
  if (
    persisted &&
    (!persisted.entityId || !persisted.sponsorUserId || persisted.projectId !== projectId)
  )
    return null;
  const sponsor = persisted?.sponsorUserId ?? sponsorUserId;
  if (!sponsor) return null;
  const bot = await readWakeBot(db, projectId, inbox, lock);
  if (!bot || (persisted && persisted.entityId !== bot.entityId)) return null;
  const membership = db
    .select({ userId: members.userId })
    .from(members)
    .innerJoin(
      projects,
      and(eq(projects.id, projectId), eq(projects.accountId, members.organizationId)),
    )
    .where(and(eq(members.userId, sponsor), eq(members.organizationId, inbox.accountId)))
    .limit(1);
  const [member] = await (lock ? membership.for("share", { of: members }) : membership);
  return member ? { ...bot, sponsorUserId: sponsor, projectId } : null;
}

/** Read-only budget check. The original delivery retains its budget through drain and edits. */
export async function canWakeTask(
  db: AppDb | Tx,
  taskId: string,
  inbox: InboxOccurrence,
  principal: WakeBotPrincipal,
  deliveryId: string,
): Promise<boolean> {
  const [wake] = await db
    .select()
    .from(taskBotWakes)
    .where(and(eq(taskBotWakes.taskId, taskId), eq(taskBotWakes.entityId, principal.entityId)))
    .limit(1);
  return !wake || wake.deliveryId === (inbox.wakeBotAuthority?.deliveryId ?? deliveryId);
}

export class WakeBotBudgetSpent extends Error {
  constructor() {
    super("wake_bot_budget_spent");
  }
}

/** Must share the creation/input transaction: a loser rolls back before passive fallback. */
export async function claimWakeBotDelivery(
  tx: Tx,
  taskId: string,
  inbox: InboxOccurrence,
  delivery: import("./registry").InboxDelivery,
  projectId: string,
  sponsorUserId: string,
) {
  if (!inbox.actor.isBot || inbox.actor.machine) return;
  const principal = await readWakeBotPrincipal(tx, projectId, inbox, sponsorUserId);
  if (!principal) throw new RoutingRefusal("context_only");
  const acceptedRetry =
    delivery.taskId === taskId &&
    delivery.destinationProjectId === projectId &&
    inbox.wakeBotAuthority?.deliveryId === delivery.id &&
    delivery.wakeBotEntityId === principal.entityId &&
    delivery.wakeBotSponsorUserId === principal.sponsorUserId &&
    (delivery.decision === "created" ||
      delivery.decision === "followup" ||
      delivery.inputRearmedAt !== null);
  const originId = inbox.wakeBotAuthority?.deliveryId ?? delivery.id;
  if (!acceptedRetry)
    await tx
      .insert(taskBotWakes)
      .values({ taskId, entityId: principal.entityId, deliveryId: originId })
      .onConflictDoNothing();
  if (!acceptedRetry && !(await canWakeTask(tx, taskId, inbox, principal, delivery.id)))
    throw new WakeBotBudgetSpent();
  await tx
    .update(integrationInboxDeliveries)
    .set({ wakeBotEntityId: principal.entityId, wakeBotSponsorUserId: principal.sponsorUserId })
    .where(eq(integrationInboxDeliveries.id, delivery.id));
}

/** Durable authority is transport-independent and never part of the prepared content projection. */
export function withWakeBotDelivery(
  inbox: InboxOccurrence,
  delivery: import("./registry").InboxDelivery,
): InboxOccurrence {
  if (!inbox.actor.isBot || inbox.actor.machine) return inbox;
  if (
    !delivery.wakeBotEntityId &&
    !delivery.wakeBotSponsorUserId &&
    delivery.decision !== "created" &&
    delivery.decision !== "followup"
  )
    return inbox;
  return {
    ...inbox,
    wakeBotAuthority: {
      entityId: delivery.wakeBotEntityId,
      sponsorUserId: delivery.wakeBotSponsorUserId,
      projectId: delivery.destinationProjectId,
      deliveryId: delivery.id,
    },
  };
}

/** Candidate-scoped admission only; each destination still validates its own sponsor and budget. */
export async function hasWakeBotCandidate(
  db: AppDb | Tx,
  delivery: import("./registry").InboxDelivery,
  inbox: InboxOccurrence,
  senderLinkingUnavailable: boolean,
) {
  let unsupportedMatch = false;
  for (const candidate of delivery.candidates) {
    if (!candidate.enabled || !(await readWakeBot(db, candidate.projectId, inbox))) continue;
    const [revision] = await db
      .select()
      .from(projectLoopRevisions)
      .where(eq(projectLoopRevisions.id, candidate.revisionId))
      .limit(1);
    if (!revision) continue;
    if (senderLinkingBlocksTrigger(senderLinkingUnavailable, revision.config.trigger)) {
      unsupportedMatch ||= evaluateCandidateTrigger(revision, inbox).matched;
      continue;
    }
    if (revision.config.action === "follow_up") return { active: true, unsupportedMatch };
    if (!revision.runAsUserId) {
      if (
        !delivery.routingTrace.some(
          (entry) => entry.step === "wake_bot" && entry.reason === "bot_sponsor_missing",
        )
      )
        delivery.routingTrace.push({ step: "wake_bot", reason: "bot_sponsor_missing" });
      continue;
    }
    if (await readWakeBotPrincipal(db, candidate.projectId, inbox, revision.runAsUserId))
      return { active: true, unsupportedMatch };
  }
  return { active: false, unsupportedMatch };
}
