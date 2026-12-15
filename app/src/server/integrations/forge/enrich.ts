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
import type { IntegrationProvider } from "../routing/registry";
import {
  forgePayloadSchema,
  type ForgePayload,
  type ForgeFrozenAuthority,
  type ForgeRoutingAuthority,
} from "./contracts";
import type { ForgeRoutingClient, ForgeRoutingClientFactory } from "./client";
import { inboxForgeRoutingAuthority } from "./sender";
import { frozenForgeReadAuthority, remoteRoutingEvidence } from "./remote-routing";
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
  db: AppDb,
  frozen: ForgeRoutingAuthority,
  target: { branch: string } | { prNumber: number },
) {
  if ("mode" in frozen) {
    const rows = await readCodeOwnershipArtifacts(db, remoteOwnership(frozen));
    return rows
      .filter(
        ({ artifact }) =>
          artifact.type === "pr" &&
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
      const readAuthority =
        evidence && (payload.kind === "push" || payload.kind === "pr")
          ? await db.transaction((tx) => frozenForgeReadAuthority(tx, evidence))
          : frozen;
      if (payload.kind === "push") {
        if (!payload.branch || !payload.headSha) return projection;
        const hasCandidate =
          "mode" in frozen
            ? (
                await resolveCodeOwnership(db, {
                  ...remoteOwnership(frozen),
                  branch: payload.branch,
                  headSha: payload.headSha,
                  requireConfirmedPush: true,
                })
              ).kind !== "none"
            : await hasPushBranchCandidate(db, frozen, payload.branch);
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
          pr.headBranch !== payload.headBranch ||
          ("mode" in frozen &&
            (pr.number !== payload.target.number || pr.targetBranch !== payload.baseBranch))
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
      if ("mode" in frozen)
        return { ...projection, payload: { ...payload, routingRefusal: "tag_commit_unverified" } };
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
