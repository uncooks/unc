import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import { isDeepStrictEqual } from "node:util";
import { accounts, projectGitRemotes, projects, tasks } from "@/server/db/schema";
import { automationReaderBatch } from "@/server/git/remote-connection";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { JsonValue } from "@/lib/json-value";
import { forgeReplyOperation } from "../outbound/forge-lane";
import { isStagedForgeDelivery } from "../routing/delivery-lane";
import { loadIdentityHoldOrigin } from "../routing/identity-holds";
import {
  mintSendAuthorityProof,
  type AuthorityKindSpec,
  type RoutingSubscription,
  type OutboundDestinationInput,
} from "../routing/registry";
import {
  forgeRemoteSubscriptionConfigSchema,
  forgeReplyCoordinatesSchema,
  forgeAuthorityKind,
  forgeConnectionKey,
  type ForgeProvider,
  type ForgeRoutingAuthority,
} from "./contracts";
import { authorizePrompt } from "./prompt";
import { verifiedReply, lockReplyAttachments } from "./reply-authority";
import {
  checkFrozenForgeDestination,
  forgeTaskPinMatches,
  frozenForgeDestination,
  remoteRoutingEvidence,
} from "./remote-routing";
import { forgeRoutingEvidenceSchema } from "./remote-ingress-contracts";
import { checkForgeRemotePublication } from "./remote-publication";
import { remoteProjection, snapshotForgeRemote } from "./remote-authority";
import { verifyForgeSendEvidence } from "./send-evidence";

async function authorizeForgeSend(
  tx: Tx,
  provider: ForgeProvider,
  input: OutboundDestinationInput,
  evidence?: JsonValue,
) {
  const op = input.outboxRow;
  const destination = input.subject === "pre_task" ? input.destination : op.destination;
  if (
    op.accountId !== input.accountId ||
    destination.provider !== provider ||
    destination.connection.provider !== provider ||
    destination.connection.accountId !== input.accountId ||
    (op.subjectKind !== input.subject &&
      !(op.subjectKind === "connection_identity" && input.subject === "connection_user"))
  )
    return { refused: "destination_unauthorized" };
  if (input.subject === "connection_user") {
    if (!("identity_hold" in input.authorization)) return { refused: "destination_unauthorized" };
    if (
      op.op !== "identity_prompt" ||
      op.identityHoldId !== input.authorization.identity_hold ||
      op.recipientProviderUserId !== input.recipientProviderUserId ||
      op.originChannel !== input.originChannel ||
      op.taskId !== null ||
      op.projectId !== null ||
      op.channelId !== null ||
      op.deliveryId !== null ||
      !("op" in op.payload) ||
      op.payload.op !== "identity_prompt" ||
      op.payload.holdId !== input.authorization.identity_hold
    )
      return { refused: "destination_unauthorized" };
    const hold = await loadIdentityHoldOrigin(tx, input.authorization.identity_hold);
    if (
      !hold ||
      hold.connection.accountId !== input.accountId ||
      hold.connection.provider !== provider ||
      hold.connection.connectionKey !== input.connection.connectionKey ||
      destination.connection.connectionKey !== hold.connection.connectionKey ||
      hold.senderProviderUserId !== input.recipientProviderUserId ||
      hold.inbox.actor.machine ||
      hold.inbox.actor.isBot ||
      hold.inbox.accessTarget.kind !== forgeAuthorityKind(provider)
    )
      return { refused: "destination_unauthorized" };
    if (!isStagedForgeDelivery(hold.inbox)) return { refused: "destination_access_revoked" };
    const coordinates = await authorizePrompt(tx, op, input.purpose ?? "send", hold.inbox);
    if (!coordinates || !verifyForgeSendEvidence(input, coordinates, evidence))
      return { refused: "destination_unauthorized" };
    return mintSendAuthorityProof(tx, {
      ...input,
      outboxRow: { ...op, destination: { ...op.destination, coordinates } },
    });
  }
  if (input.subject === "task_user" || input.subject === "provider_projection")
    return { refused: "destination_unauthorized" };
  const coordinates = forgeReplyCoordinatesSchema.safeParse(destination.coordinates);
  if (
    !coordinates.success ||
    !["issue_comment", "pr_comment"].includes(destination.kind) ||
    (destination.kind === "issue_comment") !== (coordinates.data.targetKind === "issue") ||
    coordinates.data.connectionKey !== destination.connection.connectionKey ||
    coordinates.data.connectionKey !==
      forgeConnectionKey(provider, coordinates.data.authority.config) ||
    coordinates.data.authority.accountId !== input.accountId ||
    coordinates.data.authority.provider !== provider ||
    coordinates.data.host !== coordinates.data.authority.repository.host ||
    coordinates.data.repoId !== coordinates.data.authority.repository.id ||
    coordinates.data.repoPath !== coordinates.data.authority.repository.fullPath ||
    op.projectId !== input.projectId
  )
    return { refused: "destination_unauthorized" };
  if (
    input.subject === "task_channel" &&
    (input.channelRow.taskId !== op.taskId ||
      input.channelRow.id !== op.channelId ||
      input.channelRow.provider !== provider ||
      input.channelRow.kind !== destination.kind ||
      input.channelRow.logicalKey !== destination.logicalKey ||
      (input.channelRow.status === "closed" && input.purpose !== "reconcile") ||
      !isDeepStrictEqual(
        forgeReplyCoordinatesSchema.safeParse(input.channelRow.coordinates).data,
        coordinates.data,
      ))
  )
    return { refused: "destination_unauthorized" };
  const revisions = forgeChannelRevisions(coordinates.data.authority);
  const actual = input.subject === "task_channel" ? input.channelRow : input;
  if (
    actual.accessRevision !== revisions.accessRevision ||
    actual.bindingRevision !== revisions.bindingRevision ||
    op.accessRevision !== revisions.accessRevision ||
    op.bindingRevision !== revisions.bindingRevision
  )
    return { refused: "destination_access_revoked" };
  if (
    input.subject !== "task_channel" ||
    !forgeReplyOperation(op) ||
    !verifiedReply(input.channelRow, input.accountId, input.projectId) ||
    !(await lockReplyAttachments(tx, coordinates.data))
  )
    return { refused: "destination_access_revoked" };
  if (!verifyForgeSendEvidence(input, coordinates.data, evidence))
    return { refused: "send_evidence_stale" };
  return mintSendAuthorityProof(tx, input);
}

