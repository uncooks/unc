import { RoutingDeferred, RoutingRefusal } from "../routing/settlement-errors";
import { inboundForgeClient, ensureInboundFailureRegistry } from "../routing/external-failure";
import { findOwnedChannelContextProfile } from "../routing/passive-context";
import { ownerMachineUserId } from "../routing/owner-principal";
import { readWakeBotPrincipal, canWakeTask, hasWakeBotCandidate } from "../routing/wake-bots";
import { readSenderLinkingUnavailable } from "../routing/sender-linking";
import { GitProviderError } from "@/server/git/errors";
import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  artifacts,
  gitPushRequests,
  integrationInbox,
  integrationInboxDeliveries,
  projects,
  tasks,
} from "@/server/db/schema";
import { canonicalRepoUrl, sameRepositoryUrl } from "@/server/git/repo-url";
import { readCodeOwnershipArtifacts, resolveCodeOwnership } from "../routing/code-ownership";
import type { InboxOccurrence, IntegrationProvider } from "../routing/registry";
import {
  forgePayloadSchema,
  type ForgePayload,
  type ForgeFrozenAuthority,
  type ForgeRoutingAuthority,
  type ForgePushOwnerProof,
} from "./contracts";
import type { ForgeRoutingClient, ForgeRoutingClientFactory } from "./client";
import { inboxForgeRoutingAuthority } from "./sender";
import {
  frozenForgeReadAuthority,
  lockRemoteRouting,
  readFrozenForgeOwner,
  remoteRoutingEvidence,
} from "./remote-routing";
import type { ForgeRoutingEvidence } from "./remote-ingress-contracts";
import { forgeHeadOwnerLookup } from "./remote-head-owner";
import type { Tx } from "@/server/task-state/tx";
import { FORGE_STAGED_FACT_CONNECTION_KEY } from "./staged-fact-namespace";

function remoteOwnership(frozen: ForgeRoutingAuthority) {
  return {
    accountId: frozen.accountId,
    provider: frozen.provider,
    host: frozen.repository.host,
    repoId: frozen.repository.id,
    repoUrl: frozen.repository.url,
    ...("mode" in frozen ? { remoteMode: true as const } : {}),
  };
}

/** Capture before provider I/O so a concurrent reconciliation cannot renew an older proof. */
async function observePullRequestHeads(
  db: AppDb | Tx,
  frozen: ForgeRoutingAuthority,
  target: { branch: string } | { prNumber: number },
  taskId?: string,
) {
  if ("mode" in frozen) {
    const rows = await readCodeOwnershipArtifacts(db, remoteOwnership(frozen));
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
  const rows = await db
    .select({
      artifactId: artifacts.id,
      refData: artifacts.refData,
      codeTarget: tasks.codeTarget,
      provider: projects.gitProvider,
      repoUrl: projects.repoUrl,
      forgeRepoId: projects.forgeRepoId,
    })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, frozen.accountId),
        eq(artifacts.type, "pr"),
        "prNumber" in target
          ? eq(artifacts.prNumber, target.prNumber)
          : sql`${artifacts.refData}->>'headBranch' = ${target.branch}`,
      ),
    );
  return rows
    .filter((row) => {
      const repo = row.codeTarget?.repository ?? row;
      if (repo.provider !== frozen.provider || !repo.repoUrl) return false;
      try {
        return (
          new URL(canonicalRepoUrl(repo.repoUrl)).host === frozen.repository.host &&
          (repo.forgeRepoId === frozen.repository.id ||
            (repo.forgeRepoId === null &&
              sameRepositoryUrl(repo.repoUrl, frozen.repository.url, frozen.provider)))
        );
      } catch {
        return false;
      }
    })
    .map(({ artifactId, refData }) => ({
      artifactId,
      headSha: typeof refData.headSha === "string" ? refData.headSha : null,
    }));
}

