import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { recordDisclosureUnfurl } from "../outbound/disclosure-grants";
import {
  prepareSlackUnfurlReadSources,
  resolveSlackUnfurlDisclosure,
  transientSlackFailure,
} from "./unfurl-disclosure";
/** Persisted, generation-fenced decorations; titles require source-scoped entity disclosure. */
import { createHash } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { DisclosureEntity } from "@/server/db/json-types";
import {
  accounts,
  documents,
  documentRevisions,
  taskAttachments,
  taskChannels,
  projects,
  taskStates,
  tasks,
} from "@/server/db/schema";
import type { JsonValue } from "@/lib/json-value";
import type { ParsedEntityPath } from "@/lib/entity-urls";
import { taskStatusPresentation } from "@/lib/status-tone";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { loadSlackBindingContext, type SlackBindingContext } from "./access";
import { readSlackRoutingBindingRuntime } from "./routing-authority";
import { lockProviderSystemBindingContext } from "../access";
import {
  defaultAccountSlackClientFactory,
  type SlackClient,
  type AccountSlackClientFactory,
} from "./client";
import { asSlackAccountIntegration } from "./client";
import { escapeSlackEntities } from "./entities";
import { lookupIdentity, isAccountMember } from "./identity";
import {
  loadSlackAccountIntegration,
  persistSlackUnfurlProjection,
  slackUnfurlProjectionExists,
} from "./provider-storage";
import { parseUncUrl, readLinkSharedEvent, type LinkSharedEvent } from "./link-shared";
import { slackStatePayloadSchema, type SlackStatePayload } from "./state-payload";
import type { IntegrationProvider } from "../routing/registry";
import { RoutingDeferred } from "../routing/settlement-errors";
import { outboxCallerBoundary } from "../outbound/errors";

export interface SlackUnfurlDeps {
  db: AppDb;
  clientFactory?: AccountSlackClientFactory;
  resolveOrigin?: () => string | null;
}
/** What one pasted URL resolved to, after the tenant fence. */
type ResolvedEntity =
  | {
      kind: "task";
      taskId: string;
      accountId: string;
      number: number;
      title: string;
      projectSlug: string;
      status: string;
    }
  | {
      kind: "document";
      taskId: string;
      accountId: string;
      seq: number;
      title: string;
      projectSlug: string;
      updatedAt: Date;
      documentId: string;
      revisionId: string;
    };

/**
 * Resolve one parsed path to a row, applying the TENANT FENCE in the query
 * itself.
 *
 * `eq(projects.id, integration.projectId)` is in the WHERE clause rather than
 * checked afterwards on purpose: a fence that is a separate statement is a
 * fence somebody can forget to write. Nothing that misses it comes back at all.
 */