/** Local diagnostics share selection across loops; the publication transaction owns authority. */
async function repositoryConnections(
  db: AppDb | Tx,
  provider: ForgeProvider,
  projectIds: string[],
  accountId?: string,
) {
  const r = projectGitRemotes;
  if (!projectIds.length) return [];
  const rows = await db
    .select(remoteProjection)
    .from(r)
    .innerJoin(projects, and(eq(projects.id, r.projectId), eq(projects.accountId, r.accountId)))
    .innerJoin(accounts, eq(accounts.id, r.accountId))
    .where(
      and(
        inArray(r.projectId, projectIds),
        accountId ? eq(r.accountId, accountId) : undefined,
        eq(r.state, "attached"),
        eq(r.gitProvider, provider),
        isNull(projects.canvasDeletionStartedAt),
        isNull(accounts.deletionStartedAt),
      ),
    )
    .orderBy(asc(r.id));
  const candidates = rows.filter((row) => row.forgeRepoId !== null);
  const readers = await automationReaderBatch(db, candidates);
  const connections = [];
  for (const [index, row] of candidates.entries()) {
    const reader = readers[index];
    const authority = reader && (await snapshotForgeRemote(db, row, reader.anchor, { row }));
    const repository = { host: new URL(row.origin).host, id: row.forgeRepoId };
    connections.push({
      row,
      repository,
      option: authority
        ? {
            key: forgeConnectionKey(provider, authority.config),
            label: authority.repository.fullPath,
            provider,
            authorityConfig: {
              ...authority.config,
              repository: { host: authority.repository.host, id: authority.repository.id },
            },
          }
        : null,
    });
  }
  return connections;
}

async function readForgeSubscriptionInvalidReasons(
  db: AppDb,
  subscriptions: RoutingSubscription[],
  provider: ForgeProvider,
): Promise<Map<string, string | null>> {
  const configs = subscriptions.map((subscription) => ({
    subscription,
    config: forgeRemoteSubscriptionConfigSchema.safeParse(subscription.authorityConfig).data,
  }));
  const rows = await repositoryConnections(db, provider, [
    ...new Set(
      configs.flatMap(({ subscription, config }) => (config ? [subscription.projectId] : [])),
    ),
  ]);
  return new Map(
    configs.map(({ subscription, config }) => {
      if (!config) return [subscription.id, "Repository configuration is invalid"];
      const matching = rows.filter(
        ({ row, repository }) =>
          row.projectId === subscription.projectId &&
          row.accountId === subscription.accountId &&
          repository.host === config.repository.host &&
          repository.id === config.repository.id,
      );
      if (!matching.length)
        return [
          subscription.id,
          "Repository changed — configure automation for the new repository",
        ];
      const key = forgeConnectionKey(provider, config);
      return [
        subscription.id,
        key === subscription.connectionKey && matching.some(({ option }) => option?.key === key)
          ? null
          : "Forge connection is no longer available",
      ];
    }),
  );
}