/** A candidate gate only: authoritative ownership is resolved after live enrichment. */
async function hasPushBranchCandidate(
  db: AppDb,
  frozen: ForgeFrozenAuthority,
  branch: string,
): Promise<boolean> {
  function matchesRepository(repo: {
    provider: string | null;
    repoUrl: string | null;
    forgeRepoId: string | null;
  }) {
    if (repo.provider !== frozen.provider || !repo.repoUrl) return false;
    try {
      const url = new URL(canonicalRepoUrl(repo.repoUrl));
      return (
        url.host === frozen.repository.host &&
        (repo.forgeRepoId === frozen.repository.id ||
          sameRepositoryUrl(repo.repoUrl, frozen.repository.url, frozen.provider))
      );
    } catch {
      return false;
    }
  }
  const pushes = await db
    .select({
      provider: gitPushRequests.gitProvider,
      repoUrl: gitPushRequests.repoUrl,
      forgeRepoId: gitPushRequests.forgeRepoId,
    })
    .from(gitPushRequests)
    .innerJoin(tasks, eq(tasks.id, gitPushRequests.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, frozen.accountId),
        eq(gitPushRequests.branch, branch),
        eq(gitPushRequests.gitProvider, frozen.provider),
      ),
    );
  if (pushes.some(matchesRepository)) return true;
  const rows = await db
    .select({
      codeTarget: tasks.codeTarget,
      provider: projects.gitProvider,
      repoUrl: projects.repoUrl,
      forgeRepoId: projects.forgeRepoId,
    })
    .from(artifacts)
    .innerJoin(tasks, eq(tasks.id, artifacts.taskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        eq(projects.accountId, frozen.accountId),
        inArray(artifacts.type, ["pr", "branch-pushed"]),
        sql`coalesce(${artifacts.refData}->>'headBranch', ${artifacts.refData}->>'branch') = ${branch}`,
      ),
    );
  return rows.some((row) => matchesRepository(row.codeTarget?.repository ?? row));
}

