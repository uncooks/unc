import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { Tx } from "@/server/task-state/tx";
import { taskChannels } from "@/server/db/schema";
import { retainAccessRevision, lockProjectCoverage } from "@/server/git/remote-connection";
import { OutboxError } from "../outbound/errors";
import type { InboxOccurrence } from "../routing/registry";
import {
  forgeConnectionKey,
  forgeConversationKey,
  forgeCoordinatesSchema,
  forgeRemoteCoordinatesSchema,
  forgeReplyCoordinatesSchema,
  type ForgeReplyCoordinates,
} from "./contracts";
import {
  forgeRemoteRef,
  lockForgeRemoteTargets,
  revalidateForgeRemoteAuthority,
  resolveRetainedForgeRemoteAuthority,
} from "./remote-authority";
import {
  forgeRoutingConversation,
  frozenForgeDestination,
  remoteRoutingEvidence,
} from "./remote-routing";
import { remoteCoordinates } from "../outbound/forge-lane";

type Channel = typeof taskChannels.$inferSelect;
function sameChannelTarget(c: ForgeReplyCoordinates, channel: Channel) {
  const { authority: a, sourceAuthority: s } = c;
  return (
    a.provider === channel.provider &&
    a.provider === s.provider &&
    a.accountId === s.accountId &&
    a.repository.id === c.repoId &&
    s.repository.id === c.repoId &&
    a.repository.host === c.host &&
    s.repository.host === c.host &&
    a.repository.fullPath === c.repoPath &&
    forgeConnectionKey(a.provider, a.config) === c.connectionKey &&
    channel.kind === (c.targetKind === "issue" ? "issue_comment" : "pr_comment") &&
    channel.privacy === (c.confidential ? "private" : "public") &&
    (!c.confidential || !!channel.ownerUserId) &&
    channel.accessRevision === a.anchor.accessRevision &&
    channel.bindingRevision === a.anchor.lifecycleRevision
  );
}
export async function lockReplyAttachments(tx: Tx, c: ForgeReplyCoordinates) {
  const { authority: a, sourceAuthority: s } = c;
  if (a.accountId !== s.accountId) return false;
  await lockProjectCoverage(tx, a.accountId, [a.anchor.projectId, s.anchor.projectId]);
  await lockForgeRemoteTargets(tx, [forgeRemoteRef(a), forgeRemoteRef(s)]);
  const ok =
    (await revalidateForgeRemoteAuthority(tx, s, { activation: "epoch" })) &&
    (await revalidateForgeRemoteAuthority(tx, a, { activation: "enabled" }));
  if (ok) {
    retainAccessRevision(tx, a.anchor);
    retainAccessRevision(tx, s.anchor);
  }
  return ok;
}
export function verifiedReply(channel: Channel, accountId: string, projectId: string) {
  const c = forgeReplyCoordinatesSchema.safeParse(channel.coordinates).data;
  if (
    !c ||
    !sameChannelTarget(c, channel) ||
    c.authority.accountId !== accountId ||
    c.authority.anchor.projectId !== projectId ||
    channel.status !== "active"
  )
    return null;
  return c;
}

// A nested MCP writer and its pre-task fence share the Drizzle session.
const admissions = new WeakMap<object, Channel>();
function sessionKey(tx: Tx) {
  if ("session" in tx && typeof tx.session === "object" && tx.session !== null) return tx.session;
  throw new OutboxError("destination_unauthorized");
}
export async function prelockChannelReply(
  tx: Tx,
  session: { accountId: string; projectId: string; taskId: string },
  id: string,
) {
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, id), eq(taskChannels.taskId, session.taskId)));
  if (!channel || !remoteCoordinates(channel.coordinates)) return;
  const c = verifiedReply(channel, session.accountId, session.projectId);
  if (!c || !(await lockReplyAttachments(tx, c))) throw new OutboxError("destination_unauthorized");
  admissions.set(sessionKey(tx), channel);
}
export function checkReplyAdmission(tx: Tx, channel: Channel) {
  const staged = remoteCoordinates(channel.coordinates);
  const observed = "session" in tx ? admissions.get(sessionKey(tx)) : undefined;
  if ((observed || staged) && !isDeepStrictEqual(channel, observed))
    throw new OutboxError("destination_unauthorized");
}

/** Adopt only the authenticated conversation on its admitted destination. */
export async function bindRetainedReply(
  tx: Tx,
  inbox: InboxOccurrence,
  task: { id: string; projectId: string },
  channelId?: string | null,
) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence || !channelId) return;
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(and(eq(taskChannels.id, channelId), eq(taskChannels.taskId, task.id)))
    .for("update");
  if (!channel || channel.provider !== inbox.provider || channel.coordinates.stagedUnproven) return;
  const staged = forgeRemoteCoordinatesSchema.safeParse(channel.coordinates).data;
  if (staged?.sourceAuthority) return;
  const legacy = forgeCoordinatesSchema.safeParse(channel.coordinates).data;
  const c = staged ?? legacy;
  const destination = frozenForgeDestination(evidence, task.projectId);
  const source = evidence.authority;
  const bound =
    destination && legacy
      ? await resolveRetainedForgeRemoteAuthority(tx, forgeRemoteRef(destination), legacy.authority)
      : staged?.authority;
  const next = c && destination ? { ...c, authority: destination, sourceAuthority: source } : null;
  const proved =
    next &&
    destination &&
    bound &&
    isDeepStrictEqual(bound, destination) &&
    sameChannelTarget(next, channel) &&
    forgeRoutingConversation(inbox, source) ===
      forgeConversationKey(source.repository, { kind: next.targetKind, number: next.number });
  await tx
    .update(taskChannels)
    .set({ coordinates: proved ? next : { ...channel.coordinates, stagedUnproven: true } })
    .where(eq(taskChannels.id, channel.id));
}