export function createForgeRepositoryAuthority(provider: ForgeProvider): AuthorityKindSpec {
  const kind = forgeAuthorityKind(provider);
  return {
    kind,
    async readSubscriptionInvalidReason(db, subscription) {
      return (
        (await readForgeSubscriptionInvalidReasons(db, [subscription], provider)).get(
          subscription.id,
        ) ?? null
      );
    },
    readSubscriptionInvalidReasons(db, subscriptions) {
      return readForgeSubscriptionInvalidReasons(db, subscriptions, provider);
    },
    configSchema: forgeRemoteSubscriptionConfigSchema,
    async listConnections(db, { projectId, accountId }) {
      return (await repositoryConnections(db, provider, [projectId], accountId)).flatMap(
        ({ option }) => (option ? [option] : []),
      );
    },
    // Only the verified remote intake can supply the frozen destination set.
    admit() {
      return Promise.resolve({ refused: "connection_changed" });
    },
    async lockForDestination(tx, input) {
      const remote = forgeRoutingEvidenceSchema.safeParse(input.frozen).data;
      return remote?.authority.provider === provider &&
        remote.authority.accountId === input.accountId
        ? checkFrozenForgeDestination(tx, remote, input, true)
        : { refused: "destination_access_revoked" };
    },
    async checkDestinationAccess(tx, input) {
      const remote = remoteRoutingEvidence(input);
      return remote?.authority.provider === provider && input.accessTarget.kind === kind
        ? checkFrozenForgeDestination(tx, remote, input)
        : { refused: "destination_access_revoked" };
    },
    async checkTaskReuse(tx, input) {
      const remote = remoteRoutingEvidence(input);
      if (!remote) return { refused: "destination_access_revoked" };
      const destination = frozenForgeDestination(remote, input.task.projectId);
      const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.task.id));
      return task && destination && forgeTaskPinMatches(task, destination)
        ? { ok: true }
        : { refused: "destination_access_revoked" };
    },
    validateSubscriptionConfig(tx, input) {
      return Promise.resolve(
        checkForgeRemotePublication(tx, provider, input) ?? { refused: "connection_unbound" },
      );
    },
    redactConfig(config) {
      return forgeRemoteSubscriptionConfigSchema.safeParse(config).data ?? {};
    },
    async testMatchAuthority(tx, input) {
      if (!input.occurrence) return { refused: "invalid_sample_repository" };
      const { previewRemoteRouting } = await import("./remote-ingress");
      const remote = await previewRemoteRouting(tx, input.projectId, input.occurrence);
      if (!remote) return { refused: "invalid_sample_repository" };
      if ("refused" in remote) return { refused: remote.refused };
      const config = forgeRemoteSubscriptionConfigSchema.safeParse(input.config).data;
      if (
        remote.authority.provider !== provider ||
        remote.authority.accountId !== input.accountId ||
        !config ||
        config.repository.host !== remote.authority.repository.host ||
        config.repository.id !== remote.authority.repository.id
      )
        return { refused: "repository_identity_mismatch" };
      return { ok: true, accessTarget: { kind, frozen: remote } };
    },
    async acquireSendAuthority(tx, input, evidence) {
      return authorizeForgeSend(tx, provider, input, evidence);
    },
    fenceIdentity({ frozen }) {
      return forgeConnectionKey(
        provider,
        forgeRoutingEvidenceSchema.parse(frozen).authority.config,
      );
    },
  };
}

/** Forge channels have no project_integrations binding; lifecycle is their binding fence. */
export function forgeChannelRevisions(frozen: ForgeRoutingAuthority) {
  const revisions = "mode" in frozen ? frozen.anchor : frozen;
  return { accessRevision: revisions.accessRevision, bindingRevision: revisions.lifecycleRevision };
}
