import { eq } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import type { AppDb } from "@/server/db/client";
import { integrationInbox, integrationInboxDeliveries, taskChannels } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import {
  getIntegrationProvider,
  type OutboxRow,
  type PrivateChannelAccessInput,
  type TaskChannelRow,
} from "./registry";
import {
  preparePrivateChannelAccess,
  privateChannelAccessSpec,
  verifyPrivateChannelAccess,
} from "./private-access";

interface ViewerScope {
  input: PrivateChannelAccessInput;
  evidence: Awaited<ReturnType<typeof preparePrivateChannelAccess>>;
}
/** Request-local only: shared projections reuse a bounded witness for the exact same snapshot. */
export function createViewerPreparationCache() {
  return new Map<string, Promise<ViewerScope>>();
}
async function prepareScope(
  db: AppDb,
  input: PrivateChannelAccessInput,
  cache: ReturnType<typeof createViewerPreparationCache>,
): Promise<ViewerScope> {
  const key = JSON.stringify([
    input.actorOrViewerUserId,
    "channel" in input
      ? input.channel
      : [input.origin, input.inbox.id, input.inbox.payloadHash, input.inbox.accessTarget],
  ]);
  let pending = cache.get(key);
  if (!pending) {
    pending = preparePrivateChannelAccess(db, input).then((evidence) => ({ input, evidence }));
    cache.set(key, pending);
  }
  return pending;
}
export interface PreparedViewerAccess {
  denied: boolean;
  scopes: ViewerScope[];
}
function unrestricted(): PreparedViewerAccess {
  return { denied: false, scopes: [] };
}
async function prepareChannel(
  db: AppDb,
  access: PreparedViewerAccess,
  channel: TaskChannelRow,
  userId: string,
  cache: ReturnType<typeof createViewerPreparationCache>,
) {
  if (channel.privacy !== "private" || !privateChannelAccessSpec({ channel })) return;
  const input = { channel, actorOrViewerUserId: userId };
  access.scopes.push(await prepareScope(db, input, cache));
}
/** Prepare direct channel authority before opening the read transaction. */
export async function prepareChannelViewerAccess(
  db: AppDb,
  channelId: string,
  userId: string,
  cache = createViewerPreparationCache(),
): Promise<PreparedViewerAccess> {
  const [channel] = await db.select().from(taskChannels).where(eq(taskChannels.id, channelId));
  if (!channel) return { ...unrestricted(), denied: true };
  const access = unrestricted();
  await prepareChannel(db, access, channel, userId, cache);
  return access;
}
/** Explicit channels retain their current provider access predicate. */
export async function prepareOutboxViewerAccess(
  db: AppDb,
  op: OutboxRow,
  userId: string,
  cache = createViewerPreparationCache(),
): Promise<PreparedViewerAccess> {
  const access = unrestricted();
  if (op.channelId) {
    const [channel] = await db.select().from(taskChannels).where(eq(taskChannels.id, op.channelId));
    if (
      channel &&
      !access.scopes.some(
        (scope) => "channel" in scope.input && scope.input.channel.id === channel.id,
      )
    )
      await prepareChannel(db, access, channel, userId, cache);
    else if (
      !channel &&
      getIntegrationProvider(op.destination.provider).channelKinds?.[op.destination.kind]
        ?.privateAccess
    )
      access.denied = true;
  } else if (op.deliveryId) {
    const [row] = await db
      .select({ inbox: integrationInbox })
      .from(integrationInboxDeliveries)
      .innerJoin(integrationInbox, eq(integrationInbox.id, integrationInboxDeliveries.inboxId))
      .where(eq(integrationInboxDeliveries.id, op.deliveryId));
    const inbox = row?.inbox;
    if (
      !inbox &&
      getIntegrationProvider(op.destination.provider).channelKinds?.[op.destination.kind]
        ?.privateAccess
    )
      access.denied = true;
    if (inbox) {
      const origin = getIntegrationProvider(inbox.provider).deriveTriggerChannel?.(inbox);
      if (origin && privateChannelAccessSpec({ origin, inbox })) {
        const input = { origin, inbox, actorOrViewerUserId: userId };
        access.scopes.push(await prepareScope(db, input, cache));
      } else if (
        !origin &&
        Object.values(getIntegrationProvider(inbox.provider).channelKinds ?? {}).some(
          (kind) => kind.privateAccess,
        )
      )
        access.denied = true;
    }
  }
  return access;
}
function scopeOrder(scope: ViewerScope): string {
  const target = "channel" in scope.input ? scope.input.channel : scope.input.origin;
  const coordinates =
    "channel" in scope.input ? scope.input.channel.coordinates : scope.input.origin.destination;
  const kind = getIntegrationProvider(target.provider).channelKinds?.[target.kind];
  return JSON.stringify([target.provider, kind?.connectionKey(coordinates), target.kind]);
}
/** No provider I/O: predicate fences remain held until the summary read or repair commits. */
export async function verifyViewerAccess(tx: Tx, access: PreparedViewerAccess): Promise<boolean> {
  if (access.denied) return false;
  for (const scope of [...access.scopes].sort((a, b) =>
    scopeOrder(a).localeCompare(scopeOrder(b)),
  )) {
    if (!(await verifyPrivateChannelAccess(tx, scope.input, scope.evidence))) return false;
    if ("channel" in scope.input) {
      const [channel] = await tx
        .select()
        .from(taskChannels)
        .where(eq(taskChannels.id, scope.input.channel.id));
      if (!isDeepStrictEqual(channel, scope.input.channel)) return false;
    } else {
      const [inbox] = await tx
        .select()
        .from(integrationInbox)
        .where(eq(integrationInbox.id, scope.input.inbox.id));
      if (
        !inbox ||
        inbox.payloadHash !== scope.input.inbox.payloadHash ||
        !isDeepStrictEqual(inbox.accessTarget, scope.input.inbox.accessTarget)
      )
        return false;
    }
  }
  return true;
}
