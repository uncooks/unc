import { and, eq } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { ChannelSpec, ForgeItemIntent } from "@/server/db/json-types";
import { projectGitRemotes, tasks } from "@/server/db/schema";
import { GitProviderError } from "@/server/git/errors";
import { createRemoteProvider } from "@/server/git/remote-credentials";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { effectiveGitRepoUrl } from "@/server/git/repo-url";
import { assertCanonicalRepoPath, canonicalRepoUrl } from "@/server/git/repo-url";
import { RuntimeRequiredError } from "@/server/git/runtime-required";
import { channelLogicalKey } from "../routing/channel-identity";
import {
  forgeRemoteRef,
  prepareForgeRemoteAuthority,
  revalidateForgeRemoteAuthority,
} from "./remote-authority";
import {
  forgeConnectionKey,
  forgeLogicalCoordinates,
  type ForgeCoordinates,
  type ForgeRoutingAuthority,
  type ForgeRemoteAuthority,
  type ForgeProvider,
  type ForgeRuntimeOperations,
  type ForgeTarget,
} from "./contracts";

export interface ForgeItemRef {
  targetKind: ForgeTarget["kind"];
  number: number;
}
type ListInput = ForgeRuntimeOperations["listForgeItems"]["input"];
interface ItemProject {
  gitProvider: ForgeProvider | null;
  repoUrl: string | null;
}

/** Callers authorize the actor against the project before any provider I/O. */
export interface ForgeItemsContext {
  db: AppDb;
  projectId: string;
  taskId?: string;
  signal?: AbortSignal;
}

export class ForgeItemsError extends Error {
  constructor(
    readonly code:
      | "forge_not_connected"
      | "forge_item_not_found"
      | "forge_connection_changed"
      | "channel_attachment_target_changed"
      | "invalid_forge_cursor",
  ) {
    super(code);
    this.name = "ForgeItemsError";
  }
}

function nativeRoute(provider: ForgeProvider, targetKind: ForgeItemRef["targetKind"]): string {
  return provider === "github"
    ? targetKind === "issue"
      ? "/issues/"
      : "/pull/"
    : targetKind === "issue"
      ? "/-/issues/"
      : "/-/merge_requests/";
}

function repositoryUrl(repoUrl: string): URL {
  const url = new URL(canonicalRepoUrl(repoUrl));
  url.pathname = url.pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
  return url;
}

function itemNumber(raw: string): number | null {
  if (!/^[1-9][0-9]*$/.test(raw)) return null;
  const number = Number(raw);
  return Number.isSafeInteger(number) ? number : null;
}