async function resolveEntity(
  db: AppDb,
  context: SlackBindingContext,
  parsed: ParsedEntityPath,
  channel: string,
): Promise<ResolvedEntity | null> {
  if (parsed.kind === "task") {
    const [row] = await db
      .select({
        taskId: tasks.id,
        accountId: projects.accountId,
        number: tasks.number,
        title: tasks.title,
        projectSlug: projects.slug,
        phase: taskStates.phase,
        outcome: taskStates.outcome,
        assessMode: taskStates.assessMode,
      })
      .from(tasks)
      .innerJoin(projects, eq(projects.id, tasks.projectId))
      .innerJoin(accounts, eq(accounts.id, projects.accountId))
      .leftJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(
        and(
          eq(projects.id, context.binding.projectId),
          eq(accounts.slug, parsed.accountSlug),
          eq(projects.slug, parsed.projectSlug),
          eq(tasks.number, parsed.taskNumber),
        ),
      )
      .limit(1);
    if (!row) return null;
    return {
      kind: "task",
      taskId: row.taskId,
      accountId: row.accountId,
      number: row.number,
      title: row.title,
      projectSlug: row.projectSlug,
      status: taskStatusLabel(row),
    };
  }

  const [row] = await db
    .select({
      documentId: documents.id,
      revisionId: documents.currentRevisionId,
      taskId: documents.sourceTaskId,
      accountId: projects.accountId,
      seq: documents.seq,
      title: documents.title,
      projectSlug: projects.slug,
      updatedAt: documents.updatedAt,
    })
    .from(documents)
    .innerJoin(projects, eq(projects.id, documents.projectId))
    .innerJoin(accounts, eq(accounts.id, projects.accountId))
    .where(
      and(
        eq(projects.id, context.binding.projectId),
        eq(accounts.slug, parsed.accountSlug),
        eq(projects.slug, parsed.projectSlug),
        eq(documents.seq, parsed.documentSeq),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  if (!row || row.title === null || row.revisionId === null) return null;
  const [attachment] = row.taskId
    ? []
    : await db
        .select({ taskId: taskAttachments.taskId })
        .from(taskAttachments)
        .innerJoin(taskChannels, eq(taskChannels.taskId, taskAttachments.taskId))
        .where(
          and(
            eq(taskAttachments.accountId, context.integration.accountId),
            eq(taskAttachments.taskProjectId, context.project.id),
            eq(taskAttachments.documentId, row.documentId),
            activeDocumentTaskAttachmentSql(taskAttachments),
            eq(taskChannels.provider, "slack"),
            eq(taskChannels.status, "active"),
            sql`${taskChannels.coordinates}->>'installationId' = ${context.integration.id}`,
            sql`${taskChannels.coordinates}->>'channel' = ${channel}`,
          ),
        )
        .orderBy(desc(taskAttachments.createdAt), desc(taskAttachments.id))
        .limit(1);
  const taskId = row.taskId ?? attachment?.taskId;
  if (!taskId) return null;
  if (parsed.kind === "documentRevision") {
    const [revision] = await db
      .select({
        id: documentRevisions.id,
        title: documentRevisions.title,
        createdAt: documentRevisions.createdAt,
      })
      .from(documentRevisions)
      .where(
        and(
          eq(documentRevisions.id, parsed.revisionId),
          eq(documentRevisions.documentId, row.documentId),
        ),
      )
      .limit(1);
    if (!revision) return null;
    return {
      kind: "document",
      ...row,
      taskId,
      title: revision.title,
      revisionId: revision.id,
      updatedAt: revision.createdAt,
    };
  }
  return {
    kind: "document",
    ...row,
    taskId,
    title: row.title,
    revisionId: row.revisionId,
  };
}

/**
 * `resolveEntity` for ONE candidate, converting a failure into "no card for
 * this link on this attempt" instead of "no cards for this message".
 *
 * A thrown lookup is not a refusal: it is reported as `retry`, so durable
 * `link_shared` demand is retried once every other link has been tried. The
 * error CLASS is logged and nothing else: this runs on ordinary channel traffic
 * and a database error message can echo the query.
 */
async function resolveOneCandidate(
  db: AppDb,
  context: SlackBindingContext,
  candidate: { url: string; parsed: ParsedEntityPath; channel: string },
): Promise<ResolvedEntity | null | "retry"> {
  try {
    return await resolveEntity(db, context, candidate.parsed, candidate.channel);
  } catch (error) {
    console.warn(
      `[slack-unfurl] resolving one link failed for integration ${context.integration.id} (${error instanceof Error ? error.name : "unknown"})`,
    );
    return "retry";
  }
}

/**
 * The user-facing status word, from the SAME mapper the web UI uses.
 *
 * A task with no `task_states` row is not a bug to throw on — it is a task
 * mid-creation — and "Created" is what the UI shows for the equivalent state.
 */
function taskStatusLabel(row: {
  phase: typeof taskStates.$inferSelect.phase | null;
  outcome: typeof taskStates.$inferSelect.outcome | null;
  assessMode: typeof taskStates.$inferSelect.assessMode | null;
}): string {
  if (row.phase === null || row.assessMode === null) return "Created";
  return taskStatusPresentation({
    state: { phase: row.phase, outcome: row.outcome, assessMode: row.assessMode },
  }).label;
}

function linkTarget(url: string): string {
  return escapeSlackEntities(url.replaceAll("|", "%7C"));
}

/** One Block Kit card. `link` is the pasted URL, normalized by {@link linkTarget}. */
function card(headline: string, detail: string): { blocks: JsonValue[] } {
  return {
    blocks: [
      {
        type: "section",
        text: { type: "mrkdwn", text: `${headline}\n${detail}` },
      },
    ],
  };
}

/** Fail closed for disclosure: only a successful read of an internal channel is `safe`. */
async function channelIsSafe(
  client: SlackClient,
  channel: string,
  signal?: AbortSignal,
): Promise<"safe" | "unsafe" | "retry"> {
  try {
    const info = await client.conversationsInfo({ channel }, signal ? { signal } : undefined);
    return info.externallyShared ? "unsafe" : "safe";
  } catch (error) {
    // Error CLASS only, never the body: `SlackApiError` carries the method and
    // code and nothing else, and this line runs on ordinary channel traffic.
    console.info(
      `[slack-unfurl] conversations.info refused for integration; not unfurling (${error instanceof Error ? error.name : "unknown"})`,
    );
    if (signal?.aborted) throw error;
    return transientSlackFailure(error instanceof Error ? error : null) ? "retry" : "unsafe";
  }
}

function restrictedCard(entity: ResolvedEntity, url: string): { blocks: JsonValue[] } {
  const link = linkTarget(url);
  return entity.kind === "task"
    ? card(`*<${link}|#${String(entity.number)}>*`, `${entity.projectSlug} · ${entity.status}`)
    : card(
        `*<${link}|Document #${String(entity.seq)}>*`,
        `${entity.projectSlug} · updated ${entity.updatedAt.toISOString().slice(0, 10)}`,
      );
}
/** The paste was interrupted by lost delivery ownership or its time budget; nothing more may be written. */
class SlackUnfurlInterrupted extends Error {}
/** Some link failed transiently after every other link was tried; durable demand retries it. */
export class SlackUnfurlRetryable extends Error {}

interface SlackUnfurlRunDeps extends SlackUnfurlDeps {
  signal?: AbortSignal;
  /** Called last inside every projection transaction; throws when the delivery claim is gone. */
  fence?: (tx: Parameters<Parameters<AppDb["transaction"]>[0]>[0]) => Promise<void>;
  /** Skip links whose projection already exists: a replay must not redo or overwrite committed work. */
  skipPersisted?: boolean;
  /** Frozen installation revisions the demand was admitted under. */
  expected?: { lifecycleRevision: number; accessRevision: number };
}

/** Test entry point for one binding: refusals and transient failures both leave the link bare. */
export async function handleSlackLinkSharedEvent(
  deps: SlackUnfurlDeps,
  args: { context: SlackBindingContext; event: Record<string, JsonValue> },
): Promise<void> {
  const origin = (deps.resolveOrigin ?? resolveUsableExternalPublicOrigin)();
  const event = origin ? readLinkSharedEvent(args.event, origin) : null;
  if (!origin || !event) return;
  await unfurlBindingLinks(deps, { origin, context: args.context, event });
}

/** Returns whether any link failed transiently; refusals leave a link bare without a retry. */
async function unfurlBindingLinks(
  deps: SlackUnfurlRunDeps,
  args: { origin: string; context: SlackBindingContext; event: LinkSharedEvent },
): Promise<{ retry: boolean }> {
  const { origin, event } = args;
  const signal = deps.signal;
  const lease = { lost: false };
  const fence =
    deps.fence &&
    (async (tx: Parameters<NonNullable<SlackUnfurlRunDeps["fence"]>>[0]) => {
      try {
        await deps.fence?.(tx);
      } catch (error) {
        lease.lost = true;
        throw error;
      }
    });
  const context = await loadSlackBindingContext(deps.db, {
    bindingId: args.context.binding.id,
    projectId: args.context.project.id,
  });
  if (!context || context.integration.id !== args.context.integration.id) return { retry: false };
  if (
    deps.expected &&
    (context.integration.lifecycleRevision !== deps.expected.lifecycleRevision ||
      context.integration.accessRevision !== deps.expected.accessRevision)
  )
    return { retry: false };
  const identity = await lookupIdentity(deps.db, {
    accountId: context.integration.accountId,
    provider: "slack",
    externalWorkspaceId: context.integration.externalWorkspaceId,
    externalUserId: event.user,
  });
  if (
    !identity ||
    !(await isAccountMember(deps.db, identity.userId, context.integration.accountId))
  )
    return { retry: false };
  let retry = false;
  const resolved: { url: string; entity: ResolvedEntity }[] = [];
  for (const url of event.urls) {
    const parsed = parseUncUrl(url, origin);
    if (!parsed) continue;
    const entity = await resolveOneCandidate(deps.db, context, {
      url,
      parsed,
      channel: event.channel,
    });
    if (entity === "retry") retry = true;
    else if (entity) resolved.push({ url, entity });
  }
  if (!resolved.length) return { retry };
  const client = (deps.clientFactory ?? defaultAccountSlackClientFactory)(
    asSlackAccountIntegration(context.integration),
  );
  const channel = await channelIsSafe(client, event.channel, signal);
  if (channel !== "safe") return { retry: retry || channel === "retry" };
  for (const { url, entity } of resolved) {
    signal?.throwIfAborted();
    const projectionKey = {
      accountIntegrationId: context.integration.id,
      channel: event.channel,
      messageTs: event.messageTs,
      urlHash: createHash("sha256").update(url).digest("hex"),
    };
    try {
      if (deps.skipPersisted && (await slackUnfurlProjectionExists(deps.db, projectionKey)))
        continue;
      const sources = await prepareSlackUnfurlReadSources(
        deps.db,
        {
          accountId: context.integration.accountId,
          projectId: context.project.id,
          taskId: entity.taskId,
          userId: identity.userId,
          installationId: context.integration.id,
          channel: event.channel,
        },
        signal,
      );
      await outboxCallerBoundary(() =>
        deps.db.transaction(async (tx) => {
          const locked = await lockProviderSystemBindingContext(tx, {
            accountIntegrationId: context.integration.id,
            bindingId: context.binding.id,
            projectId: context.project.id,
            provider: "slack",
            lifecycleRevision: context.integration.lifecycleRevision,
            accessRevision: context.integration.accessRevision,
            bindingRevision: context.binding.bindingRevision,
          });
          if (
            !locked ||
            !(await isAccountMember(tx, identity.userId, context.integration.accountId))
          )
            return;
          if (deps.skipPersisted && (await slackUnfurlProjectionExists(tx, projectionKey))) return;
          const linkedEntity: DisclosureEntity =
            entity.kind === "document"
              ? { kind: "document", id: entity.documentId, revision: entity.revisionId }
              : { kind: "task", id: entity.taskId, revision: "current" };
          const rich = await resolveSlackUnfurlDisclosure(tx, {
            taskId: entity.taskId,
            url,
            entity: linkedEntity,
            taskTitle: entity.kind === "task" ? entity.title : "",
            documentTitle: entity.kind === "document" ? entity.title : undefined,
            sources,
          });
          const projection = await persistSlackUnfurlProjection(tx, {
            accountId: context.integration.accountId,
            projectId: context.project.id,
            taskId: entity.taskId,
            accountIntegrationId: context.integration.id,
            bindingId: context.binding.id,
            sharerUserId: identity.userId,
            sharerProviderUserId: event.user,
            channel: event.channel,
            messageTs: event.messageTs,
            url,
            urlHash: projectionKey.urlHash,
            entity: rich?.entity ?? linkedEntity,
            lifecycleRevision: context.integration.lifecycleRevision,
            accessRevision: context.integration.accessRevision,
            bindingRevision: context.binding.bindingRevision,
            desired: rich ? "rich" : "restricted",
            restricted: restrictedCard(entity, url),
            rich: rich?.content ?? null,
            sourceChannelId: rich?.source.channel.id ?? null,
            sourceFingerprint: rich?.source.fingerprint ?? null,
            grantId: rich?.grant?.id ?? null,
            grantGeneration: rich?.grant?.generation ?? null,
            grantChannelId: rich?.grant?.channelId ?? null,
            cleanup: false,
          });
          if (rich?.grant)
            await recordDisclosureUnfurl(tx, {
              grantId: rich.grant.id,
              generation: rich.grant.generation,
              ref: {
                projectionId: projection.id,
                channelId: rich.grant.channelId,
                providerMessageId: event.messageTs,
                url,
              },
            });
          await fence?.(tx);
        }),
      );
    } catch {
      if (lease.lost || signal?.aborted) throw new SlackUnfurlInterrupted();
      console.warn("[slack-unfurl] projection demand failed");
      retry = true;
    }
  }
  return { retry };
}

/**
 * Durable `link_shared` demand admitted from an authenticated delivery.
 *
 * Every project lookup, project group and link is attempted. Refusals leave a
 * link bare; transient failures throw `SlackUnfurlRetryable` at the end so the
 * delivery is retried. Already-persisted projections are skipped, so a replay
 * neither re-reads nor overwrites a committed link.
 */
export async function processSlackLinkSharedFact(
  deps: {
    db: AppDb;
    clientFactory?: AccountSlackClientFactory;
    signal: AbortSignal;
    fence: NonNullable<SlackUnfurlRunDeps["fence"]>;
  },
  input: {
    accountId: string;
    installationId: string;
    fact: Extract<SlackStatePayload, { type: "link_shared" }>;
  },
): Promise<void> {
  const { db, signal } = deps;
  const { fact } = input;
  const origin = resolveUsableExternalPublicOrigin();
  if (!origin) return;
  const runtime = await loadSlackAccountIntegration(db, input.installationId);
  if (
    !runtime ||
    runtime.accountId !== input.accountId ||
    runtime.disabledAt !== null ||
    runtime.healthCheckedAt === null ||
    runtime.healthError !== null ||
    runtime.lifecycleRevision !== fact.lifecycleRevision ||
    runtime.accessRevision !== fact.accessRevision
  )
    return;
  const integration = asSlackAccountIntegration(runtime);
  let retry = false;
  const groups = new Map<string, { context: SlackBindingContext; urls: string[] }>();
  for (const url of fact.urls) {
    signal.throwIfAborted();
    const path = parseUncUrl(url, origin);
    if (!path) continue;
    try {
      const [project] = await db
        .select({ id: projects.id })
        .from(projects)
        .innerJoin(accounts, eq(accounts.id, projects.accountId))
        .where(
          and(
            eq(projects.accountId, integration.accountId),
            eq(accounts.slug, path.accountSlug),
            eq(projects.slug, path.projectSlug),
          ),
        )
        .limit(1);
      if (!project) continue;
      const group = groups.get(project.id);
      if (group) {
        group.urls.push(url);
        continue;
      }
      const context = await readSlackRoutingBindingRuntime(
        db,
        integration.accountId,
        integration.id,
        project.id,
      );
      if (context) groups.set(project.id, { context, urls: [url] });
    } catch {
      console.warn("[slack-unfurl] link project lookup failed");
      retry = true;
    }
  }
  const event = { channel: fact.channelId, user: fact.userId, messageTs: fact.messageTs };
  for (const { context, urls } of groups.values()) {
    try {
      const result = await unfurlBindingLinks(
        {
          db,
          clientFactory: deps.clientFactory,
          signal,
          fence: deps.fence,
          skipPersisted: true,
          expected: {
            lifecycleRevision: fact.lifecycleRevision,
            accessRevision: fact.accessRevision,
          },
        },
        { origin, context, event: { ...event, urls } },
      );
      if (result.retry) retry = true;
    } catch (error) {
      if (error instanceof SlackUnfurlInterrupted || signal.aborted) throw error;
      console.warn("[slack-unfurl] link group failed");
      retry = true;
    }
  }
  if (retry) throw new SlackUnfurlRetryable();
}

/** Slack `prepareStateFact`: link facts run their unfurl I/O here; every failure defers the delivery. */
export function createSlackStateFactPreparer(
  clientFactory?: AccountSlackClientFactory,
): NonNullable<IntegrationProvider["prepareStateFact"]> {
  return async (db, { inbox, signal, fence }) => {
    const parsed = slackStatePayloadSchema.safeParse(inbox.payload);
    if (inbox.provider !== "slack" || !parsed.success || parsed.data.type !== "link_shared") return;
    try {
      await processSlackLinkSharedFact(
        { db, clientFactory, signal, fence },
        { accountId: inbox.accountId, installationId: inbox.connectionKey, fact: parsed.data },
      );
    } catch (error) {
      // Class only: the cause can carry SQL parameters or provider bodies.
      console.warn(
        `[slack-unfurl] link fact deferred (${error instanceof Error ? error.name : "unknown"})`,
      );
      throw new RoutingDeferred("unfurl_pending");
    }
  };
}
