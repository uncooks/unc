import type { SlackRoutingResolution } from "./routing-authority";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type {
  SlackCanvasChannelAuthority,
  SlackCanvasInstallationAuthority,
  SlackCanvasSourceAuthority,
} from "@/server/db/json-types";
import { externalIdentities, members, projects, taskChannels, tasks } from "@/server/db/schema";
import { lockProviderSystemBindingContext } from "@/server/integrations/access";
import { providerScopeIdentity } from "@/server/integrations/provider-entities";
import type { RoutingAuthorityFence } from "@/server/integrations/routing/access-fence";
import type { Tx } from "@/server/task-state/tx";
import { readSlackTaskChannelAuthorization } from "./routing-authority";
import { SLACK_AUTHORITY, slackCoordinatesSchema } from "./routing-types";

export type CanvasAuthorityDb = AppDb | Tx;
export interface SlackCanvasAuthority {
  installation: SlackCanvasInstallationAuthority;
  channel: SlackCanvasChannelAuthority;
  actorUserId: string;
  actorExternalUserId: string | null;
}
export class SlackCanvasAuthorityError extends Error {
  constructor() {
    super("Slack Canvas authority changed or is unavailable");
    this.name = "SlackCanvasAuthorityError";
  }
}
export function snapshotSlackCanvasChannel(
  channel: typeof taskChannels.$inferSelect,
): SlackCanvasChannelAuthority {
  return {
    id: channel.id,
    taskId: channel.taskId,
    logicalKey: channel.logicalKey,
    provider: channel.provider,
    kind: channel.kind,
    coordinates: channel.coordinates,
    status: channel.status,
    result: channel.result,
    side: channel.side,
    privacy: channel.privacy,
    ownerUserId: channel.ownerUserId,
    rootGeneration: channel.rootGeneration,
    accessRevision: channel.accessRevision,
    bindingRevision: channel.bindingRevision,
  };
}

/** Only proven pending-root materialization may extend frozen coordinates. */
export function slackCanvasChannelAuthorityMatches(
  before: SlackCanvasChannelAuthority,
  after: SlackCanvasChannelAuthority,
): boolean {
  if (isDeepStrictEqual(before, after)) return true;
  const oldCoordinates = slackCoordinatesSchema.safeParse(before.coordinates);
  const newCoordinates = slackCoordinatesSchema.safeParse(after.coordinates);
  if (
    before.status !== "pending" ||
    after.status !== "active" ||
    !oldCoordinates.success ||
    !newCoordinates.success ||
    oldCoordinates.data.thread_ts ||
    !newCoordinates.data.thread_ts
  )
    return false;
  return isDeepStrictEqual(
    {
      ...after,
      status: before.status,
      coordinates: {
        ...newCoordinates.data,
        thread_ts: undefined,
      },
    },
    { ...before, coordinates: { ...oldCoordinates.data, thread_ts: undefined } },
  );
}

