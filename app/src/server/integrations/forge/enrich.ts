import { RoutingDeferred, RoutingRefusal } from "../routing/settlement-errors";
import { inboundForgeClient, ensureInboundFailureRegistry } from "../routing/external-failure";
import { findOwnedChannelContextProfile } from "../routing/passive-context";
import { ownerMachineUserId } from "../routing/owner-principal";
import { readWakeBotPrincipal, canWakeTask, hasWakeBotCandidate } from "../routing/wake-bots";
import { readSenderLinkingUnavailable } from "../routing/sender-linking";
import { GitProviderError } from "@/server/git/errors";
import { eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { integrationInboxDeliveries } from "@/server/db/schema";
import { readCodeOwnershipArtifacts, resolveCodeOwnership } from "../routing/code-ownership";
import type { InboxOccurrence, IntegrationProvider } from "../routing/registry";
import {
  forgePayloadSchema,
  type ForgePayload,
  type ForgeRemoteAuthority,
  type ForgePushOwnerProof,
} from "./contracts";
import type { ForgeRoutingClientFactory } from "./client";
import {
  frozenForgeReadAuthority,
  lockRemoteRouting,
  readFrozenForgeOwner,
  remoteRoutingEvidence,
} from "./remote-routing";
import type { ForgeRoutingEvidence } from "./remote-ingress-contracts";
import { forgeHeadOwnerLookup } from "./remote-head-owner";
import type { Tx } from "@/server/task-state/tx";

/** Capture before provider I/O so a concurrent reconciliation cannot renew an older proof. */
async function observePullRequestHeads(
  db: Tx,
  frozen: ForgeRemoteAuthority,
  target: { branch: string } | { prNumber: number },
  taskId?: string,
) {
  const rows = await readCodeOwnershipArtifacts(db, {
    accountId: frozen.accountId,
    provider: frozen.provider,
    host: frozen.repository.host,
    repoId: frozen.repository.id,
    repoUrl: frozen.repository.url,
    remoteMode: true,
  });
  return rows
    .filter(
      ({ artifact }) =>
        artifact.type === "pr" &&
        (!taskId || artifact.taskId === taskId) &&
        ("prNumber" in target
          ? artifact.prNumber === target.prNumber
          : artifact.refData.headBranch === target.branch),
    )
    .map(({ artifact }) => ({
      artifactId: artifact.id,
      headSha: typeof artifact.refData.headSha === "string" ? artifact.refData.headSha : null,
    }));
}

async function enrichRemoteHead(
  db: AppDb,
  inbox: InboxOccurrence,
  evidence: ForgeRoutingEvidence,
  payload: Extract<ForgePayload, { kind: "pr" | "push" }>,
  clientFactory: ForgeRoutingClientFactory,
  signal: AbortSignal,
): Promise<ForgePayload> {
  const lookup = forgeHeadOwnerLookup(evidence.authority, payload, inbox.eventType);
  if (!lookup) return payload;
  const before = await db.transaction(async (tx) => {
    await lockRemoteRouting(tx, inbox);
    const holder = await readFrozenForgeOwner(tx, inbox);
    if (holder && "refused" in holder) throw new RoutingRefusal(holder.refused);
    const ownership = await resolveCodeOwnership(tx, {
      ...lookup,
      awaitLiveHead: true,
      capturePushOwner: true,
    });
    let owner: ForgePushOwnerProof | null = null;
    if (holder) {
      if (ownership.kind !== "owner")
        throw new RoutingRefusal(ownership.kind === "none" ? "owner_changed" : ownership.reason);
      const frozen = evidence.routing.owner;
      if (
        !ownership.pushOwner ||
        ownership.taskId !== holder.taskId ||
        (frozen &&
          (frozen.pushId !== ownership.pushOwner.pushId ||
            frozen.codeTargetEpoch !== ownership.pushOwner.codeTargetEpoch))
      )
        throw new RoutingRefusal("owner_changed");
      owner = ownership.pushOwner;
    } else if (ownership.kind !== "none") {
      // Only a canonical holder may appear after binding. Never bind a new branch owner.
      throw new RoutingRefusal(ownership.kind === "owner" ? "owner_changed" : ownership.reason);
    }
    if (payload.kind === "push" && !owner) return null;
    const authority = await frozenForgeReadAuthority(tx, evidence, owner);
    const artifactHeads = await observePullRequestHeads(
      tx,
      authority,
      payload.kind === "pr" ? { prNumber: payload.target.number } : { branch: lookup.branch },
      owner?.taskId,
    );
    return { authority, owner, artifactHeads };
  });
  if (!before) return payload;
  const { authority, owner, artifactHeads } = before;
  ensureInboundFailureRegistry();
  const client = inboundForgeClient(db, authority, clientFactory, { signal });
  const repository = evidence.authority.repository;
  const ownerProof = owner ? { owner } : {};
  let live: typeof payload;
  if (payload.kind === "pr") {
    const pr = await client.getPullRequestTarget({ number: payload.target.number });
    if (
      pr.number !== payload.target.number ||
      pr.headRepository?.id !== repository.id ||
      pr.headSha !== payload.headSha ||
      pr.headBranch !== payload.headBranch ||
      pr.targetBranch !== payload.baseBranch
    )
      throw new RoutingRefusal("stale_head");
    live = {
      ...payload,
      livePullRequestHead: {
        prNumber: pr.number,
        headSha: lookup.headSha,
        artifactHeads,
        ...ownerProof,
      },
      headRepository: { ...repository, fullPath: pr.headRepository.fullPath },
    };
  } else {
    const result = await client.listOpenPullRequestsByHead({ headBranch: lookup.branch });
    if (result.truncated || result.pullRequests.length > 1)
      throw new RoutingRefusal("ambiguous_pr");
    const [pr] = result.pullRequests;
    if (!pr) throw new RoutingRefusal("no_pull_request");
    if (pr.headSha !== lookup.headSha || pr.headRepository.id !== repository.id)
      throw new RoutingRefusal("stale_head");
    live = {
      ...payload,
      livePullRequestHead: {
        prNumber: pr.number,
        headSha: lookup.headSha,
        artifactHeads,
        ...ownerProof,
      },
      discoveredPullRequest: {
        number: pr.number,
        headSha: lookup.headSha,
        headRepository: { ...repository, fullPath: pr.headRepository.fullPath },
      },
    };
  }
  await db.transaction(async (tx) => {
    const prepared = { ...inbox, payload: live };
    await lockRemoteRouting(tx, prepared);
    const holder = await readFrozenForgeOwner(tx, prepared, { requirePreparedHead: true });
    if (holder && "refused" in holder) throw new RoutingRefusal(holder.refused);
    if (holder?.taskId !== owner?.taskId) throw new RoutingRefusal("owner_changed");
    await frozenForgeReadAuthority(tx, evidence, owner);
  });
  return live;
}

export function createForgeOccurrenceEnricher(
  clientFactory: ForgeRoutingClientFactory,
): NonNullable<IntegrationProvider["enrichOccurrence"]> {
  return async (db, { inbox, signal, senderLinkingUnavailable }) => {
    const payload = forgePayloadSchema.parse(inbox.payload);
    const projection = { envelope: inbox.envelope, payload };
    try {
      if (
        inbox.eventClass === "provider_state_fact" ||
        inbox.eventClass === "input_mutation" ||
        inbox.envelope.ignoredReason ||
        (inbox.actor.isBot &&
          !inbox.actor.machine &&
          !(await db.transaction(async (tx) => {
            const [delivery] = await tx
              .select()
              .from(integrationInboxDeliveries)
              .where(eq(integrationInboxDeliveries.inboxId, inbox.id))
              .limit(1);
            if (!delivery) return false;
            const profile = await findOwnedChannelContextProfile(tx, inbox);
            if (!profile)
              return (
                await hasWakeBotCandidate(
                  tx,
                  delivery,
                  inbox,
                  senderLinkingUnavailable ?? (await readSenderLinkingUnavailable(tx, inbox)),
                )
              ).active;
            const principal = await readWakeBotPrincipal(
              tx,
              profile.task.projectId,
              inbox,
              ownerMachineUserId(inbox, profile),
            );
            return Boolean(
              principal && (await canWakeTask(tx, profile.task.id, inbox, principal, delivery.id)),
            );
          }))) ||
        // Review delivery retains the completed action independently of the current head.
        inbox.envelope.type === "gitlab.review.submitted"
      )
        return projection;
      if (
        payload.kind !== "pr" &&
        payload.kind !== "tag" &&
        payload.kind !== "release" &&
        payload.kind !== "push"
      )
        return projection;
      if (payload.kind !== "push" && payload.kind !== "pr")
        return {
          ...projection,
          payload: { ...payload, routingRefusal: "tag_commit_unverified" },
        };
      const evidence = remoteRoutingEvidence(inbox);
      if (!evidence) throw new RoutingRefusal("destination_access_revoked");
      return {
        ...projection,
        payload: await enrichRemoteHead(db, inbox, evidence, payload, clientFactory, signal),
      };
    } catch (error) {
      if (error instanceof RoutingDeferred) throw error;
      if (error instanceof RoutingRefusal)
        return {
          ...projection,
          payload: {
            ...payload,
            routingRefusal:
              error.external?.failure.errorClass === "repository_identity_mismatch"
                ? "repository_identity_mismatch"
                : error.reason,
          },
        };
      if (error instanceof GitProviderError && error.errorClass === "repository_identity_mismatch")
        return {
          ...projection,
          payload: { ...payload, routingRefusal: "repository_identity_mismatch" },
        };
      throw error;
    }
  };
}
