import { isStagedForgeDelivery } from "./delivery-lane";
import { readWakeBotPrincipal } from "./wake-bots";
import {
  authorizePreparedPrivateAccess,
  inheritPrivateAccessPreparation,
  prepareRoutingPrivateAccess,
  privateChannelAccessSpec,
} from "./private-access";
import type { PrivateChannelAccessTarget } from "./registry";
import { narrowSenderResolution } from "./registry";
import { and, eq } from "drizzle-orm";
import { members, projects } from "@/server/db/schema";
import type { JsonValue } from "@/lib/json-value";
import type { IntegrationActor } from "@/server/db/json-types";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import {
  getIntegrationProvider,
  type InboxOccurrence,
  type AuthorityCheck,
  type NormalizedOccurrence,
} from "./registry";

/** Keep provider evidence and locked authorization scoped to the same effective actor. */
export function withEffectiveActor(
  inbox: InboxOccurrence,
  actor: IntegrationActor,
): InboxOccurrence {
  const effective = {
    ...inbox,
    actor,
    envelope: { ...inbox.envelope, actor },
    wakeBotAuthority:
      actor.isBot &&
      actor.providerUserId === inbox.actor.providerUserId &&
      actor.botPrincipal?.userId === inbox.actor.botPrincipal?.userId
        ? inbox.wakeBotAuthority
        : undefined,
  };
  inheritPrivateAccessPreparation(inbox, effective);
  return effective;
}

/** Account membership is project access; project_members is descriptive only. */
interface UserEligibilityInput {
  accountId: string;
  projectId: string;
  userId: string;
  privateOwnerId?: string | null;
}
async function eligibleUser(tx: Tx, input: UserEligibilityInput, lock: boolean): Promise<boolean> {
  if (input.privateOwnerId !== undefined && input.privateOwnerId !== input.userId) return false;
  const query = tx
    .select({ userId: members.userId })
    .from(members)
    .innerJoin(
      projects,
      and(eq(projects.id, input.projectId), eq(projects.accountId, members.organizationId)),
    )
    .where(and(eq(members.organizationId, input.accountId), eq(members.userId, input.userId)))
    .limit(1);
  const [row] = await (lock ? query.for("share", { of: members }) : query);
  return Boolean(row);
}
export function isEligibleUncUser(tx: Tx, input: UserEligibilityInput): Promise<boolean> {
  return eligibleUser(tx, input, true);
}

export async function readActorEligibility(
  tx: Tx,
  inbox: InboxOccurrence,
  projectId: string,
  machineUserId: string,
  privateOwnerId?: string | null,
  privateSource?: PrivateChannelAccessTarget,
): Promise<AuthorityCheck & { userId?: string; pending?: "permission_witness"[] }> {
  if (inbox.actor.isBot && !inbox.actor.machine) {
    const principal = await readWakeBotPrincipal(tx, projectId, inbox, machineUserId);
    if (!principal || (privateOwnerId !== undefined && privateOwnerId !== principal.sponsorUserId))
      return { refused: "context_only" };
    return { ok: true, userId: principal.sponsorUserId };
  }
  const provider = getIntegrationProvider(inbox.provider);
  const userId = inbox.actor.machine
    ? machineUserId
    : (inbox.actor.uncUserId ?? narrowSenderResolution(await provider.resolveSender?.(tx, inbox)));
  if (
    !userId ||
    !(await eligibleUser(
      tx,
      {
        accountId: inbox.accountId,
        projectId,
        userId,
        privateOwnerId:
          inbox.actor.machine || (privateSource && privateChannelAccessSpec(privateSource))
            ? undefined
            : privateOwnerId,
      },
      false,
    ))
  )
    return { refused: inbox.actor.machine ? "principal_ineligible" : "context_only" };
  if (
    !inbox.actor.machine &&
    (typeof provider.permissionWitness === "function") !==
      (typeof provider.revalidatePermission === "function")
  )
    return { refused: "context_only" };
  return {
    ok: true,
    userId,
    ...(!inbox.actor.machine &&
    (provider.revalidatePermission || (privateSource && privateChannelAccessSpec(privateSource)))
      ? { pending: ["permission_witness" as const] }
      : {}),
  };
}
export function readUserEligibility(tx: Tx, input: UserEligibilityInput): Promise<boolean> {
  return eligibleUser(tx, input, false);
}