/** Discovery refreshes core admission revisions. Imports leave requireResult false. */
export async function readSlackCanvasChannelAuthority(
  db: CanvasAuthorityDb,
  input: { taskId: string; channelId: string; actorUserId: string; requireResult?: boolean },
  resolution?: SlackRoutingResolution,
): Promise<SlackCanvasAuthority | null> {
  const [row] = await db
    .select({ channel: taskChannels, accountId: projects.accountId, projectId: tasks.projectId })
    .from(taskChannels)
    .innerJoin(tasks, eq(tasks.id, taskChannels.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(and(eq(taskChannels.id, input.channelId), eq(taskChannels.taskId, input.taskId)))
    .limit(1);
  if (
    row?.channel.provider !== "slack" ||
    row.channel.status === "closed" ||
    !["channel", "thread", "dm"].includes(row.channel.kind) ||
    (input.requireResult && (!row.channel.result || row.channel.side))
  )
    return null;
  const coordinates = slackCoordinatesSchema.safeParse(row.channel.coordinates);
  if (!coordinates.success) return null;
  const authorization = await readSlackTaskChannelAuthorization(
    db,
    {
      accountId: row.accountId,
      projectId: row.projectId,
      channel: row.channel,
    },
    resolution,
  );
  if (!authorization?.context.integration.externalWorkspaceId) return null;
  const { context, channel } = authorization;
  const [member] = await db
    .select({ userId: members.userId })
    .from(members)
    .where(and(eq(members.organizationId, row.accountId), eq(members.userId, input.actorUserId)))
    .limit(1);
  if (!member) return null;
  const identities = await db
    .select()
    .from(externalIdentities)
    .where(
      and(
        eq(externalIdentities.accountId, row.accountId),
        eq(externalIdentities.provider, "slack"),
        eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
        eq(externalIdentities.userId, input.actorUserId),
      ),
    );
  if (channel.kind === "dm") {
    if (!channel.ownerUserId || !coordinates.data.ownerProviderUserId) return null;
    const recipients = await db
      .select({ externalUserId: externalIdentities.externalUserId })
      .from(externalIdentities)
      .innerJoin(
        members,
        and(
          eq(members.organizationId, row.accountId),
          eq(members.userId, externalIdentities.userId),
        ),
      )
      .where(
        and(
          eq(externalIdentities.accountId, row.accountId),
          eq(externalIdentities.provider, "slack"),
          eq(externalIdentities.externalWorkspaceId, context.integration.externalWorkspaceId),
          eq(externalIdentities.userId, channel.ownerUserId),
        ),
      );
    if (
      recipients.length !== 1 ||
      recipients[0]?.externalUserId !== coordinates.data.ownerProviderUserId
    )
      return null;
  }
  return {
    installation: {
      accountId: row.accountId,
      projectId: row.projectId,
      accountIntegrationId: context.integration.id,
      projectIntegrationId: context.binding.id,
      externalWorkspaceId: context.integration.externalWorkspaceId,
      lifecycleRevision: context.integration.lifecycleRevision,
      accessRevision: context.integration.accessRevision,
      bindingRevision: context.binding.bindingRevision,
    },
    channel: snapshotSlackCanvasChannel(channel),
    actorUserId: input.actorUserId,
    actorExternalUserId: identities.length === 1 ? (identities[0]?.externalUserId ?? null) : null,
  };
}

const acquiredAuthorities = new WeakMap<Tx, Set<string>>();
function authorityKey(authority: SlackCanvasAuthority): string {
  return JSON.stringify([
    authority.installation,
    authority.actorUserId,
    authority.actorExternalUserId,
  ]);
}
/** Provider-only prefix. Mapping/member fences follow ALL sorted provider chains. */
export function slackCanvasInstallationFence(
  captured: SlackCanvasInstallationAuthority,
): RoutingAuthorityFence {
  return {
    identity: {
      authorityKind: SLACK_AUTHORITY,
      lockOwner: captured.accountIntegrationId,
      projectId: captured.projectId,
    },
    async acquire(tx) {
      const context = await lockProviderSystemBindingContext(tx, {
        provider: "slack",
        accountIntegrationId: captured.accountIntegrationId,
        bindingId: captured.projectIntegrationId,
        projectId: captured.projectId,
        lifecycleRevision: captured.lifecycleRevision,
        accessRevision: captured.accessRevision,
        bindingRevision: captured.bindingRevision,
      });
      if (
        !context ||
        context.integration.accountId !== captured.accountId ||
        context.integration.externalWorkspaceId !== captured.externalWorkspaceId
      )
        throw new SlackCanvasAuthorityError();
    },
  };
}
/** After every provider authority chain and before task ownership; held through activation. */
export async function lockSlackCanvasAuthorityMembers(
  tx: Tx,
  authorities: readonly SlackCanvasAuthority[],
): Promise<void> {
  const participants = authorities.flatMap((authority) => {
    const coordinates = slackCoordinatesSchema.safeParse(authority.channel.coordinates);
    if (authority.channel.kind !== "dm") return [authority];
    if (
      !authority.channel.ownerUserId ||
      !coordinates.success ||
      !coordinates.data.ownerProviderUserId
    )
      throw new SlackCanvasAuthorityError();
    return [
      authority,
      {
        ...authority,
        actorUserId: authority.channel.ownerUserId,
        actorExternalUserId: coordinates.data.ownerProviderUserId,
      },
    ];
  });
  const ordered = participants.sort((a, b) => authorityKey(a).localeCompare(authorityKey(b)));
  for (const authority of ordered) {
    const captured = authority.installation;
    if (authority.actorExternalUserId) {
      const [identity] = await tx
        .select()
        .from(externalIdentities)
        .where(
          and(
            eq(externalIdentities.accountId, captured.accountId),
            eq(externalIdentities.provider, "slack"),
            eq(externalIdentities.externalWorkspaceId, captured.externalWorkspaceId),
            eq(externalIdentities.externalUserId, authority.actorExternalUserId),
            eq(externalIdentities.userId, authority.actorUserId),
          ),
        )
        .for("share");
      if (!identity) throw new SlackCanvasAuthorityError();
    }
  }
  for (const authority of ordered) {
    const [member] = await tx
      .select()
      .from(members)
      .where(
        and(
          eq(members.organizationId, authority.installation.accountId),
          eq(members.userId, authority.actorUserId),
        ),
      )
      .for("share");
    if (!member) throw new SlackCanvasAuthorityError();
    const held = acquiredAuthorities.get(tx) ?? new Set<string>();
    held.add(authorityKey(authority));
    acquiredAuthorities.set(tx, held);
  }
}
/** Workers take sorted Canvas prelocks before this entire sorted provider/mapping/member prefix. */
export function slackCanvasAuthorityFences(
  authorities: readonly SlackCanvasAuthority[],
  additionalInstallations: readonly SlackCanvasInstallationAuthority[] = [],
): RoutingAuthorityFence[] {
  return [
    ...authorities.map((authority) => slackCanvasInstallationFence(authority.installation)),
    ...additionalInstallations.map(slackCanvasInstallationFence),
    {
      identity: {
        authorityKind: "~slack_canvas_members",
        lockOwner: JSON.stringify(authorities.map(authorityKey).sort()),
        projectId: "",
      },
      acquire: (tx) => lockSlackCanvasAuthorityMembers(tx, authorities),
    },
  ];
}
/** Under task ownership, after the prepared provider/member/identity prefix. */
export async function recheckSlackCanvasChannelAuthority(
  tx: Tx,
  authority: SlackCanvasAuthority,
): Promise<void> {
  if (!acquiredAuthorities.get(tx)?.has(authorityKey(authority)))
    throw new SlackCanvasAuthorityError();
  const [channel] = await tx
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.id, authority.channel.id),
        eq(taskChannels.taskId, authority.channel.taskId),
      ),
    )
    .for("share");
  if (
    !channel ||
    !slackCanvasChannelAuthorityMatches(authority.channel, snapshotSlackCanvasChannel(channel))
  )
    throw new SlackCanvasAuthorityError();
}
export function freezeSlackCanvasSourceAuthority(
  authority: SlackCanvasAuthority,
  provenance: { inboxId: string; deliveryId: string; externalUserId: string },
): SlackCanvasSourceAuthority {
  if (
    !provenance.inboxId ||
    !provenance.deliveryId ||
    authority.actorExternalUserId !== provenance.externalUserId
  )
    throw new SlackCanvasAuthorityError();
  return {
    version: 1,
    ...provenance,
    userId: authority.actorUserId,
    installation: authority.installation,
    channel: authority.channel,
  };
}
export function slackCanvasSourceAuthorityFences(
  source: SlackCanvasSourceAuthority,
  additionalInstallations: readonly SlackCanvasInstallationAuthority[] = [],
): RoutingAuthorityFence[] {
  return slackCanvasAuthorityFences(
    [
      {
        installation: source.installation,
        channel: source.channel,
        actorUserId: source.userId,
        actorExternalUserId: source.externalUserId,
      },
    ],
    additionalInstallations,
  );
}
export async function recheckSlackCanvasSourceAuthority(
  tx: Tx,
  source: SlackCanvasSourceAuthority,
): Promise<void> {
  return recheckSlackCanvasChannelAuthority(tx, {
    installation: source.installation,
    channel: source.channel,
    actorUserId: source.userId,
    actorExternalUserId: source.externalUserId,
  });
}
export function slackCanvasLineageId(
  documentProjectId: string,
  documentId: string,
  providerScopeId: string,
): string {
  return `canvas-lineage:${createHash("sha256")
    .update(JSON.stringify([documentProjectId, documentId, providerScopeId]))
    .digest("hex")}`;
}
export function slackCanvasAuthorityScopeId(authority: SlackCanvasAuthority): string {
  return providerScopeIdentity({
    id: authority.installation.accountIntegrationId,
    accountId: authority.installation.accountId,
    provider: "slack",
    externalWorkspaceId: authority.installation.externalWorkspaceId,
  }).id;
}