async function immutableTagSha(
  client: ForgeRoutingClient,
  frozen: ForgeFrozenAuthority,
  objectSha: string,
): Promise<string | null> {
  if (frozen.provider === "gitlab") return objectSha;
  const result = await client.resolveTagCommit({ objectSha });
  return "sha" in result ? result.sha : null;
}
/** Evidence spans all connections/admission orders; no mutable target_commitish is consulted. */
async function releaseSha(
  db: AppDb,
  payload: Extract<ForgePayload, { kind: "release" | "tag" }>,
  frozen: ForgeFrozenAuthority,
  client: ForgeRoutingClient,
): Promise<{ sha: string } | { refused: string }> {
  if (
    payload.kind === "release" &&
    (!payload.publishedAt ||
      (frozen.provider === "github" &&
        !["published", "released", "prereleased"].includes(payload.action)))
  )
    return { refused: "tag_commit_unverified" };
  let eventSha = payload.headSha ? await immutableTagSha(client, frozen, payload.headSha) : null;
  if (!eventSha) {
    const rows = await db
      .select({ payload: integrationInbox.payload })
      .from(integrationInbox)
      .where(
        and(
          eq(integrationInbox.accountId, frozen.accountId),
          eq(integrationInbox.provider, frozen.provider),
          ne(integrationInbox.connectionKey, FORGE_STAGED_FACT_CONNECTION_KEY),
          eq(integrationInbox.eventType, `${frozen.provider}.tag`),
          sql`${integrationInbox.payload}->'repository'->>'host' = ${frozen.repository.host}`,
          sql`${integrationInbox.payload}->'repository'->>'id' = ${frozen.repository.id}`,
          sql`${integrationInbox.payload}->>'tag' = ${payload.tag}`,
        ),
      )
      .limit(501);
    if (!rows.length || rows.length > 500 || !payload.publishedAt)
      return { refused: "tag_commit_unverified" };
    const distinct = new Set<string>();
    for (const row of rows) {
      const parsed = forgePayloadSchema.safeParse(row.payload);
      if (
        !parsed.success ||
        parsed.data.kind !== "tag" ||
        !parsed.data.headSha ||
        !parsed.data.providerTime ||
        Date.parse(parsed.data.providerTime) > Date.parse(payload.publishedAt)
      )
        return { refused: "tag_commit_unverified" };
      const resolved = await immutableTagSha(client, frozen, parsed.data.headSha);
      if (!resolved) return { refused: "tag_commit_unverified" };
      distinct.add(resolved);
    }
    if (distinct.size !== 1) return { refused: "tag_commit_unverified" };
    eventSha = [...distinct][0] ?? null;
  }
  if (!eventSha) return { refused: "tag_commit_unverified" };
  const current = await client.resolveTagCommit({ tag: payload.tag });
  if (!("sha" in current)) return { refused: "tag_commit_unverified" };
  return current.sha === eventSha ? { sha: eventSha } : { refused: "stale_tag" };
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
    const frozen = inboxForgeRoutingAuthority(inbox);
    if (!frozen) throw new Error("forge_authority_missing");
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
      const evidence = remoteRoutingEvidence(inbox);
      if ("mode" in frozen) {
        if (payload.kind !== "push" && payload.kind !== "pr")
          return {
            ...projection,
            payload: { ...payload, routingRefusal: "tag_commit_unverified" },
          };
        if (!evidence) throw new RoutingRefusal("destination_access_revoked");
        return {
          ...projection,
          payload: await enrichRemoteHead(db, inbox, evidence, payload, clientFactory, signal),
        };
      }
      const readAuthority = frozen;
      if (payload.kind === "push") {
        if (!payload.branch || !payload.headSha) return projection;
        const hasCandidate = await hasPushBranchCandidate(db, frozen, payload.branch);
        if (!hasCandidate) return projection;
        const artifactHeads = await observePullRequestHeads(db, readAuthority, {
          branch: payload.branch,
        });
        ensureInboundFailureRegistry();
        const client = inboundForgeClient(db, readAuthority, clientFactory, { signal });
        const result = await client.listOpenPullRequestsByHead({ headBranch: payload.branch });
        if (result.truncated || result.pullRequests.length > 1)
          return { ...projection, payload: { ...payload, routingRefusal: "ambiguous_pr" } };
        const [pr] = result.pullRequests;
        if (pr && (pr.headSha !== payload.headSha || pr.headRepository.id !== frozen.repository.id))
          return { ...projection, payload: { ...payload, routingRefusal: "stale_head" } };
        const livePullRequestHead = pr
          ? { prNumber: pr.number, headSha: pr.headSha, artifactHeads }
          : undefined;
        const owner = await db.transaction((tx) =>
          resolveCodeOwnership(tx, {
            ...remoteOwnership(frozen),
            branch: payload.branch ?? undefined,
            headSha: payload.headSha ?? undefined,
            livePullRequestHead,
            requireConfirmedPush: true,
          }),
        );
        if (owner.kind === "none") return projection;
        if (owner.kind !== "owner")
          return { ...projection, payload: { ...payload, routingRefusal: owner.reason } };
        if (!pr) return projection;
        return {
          ...projection,
          payload: {
            ...payload,
            livePullRequestHead: { prNumber: pr.number, headSha: pr.headSha, artifactHeads },
            discoveredPullRequest: {
              number: pr.number,
              headSha: pr.headSha,
              headRepository: { ...frozen.repository, fullPath: pr.headRepository.fullPath },
            },
          },
        };
      }
      if (payload.kind === "pr") {
        const artifactHeads = await observePullRequestHeads(db, readAuthority, {
          prNumber: payload.target.number,
        });
        ensureInboundFailureRegistry();
        const client = inboundForgeClient(db, readAuthority, clientFactory, { signal });
        const pr = await client.getPullRequestTarget({ number: payload.target.number });
        if (
          !pr.headRepository ||
          pr.headRepository.id !== frozen.repository.id ||
          pr.headSha !== payload.headSha ||
          pr.headBranch !== payload.headBranch
        )
          return { ...projection, payload: { ...payload, routingRefusal: "stale_head" } };
        return {
          ...projection,
          payload: {
            ...payload,
            livePullRequestHead: {
              prNumber: payload.target.number,
              headSha: pr.headSha,
              artifactHeads,
            },
            headRepository: { ...frozen.repository, fullPath: pr.headRepository.fullPath },
          },
        };
      }
      ensureInboundFailureRegistry();
      const client = inboundForgeClient(db, readAuthority, clientFactory, { signal });
      const resolved = await releaseSha(db, payload, frozen, client);
      return {
        ...projection,
        payload:
          "refused" in resolved
            ? { ...payload, routingRefusal: resolved.refused }
            : { ...payload, headSha: resolved.sha },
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