/** A pasted URL supplies coordinates only. It is never a provider request destination. */
export function parseForgeItemRef(project: ItemProject, input: string): ForgeItemRef | null {
  if (!project.repoUrl || !project.gitProvider) return null;
  const ref = input.trim();
  const short = /^(issue|pr|mr)\/([1-9][0-9]*)$/.exec(ref);
  if (short) {
    const number = itemNumber(short[2] ?? "");
    return number === null ? null : { targetKind: short[1] === "issue" ? "issue" : "pr", number };
  }

  try {
    if (!/^https?:\/\/[^/?#]+/i.test(ref)) return null;
    assertCanonicalRepoPath(ref);
    const pasted = new URL(ref);
    const repo = repositoryUrl(project.repoUrl);
    if (pasted.origin !== repo.origin || pasted.username || pasted.password) return null;
    for (const targetKind of ["issue", "pr"] as const) {
      const prefix = repo.pathname + nativeRoute(project.gitProvider, targetKind);
      if (!pasted.pathname.startsWith(prefix)) continue;
      const number = itemNumber(pasted.pathname.slice(prefix.length).replace(/\/$/, ""));
      if (number !== null) return { targetKind, number };
    }
  } catch {
    return null;
  }
  return null;
}

export function forgeItemLinks(frozen: ForgeRoutingAuthority, target: ForgeItemRef) {
  const { targetKind, number } = target;
  const kind = targetKind === "issue" ? "issue" : frozen.provider === "github" ? "pr" : "mr";
  const repo = repositoryUrl(frozen.repository.url);
  return {
    ref: `${kind}/${number}`,
    url: `${repo.origin}${repo.pathname}${nativeRoute(frozen.provider, targetKind)}${number}`,
  };
}

/** Canonical attachment identity, independent of forge-authored display fields. */
export function forgeItemChannel(frozen: ForgeRoutingAuthority, target: ForgeItemRef) {
  const coordinates = {
    connectionKey: forgeConnectionKey(frozen.provider, frozen.config),
    host: frozen.repository.host,
    repoId: frozen.repository.id,
    repoPath: frozen.repository.fullPath,
    targetKind: target.targetKind,
    authority: frozen,
    number: target.number,
    confidential: false,
  } satisfies Omit<ForgeCoordinates, "authority"> & { authority: ForgeRoutingAuthority };
  const channel = {
    provider: frozen.provider,
    kind: target.targetKind === "issue" ? "issue_comment" : "pr_comment",
    destination: coordinates,
    result: false,
    triggerOrigin: false,
  } satisfies ChannelSpec;
  return { coordinates, channel, logicalKey: channelLogicalKey(channel) };
}

async function projectConnection(
  ctx: ForgeItemsContext,
  missing: "forge_not_connected" | "channel_attachment_target_changed" = "forge_not_connected",
) {
  const query = ctx.db
    .select({
      accountId: projectGitRemotes.accountId,
      projectId: projectGitRemotes.projectId,
      remoteId: projectGitRemotes.id,
    })
    .from(projectGitRemotes);
  const scope = and(
    eq(projectGitRemotes.projectId, ctx.projectId),
    eq(projectGitRemotes.state, "attached"),
  );
  const [ref] = ctx.taskId
    ? await query
        .innerJoin(
          tasks,
          and(
            eq(tasks.id, ctx.taskId),
            eq(tasks.projectId, projectGitRemotes.projectId),
            eq(tasks.remoteId, projectGitRemotes.id),
          ),
        )
        .where(scope)
        .limit(1)
    : await query.where(and(scope, eq(projectGitRemotes.isDefault, true))).limit(1);
  const frozen = ref && (await prepareForgeRemoteAuthority(ctx.db, ref));
  if (!frozen) throw new ForgeItemsError(missing);
  return {
    project: { gitProvider: frozen.provider, repoUrl: effectiveGitRepoUrl(frozen.repository.url) },
    frozen,
  };
}

async function runAgainstFrozen<T>(
  ctx: ForgeItemsContext,
  frozen: ForgeRemoteAuthority,
  fn: (provider: Awaited<ReturnType<typeof createRemoteProvider>>) => Promise<T>,
): Promise<T> {
  try {
    const client = await createRemoteProvider(ctx.db, forgeRemoteRef(frozen), frozen.anchor, {
      signal: ctx.signal,
      branchIndependent: true,
    });
    const result = await fn(client);
    if (!(await revalidateForgeRemoteAuthority(ctx.db, frozen)))
      throw new ForgeItemsError("forge_connection_changed");
    return result;
  } catch (error) {
    if (error instanceof RuntimeRequiredError) throw new ForgeItemsError("forge_not_connected");
    if (error instanceof CoverageChangedError)
      throw new ForgeItemsError("forge_connection_changed");
    if (
      error instanceof GitProviderError &&
      ["not_found", "forbidden", "unauthorized"].includes(error.errorClass ?? "")
    )
      throw new ForgeItemsError("forge_item_not_found");
    throw error;
  }
}

interface ListFilters {
  kind?: ListInput["targetKind"];
  state?: ListInput["state"];
  query?: string;
  cursor?: string;
}

function parseCursor(cursor: string | undefined, kind: ListFilters["kind"]) {
  if (cursor === undefined)
    return { issue: kind === "pr" ? null : 1, pr: kind === "issue" ? null : 1 };
  const match = /^(-|[1-9][0-9]?|100):(-|[1-9][0-9]?|100)$/.exec(cursor);
  if (!match || match[0] !== cursor) throw new ForgeItemsError("invalid_forge_cursor");
  return {
    issue: kind === "pr" || match[1] === "-" ? null : Number(match[1]),
    pr: kind === "issue" || match[2] === "-" ? null : Number(match[2]),
  };
}

/** Only endpoint refusals can be isolated to one kind; a 401 can invalidate the credential. */
function isUnavailableForgeKindError(error: GitProviderError): boolean {
  return (
    (error.errorClass === "forbidden" && error.statusCode === 403) ||
    (error.errorClass === "not_found" && error.statusCode === 404) ||
    (error.errorClass === "invalid" && error.statusCode === 410)
  );
}

export async function listProjectForgeItems(ctx: ForgeItemsContext, filters: ListFilters) {
  const pages = parseCursor(filters.cursor, filters.kind);
  const state = filters.state ?? "open";
  const { frozen } = await projectConnection(ctx);
  const allowPartial = pages.issue !== null && pages.pr !== null;
  const { issue, pr, unavailableKind } = await runAgainstFrozen(ctx, frozen, async (client) => {
    async function list(targetKind: ListInput["targetKind"]) {
      const page = pages[targetKind];
      if (page === null) return { result: null };
      try {
        return {
          result: await client.listForgeItems({ targetKind, state, query: filters.query, page }),
        };
      } catch (error) {
        if (
          !allowPartial ||
          !(error instanceof GitProviderError) ||
          !isUnavailableForgeKindError(error)
        )
          throw error;
        return { result: null, refusal: error };
      }
    }
    const [issues, pulls] = await Promise.all([list("issue"), list("pr")]);
    if (issues.refusal && pulls.refusal) throw issues.refusal;
    const unavailableKind: ListInput["targetKind"] | undefined = issues.refusal
      ? "issue"
      : pulls.refusal
        ? "pr"
        : undefined;
    return { issue: issues.result, pr: pulls.result, unavailableKind };
  });
  return {
    unavailableKind,
    state,
    kind: filters.kind,
    items: [issue, pr].flatMap((result) =>
      (result?.items ?? []).map((item) => {
        const { channel, logicalKey } = forgeItemChannel(frozen, item);
        return {
          ...item,
          ...forgeItemLinks(frozen, item),
          logicalKey,
          channel: { ...channel, destination: forgeLogicalCoordinates(channel.destination) },
        };
      }),
    ),
    nextCursor:
      issue?.nextPage !== undefined || pr?.nextPage !== undefined
        ? `${issue?.nextPage ?? "-"}:${pr?.nextPage ?? "-"}`
        : undefined,
  };
}

/** The public repository window never grants confidential access, even if a task has a private attachment. */
export async function readProjectForgeItem(
  ctx: ForgeItemsContext,
  input: (ForgeItemRef | { ref: string }) & {
    includeConversation: boolean;
    expectedTarget?: ForgeItemIntent;
  },
) {
  const { project, frozen } = await projectConnection(
    ctx,
    input.expectedTarget ? "channel_attachment_target_changed" : "forge_not_connected",
  );
  const target = "ref" in input ? parseForgeItemRef(project, input.ref) : input;
  if (!target)
    throw new ForgeItemsError(
      input.expectedTarget ? "channel_attachment_target_changed" : "forge_item_not_found",
    );
  const { targetKind, number } = target;
  const expected = input.expectedTarget;
  if (
    expected &&
    (frozen.repository.host !== expected.host ||
      frozen.repository.id !== expected.repoId ||
      targetKind !== expected.targetKind ||
      number !== expected.number)
  )
    throw new ForgeItemsError("channel_attachment_target_changed");
  const result = await runAgainstFrozen(ctx, frozen, (client) =>
    client.readForgeItem({
      targetKind,
      number,
      includeConversation: input.includeConversation,
      allowConfidential: false,
    }),
  );
  if (
    result.item.confidential ||
    result.item.number !== number ||
    result.item.targetKind !== targetKind
  )
    throw new ForgeItemsError("forge_item_not_found");
  const links = forgeItemLinks(frozen, target);
  return {
    ...result,
    item: { ...result.item, url: links.url },
    ...links,
    ...forgeItemChannel(frozen, target),
    targetKind,
    number,
    frozen,
  };
}
