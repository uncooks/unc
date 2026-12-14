import { and, eq, inArray, or } from "drizzle-orm";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  taskChannels,
  taskSubscriptions,
  tasks,
  projects,
  integrationInboxDeliveries,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { channelLogicalKey, taskChannelIdentity } from "./channel-identity";
import { RoutingRetry } from "./settlement-errors";
import {
  getIntegrationProvider,
  type InboxOccurrence,
  type PrivateChannelAccessInput,
  type PrivateChannelAccessTarget,
} from "./registry";

export const PRIVATE_ACCESS_EVIDENCE_TTL_MS = 60_000;
interface PreparedPrivateAccess {
  identity: string;
  preparedAt: number;
  evidence: JsonValue;
}
interface PreparedUserAccess {
  channelIds: Set<string>;
  evidence: Map<string, PreparedPrivateAccess>;
}
const preparedAccess = new WeakMap<InboxOccurrence, Map<string, PreparedUserAccess>>();
function evidenceMap(inbox: InboxOccurrence): Map<string, PreparedUserAccess> {
  let evidence = preparedAccess.get(inbox);
  if (!evidence) {
    evidence = new Map();
    preparedAccess.set(inbox, evidence);
  }
  return evidence;
}
/** A newly visible channel needs provider evidence outside the routing transaction. */
export class PrivateAccessTargetChanged extends RoutingRetry {}
/** Effective actors share the preparation scope, but evidence remains keyed by user and channel. */
export function inheritPrivateAccessPreparation(from: InboxOccurrence, to: InboxOccurrence): void {
  preparedAccess.set(to, evidenceMap(from));
}
export function privateChannelAccessSpec(target: PrivateChannelAccessTarget) {
  const channel = "channel" in target ? target.channel : target.origin;
  return getIntegrationProvider(channel.provider).channelKinds?.[channel.kind]?.privateAccess;
}
function accessIdentity(input: PrivateChannelAccessInput): string {
  return JSON.stringify([
    input.actorOrViewerUserId,
    "channel" in input
      ? [
          "channel",
          input.channel.id,
          input.channel.logicalKey,
          input.channel.coordinates,
          input.channel.accessRevision,
          input.channel.bindingRevision,
          input.channel.ownerUserId,
          input.channel.privacy,
        ]
      : ["origin", input.inbox.id, input.inbox.accessTarget, channelLogicalKey(input.origin)],
  ]);
}

/** Provider failures cannot grant access to a channel. */
export async function preparePrivateChannelAccess(
  db: AppDb,
  input: PrivateChannelAccessInput,
): Promise<PreparedPrivateAccess | null> {
  const spec = privateChannelAccessSpec(input);
  if (!spec) return null;
  const preparedAt = Date.now();
  const identity = accessIdentity(input);
  try {
    const signal = AbortSignal.timeout(30_000);
    const evidence = await Promise.race([
      spec.prepare(db, input),
      new Promise<null>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            resolve(null);
          },
          { once: true },
        );
      }),
    ]);
    return evidence === null ? null : { identity, preparedAt, evidence };
  } catch {
    return null;
  }
}
export async function verifyPrivateChannelAccess(
  tx: Tx,
  input: PrivateChannelAccessInput,
  prepared: PreparedPrivateAccess | null | undefined,
): Promise<boolean> {
  const spec = privateChannelAccessSpec(input);
  if (!spec || !prepared || accessIdentity(input) !== prepared.identity) return false;
  const age = Date.now() - prepared.preparedAt;
  if (age < 0 || age > PRIVATE_ACCESS_EVIDENCE_TTL_MS) return false;
  const allowed = await spec.verify(tx, { ...input, evidence: prepared.evidence });
  const verifiedAge = Date.now() - prepared.preparedAt;
  return allowed && verifiedAge >= 0 && verifiedAge <= PRIVATE_ACCESS_EVIDENCE_TTL_MS;
}

/** Collect sender/selector evidence before entering any routing transaction. */
export async function prepareRoutingPrivateAccess(
  db: AppDb,
  inbox: InboxOccurrence,
  userId: string,
): Promise<void> {
  const origin = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
  const targets: PrivateChannelAccessTarget[] = origin ? [{ origin, inbox }] : [];
  const claims = inbox.routingKeys.length
    ? await db
        .select({ channelId: taskSubscriptions.channelId })
        .from(taskSubscriptions)
        .where(
          and(
            eq(taskSubscriptions.accountId, inbox.accountId),
            or(
              ...inbox.routingKeys.map((key) =>
                and(eq(taskSubscriptions.keyScope, key.scope), eq(taskSubscriptions.key, key.key)),
              ),
            ),
          ),
        )
    : [];
  const ids = claims.flatMap((claim) => (claim.channelId ? [claim.channelId] : []));
  const deliveries = await db
    .select({ taskId: integrationInboxDeliveries.taskId })
    .from(integrationInboxDeliveries)
    .where(eq(integrationInboxDeliveries.inboxId, inbox.id));
  const taskIds = deliveries.flatMap((delivery) => (delivery.taskId ? [delivery.taskId] : []));
  if (ids.length || taskIds.length || origin) {
    const channels = await db
      .select({ channel: taskChannels })
      .from(taskChannels)
      .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .where(
        and(
          eq(projects.accountId, inbox.accountId),
          eq(taskChannels.privacy, "private"),
          or(
            ids.length ? inArray(taskChannels.id, ids) : undefined,
            taskIds.length ? inArray(taskChannels.taskId, taskIds) : undefined,
            origin ? taskChannelIdentity(origin) : undefined,
          ),
        ),
      );
    targets.push(...channels.map(({ channel }) => ({ channel })));
  }
  const preparedUser: PreparedUserAccess = { channelIds: new Set(), evidence: new Map() };
  evidenceMap(inbox).set(userId, preparedUser);
  for (const target of targets) {
    if (!privateChannelAccessSpec(target)) continue;
    // Record attempted targets even when the provider denies preparation.
    if ("channel" in target) preparedUser.channelIds.add(target.channel.id);
    const input = { ...target, actorOrViewerUserId: userId };
    const key = accessIdentity(input);
    const prepared = await preparePrivateChannelAccess(db, input);
    if (prepared) preparedUser.evidence.set(key, prepared);
  }
}
export async function authorizePreparedPrivateAccess(
  tx: Tx,
  inbox: InboxOccurrence,
  target: PrivateChannelAccessTarget,
  userId: string,
): Promise<boolean> {
  const input = { ...target, actorOrViewerUserId: userId };
  const preparedUser = preparedAccess.get(inbox)?.get(userId);
  if (
    preparedUser &&
    "channel" in target &&
    privateChannelAccessSpec(target) &&
    !preparedUser.channelIds.has(target.channel.id)
  )
    throw new PrivateAccessTargetChanged("private_access_target_changed");
  return verifyPrivateChannelAccess(tx, input, preparedUser?.evidence.get(accessIdentity(input)));
}