export async function authorizeRoutingActor(
  tx: Tx,
  inbox: InboxOccurrence,
  projectId: string,
  machineUserId: string,
  witness: JsonValue | null = null,
  privateOwnerId?: string | null,
  privateSource?: PrivateChannelAccessTarget,
  options: { starting?: boolean } = {},
): Promise<AuthorityCheck & { userId?: string }> {
  if (inbox.actor.isBot && !inbox.actor.machine) {
    const principal = await readWakeBotPrincipal(tx, projectId, inbox, machineUserId, true);
    if (!principal || (privateOwnerId !== undefined && privateOwnerId !== principal.sponsorUserId))
      return { refused: "context_only" };
    return { ok: true, userId: principal.sponsorUserId };
  }
  const provider = getIntegrationProvider(inbox.provider);
  const userId = inbox.actor.machine
    ? machineUserId
    : (inbox.actor.uncUserId ?? narrowSenderResolution(await provider.resolveSender?.(tx, inbox)));
  if (
    !userId ||
    !(await isEligibleUncUser(tx, {
      accountId: inbox.accountId,
      projectId,
      userId,
      privateOwnerId:
        inbox.actor.machine || (privateSource && privateChannelAccessSpec(privateSource))
          ? undefined
          : privateOwnerId,
    }))
  ) {
    return { refused: inbox.actor.machine ? "principal_ineligible" : "context_only" };
  }
  if (
    !inbox.actor.machine &&
    privateSource &&
    privateChannelAccessSpec(privateSource) &&
    !(await authorizePreparedPrivateAccess(tx, inbox, privateSource, userId))
  )
    return { refused: "context_only" };
  if (!inbox.actor.machine && provider.permissionWitness && !provider.revalidatePermission)
    return { refused: "context_only" };
  if (!inbox.actor.machine && provider.revalidatePermission) {
    if (witness === null) return { refused: "context_only" };
    const result = await provider.revalidatePermission(tx, {
      inbox,
      projectId,
      userId,
      witness,
      ...options,
    });
    if ("refused" in result) return result;
  }
  return { ok: true, userId };
}

/** Provider network I/O runs before taking destination or task locks. */
export async function prepareRoutingWitness(
  db: AppDb,
  inbox: InboxOccurrence,
  options: { starting?: boolean } = {},
): Promise<JsonValue | null> {
  const provider = getIntegrationProvider(inbox.provider);
  // A start rechecks only write permission, so evidence for private channels would go unused.
  if (
    !options.starting &&
    !inbox.actor.machine &&
    Object.values(provider.channelKinds ?? {}).some((kind) => kind.privateAccess)
  ) {
    const userId =
      inbox.actor.uncUserId ??
      narrowSenderResolution(
        await db.transaction((tx) => provider.resolveSender?.(tx, inbox) ?? Promise.resolve(null)),
      );
    if (userId) await prepareRoutingPrivateAccess(db, inbox, userId);
  }
  if (inbox.actor.machine || !provider.permissionWitness) return null;
  const occurrence: NormalizedOccurrence = {
    accountId: inbox.accountId,
    provider: inbox.provider,
    connectionKey: inbox.connectionKey,
    occurrenceId: inbox.occurrenceId,
    // A projected edit keeps the original occurrence ID but must prove write
    // permission through the edit's own frozen intake.
    ...(isStagedForgeDelivery(inbox) ? { authorityEvidence: inbox.accessTarget.frozen } : {}),
    payloadHash: inbox.payloadHash,
    eventClass: inbox.eventClass,
    envelope: inbox.envelope,
    payload: inbox.payload,
    receivedAt: inbox.receivedAt,
    routingKeys: inbox.routingKeys,
    ...(inbox.subjectKey ? { subjectKey: inbox.subjectKey } : {}),
    ...(inbox.conversationKey ? { conversationKey: inbox.conversationKey } : {}),
    ...(inbox.parentSubjectKey ? { parentSubjectKey: inbox.parentSubjectKey } : {}),
    ...(inbox.subjectRevision ? { subjectRevision: inbox.subjectRevision } : {}),
    ...(inbox.explicitTarget ? { explicitTarget: inbox.explicitTarget } : {}),
    ...(inbox.attachments ? { attachments: inbox.attachments } : {}),
  };
  return provider.permissionWitness(db, occurrence, options);
}

/** Only the occurrence's authorized member, never a machine run-as or chooser, owns its prose. */
export function authorizedMemberText(
  inbox: Pick<InboxOccurrence, "actor">,
  userId?: string,
): boolean {
  return Boolean(userId) && !inbox.actor.machine && !inbox.actor.isBot;
}

/** Membership classification alone never grants destination or private-source authority. */
export async function isPassiveRoutingActor(
  tx: Tx,
  inbox: InboxOccurrence,
  projectId: string,
  lock = true,
) {
  if (inbox.actor.machine || inbox.envelope.ignoredReason) return false;
  if (inbox.actor.isBot) return true;
  const sender =
    inbox.actor.uncUserId ??
    (await getIntegrationProvider(inbox.provider).resolveSender?.(tx, inbox));
  const userId = narrowSenderResolution(sender);
  return (
    !userId || !(await eligibleUser(tx, { accountId: inbox.accountId, projectId, userId }, lock))
  );
}

/** Authorization to carry context is independent from trust in the bot's own prose. */
export function isContextCarrier(inbox: Pick<InboxOccurrence, "actor">, userId?: string): boolean {
  return Boolean(userId) && !inbox.actor.machine;
}
