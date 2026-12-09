import { createHash } from "node:crypto";
import { and, desc, eq, isNull, sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { DisclosureEntity, DisclosureConsentSnapshot } from "@/server/db/json-types";
import {
  integrationDisclosureGrants,
  taskChannels,
  tasks,
  documentRevisions,
} from "@/server/db/schema";
import {
  readTaskChannel,
  hasHumanChannelReadAccess,
  prepareHumanChannelReadAccess,
} from "../outbound/channel-read";
import { listChannelsVisibleFrom } from "../outbound/disclosure";
import { findDisclosureGrantCoverage, lockDisclosureGrant } from "../outbound/disclosure-grants";
import { verifyViewerAccess } from "../routing/viewer-access";
import type { ChannelReadScope, TaskChannelRow } from "../routing/registry";
import { readSlackDisclosedResultContent, type SlackUnfurlProjection } from "./provider-storage";
import { escapeSlackEntities } from "./entities";
import { isJsonObject, jsonStringField, type JsonValue } from "@/lib/json-value";
import type { RenderedSlackResultCard } from "./result-card-render";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { McpToolError } from "@/server/engine/mcp-tool-error";
import { SlackApiError } from "./client";

interface Blocks {
  blocks: JsonValue[];
}
export interface UnfurlReadSource {
  scope: ChannelReadScope;
  channel: TaskChannelRow;
  fingerprint: string;
  viewerAccess?: Awaited<ReturnType<typeof prepareHumanChannelReadAccess>>;
}
export function unfurlSourceFingerprint(channel: TaskChannelRow): string {
  return createHash("sha256")
    .update(
      JSON.stringify([
        channel.id,
        channel.taskId,
        channel.provider,
        channel.kind,
        channel.logicalKey,
        channel.coordinates,
        channel.status,
        channel.privacy,
        channel.side,
        channel.ownerUserId,
        channel.accessRevision,
        channel.bindingRevision,
        channel.rootGeneration,
      ]),
    )
    .digest("hex");
}
function physicalSource(
  channel: TaskChannelRow,
  installationId: string,
  providerChannel: string,
): boolean {
  return (
    channel.provider === "slack" &&
    channel.coordinates.installationId === installationId &&
    channel.coordinates.channel === providerChannel
  );
}
/** Slack failures that say nothing about the channel or its reader. */
const TRANSIENT_SLACK_CODES = new Set([
  "timeout",
  "network_error",
  "malformed_response",
  "internal_error",
  "fatal_error",
  "ratelimited",
  "request_timeout",
  "service_unavailable",
  // Workspace migration into an org: Slack documents the API as temporarily unavailable.
  "team_added_to_org",
  "org_login_required",
]);
export function transientSlackFailure(error: Error | null): boolean {
  if (!(error instanceof SlackApiError)) return true;
  return (
    TRANSIENT_SLACK_CODES.has(error.code) ||
    error.status === 429 ||
    (error.status !== null && error.status >= 500)
  );
}

/** Read outcomes that are a decision about this source rather than a failure to decide. */
const REFUSED_SOURCE_READS = new Set([
  "channel_read_unauthorized",
  "channel_read_unsupported",
  "channel_root_pending",
  "channel_closed",
  "channel_not_found",
  "channel_read_unavailable",
]);
function unfurlSourceRefused(error: Error): boolean {
  if (error instanceof SlackApiError) return !transientSlackFailure(error);
  return (
    (error instanceof McpToolError || error.message === "channel_read_unavailable") &&
    REFUSED_SOURCE_READS.has(error.message)
  );
}

/** All network reads finish before the projection transaction. No transcript is retained in the unfurl. */
export async function prepareSlackUnfurlReadSources(
  db: AppDb,
  input: {
    accountId: string;
    projectId: string;
    taskId: string;
    userId: string;
    installationId: string;
    channel: string;
  },
  signal?: AbortSignal,
): Promise<UnfurlReadSource[]> {
  const channels = await db
    .select()
    .from(taskChannels)
    .where(
      and(
        eq(taskChannels.taskId, input.taskId),
        eq(taskChannels.provider, "slack"),
        eq(taskChannels.status, "active"),
        sql`${taskChannels.coordinates}->>'installationId' = ${input.installationId}`,
        sql`${taskChannels.coordinates}->>'channel' = ${input.channel}`,
      ),
    )
    .orderBy(taskChannels.id)
    .limit(8);
  const result: UnfurlReadSource[] = [];
  for (const channel of channels) {
    signal?.throwIfAborted();
    if (!physicalSource(channel, input.installationId, input.channel)) continue;
    const scope: ChannelReadScope = {
      kind: "human",
      accountId: input.accountId,
      projectId: input.projectId,
      taskId: input.taskId,
      userId: input.userId,
      sourceChannelId: channel.id,
    };
    try {
      await readTaskChannel(db, scope, channel.id, "readChannel", signal);
      const viewerAccess = await prepareHumanChannelReadAccess(db, scope);
      const allowed = await db.transaction(async (tx) => {
        const [source] = await tx
          .select()
          .from(taskChannels)
          .where(eq(taskChannels.id, channel.id));
        return (
          source &&
          unfurlSourceFingerprint(source) === unfurlSourceFingerprint(channel) &&
          (await hasHumanChannelReadAccess(tx, scope, source, source, viewerAccess))
        );
      });
      if (allowed)
        result.push({
          scope,
          channel,
          fingerprint: unfurlSourceFingerprint(channel),
          viewerAccess,
        });
    } catch (error) {
      // A definite refusal earns only the restricted tier; anything else is retried, never
      // persisted as a downgraded card.
      if (!(error instanceof Error) || !unfurlSourceRefused(error)) throw error;
    }
  }
  // A budget abort is not an unavailable source: never persist a downgraded card for it.
  signal?.throwIfAborted();
  return result;
}
async function visibleSource(tx: Tx, source: UnfurlReadSource) {
  const [current] = await tx
    .select()
    .from(taskChannels)
    .where(
      and(eq(taskChannels.id, source.channel.id), eq(taskChannels.taskId, source.scope.taskId)),
    );
  if (
    !current ||
    unfurlSourceFingerprint(current) !== source.fingerprint ||
    !(await hasHumanChannelReadAccess(tx, source.scope, current, current, source.viewerAccess))
  )
    return null;
  const visible = await listChannelsVisibleFrom(tx, current.id);
  return visible.some((channel) => channel.id === current.id) ? current : null;
}
function card(url: string, title: string, detail: string): Blocks {
  const link = escapeSlackEntities(url.replaceAll("|", "%7C"));
  return {
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*<${link}|${escapeSlackEntities(title.replace(/\s+/g, " ").slice(0, 160))}>*\n${escapeSlackEntities(detail).slice(0, 2800)}`,
        },
      },
    ],
  };
}
function disclosedResultCard(
  url: string,
  content: RenderedSlackResultCard,
  covered: DisclosureEntity[],
  snapshot: DisclosureConsentSnapshot,
): Blocks {
  const title = content.entity.entity_payload.attributes.title.text;
  const fields = content.entity.entity_payload.fields;
  const text = snapshot.resultSummary;
  const status = fields?.status;
  const statusText =
    status != null && isJsonObject(status) ? jsonStringField(status, "value") : null;
  const docs = snapshot.documents
    .filter((document) =>
      covered.some(
        (entity) =>
          entity.kind === "document" &&
          entity.id === document.documentId &&
          entity.revision === document.revision,
      ),
    )
    .map((document) =>
      document.version === null
        ? document.title
        : `${document.title} · revision ${String(document.version)}`,
    )
    .join("\n");
  return card(url, title, [statusText, text, docs].filter(Boolean).join("\n"));
}
export interface RichUnfurl {
  content: Blocks;
  entity: DisclosureEntity;
  source: UnfurlReadSource;
  grant: { id: string; generation: number; channelId: string } | null;
}
/** Task ownership precedes grant ownership; callers persist the returned exact snapshot in this tx. */
export async function resolveSlackUnfurlDisclosure(
  tx: Tx,
  input: {
    taskId: string;
    url: string;
    entity: DisclosureEntity;
    taskTitle: string;
    documentTitle?: string;
    sources: UnfurlReadSource[];
  },
): Promise<RichUnfurl | null> {
  const sources: UnfurlReadSource[] = [];
  // Acquire prepared provider authority before the task lock; later checks reuse those fences.
  for (const source of input.sources)
    if (!source.viewerAccess || (await verifyViewerAccess(tx, source.viewerAccess)))
      sources.push(source);
  const [task] = await tx.select().from(tasks).where(eq(tasks.id, input.taskId)).for(TASK_ROW_LOCK);
  if (!task) return null;
  for (const source of sources) {
    const current = await visibleSource(tx, source);
    if (!current) continue;
    let grant = null;
    if (input.entity.kind === "task") {
      const grants = await tx
        .select()
        .from(integrationDisclosureGrants)
        .where(
          and(
            eq(integrationDisclosureGrants.taskId, input.taskId),
            eq(integrationDisclosureGrants.purpose, "result"),
            sql`${integrationDisclosureGrants.scope}->>'kind' = 'exact_revision'`,
            isNull(integrationDisclosureGrants.revokedAt),
          ),
        )
        .orderBy(desc(integrationDisclosureGrants.createdAt), desc(integrationDisclosureGrants.id))
        .limit(32);
      grant =
        grants.find(
          (candidate) =>
            candidate.target.kind === "result_attempt" &&
            candidate.destinationChannelIds.includes(current.id),
        ) ?? null;
    } else {
      grant = await findDisclosureGrantCoverage(tx, {
        taskId: input.taskId,
        channelId: current.id,
        entity: input.entity,
      });
    }
    if (grant) {
      const locked = await lockDisclosureGrant(
        tx,
        { grantId: grant.id, generation: grant.generation },
        input.taskId,
      );
      if (locked.revokedAt || (locked.purpose === "result" && !locked.consentSnapshot)) continue;
      if (
        input.entity.kind === "task" &&
        locked.target.kind === "result_attempt" &&
        locked.consentSnapshot
      ) {
        const content = await readSlackDisclosedResultContent(tx, {
          grantId: locked.id,
          generation: locked.generation,
          channelId: current.id,
          attemptId: locked.target.id,
        });
        if (!content) continue;
        return {
          content: disclosedResultCard(
            input.url,
            content,
            locked.coveredEntities,
            locked.consentSnapshot,
          ),
          entity: locked.target,
          source,
          grant: { id: locked.id, generation: locked.generation, channelId: current.id },
        };
      }
      if (input.entity.kind === "document") {
        const [revision] = await tx
          .select({ title: documentRevisions.title, version: documentRevisions.version })
          .from(documentRevisions)
          .where(
            and(
              eq(documentRevisions.id, input.entity.revision),
              eq(documentRevisions.documentId, input.entity.id),
            ),
          );
        if (!revision) continue;
        const frozenDocument = locked.consentSnapshot?.documents.find(
          (document) =>
            document.documentId === input.entity.id && document.revision === input.entity.revision,
        );
        const title = locked.purpose === "result" ? frozenDocument?.title : revision.title;
        if (!title) continue;
        return {
          content: card(
            input.url,
            title,
            `Document · revision ${String(frozenDocument?.version ?? revision.version)}`,
          ),
          entity: input.entity,
          source,
          grant: { id: locked.id, generation: locked.generation, channelId: current.id },
        };
      }
    }
    // The shared human-source policy, not provider attachment or a task id alone, authorizes this tier.
    if (input.entity.kind === "task")
      return {
        content: card(input.url, input.taskTitle, `#${String(task.number)}`),
        entity: input.entity,
        source,
        grant: null,
      };
    if (input.entity.kind === "document")
      return {
        content: card(
          input.url,
          input.documentTitle ?? "Document",
          `Document · revision ${input.entity.revision}`,
        ),
        entity: input.entity,
        source,
        grant: null,
      };
  }
  return null;
}
/** Final read gate before bytes; failure can only downgrade, never mint another entity's content. */
export async function isSlackUnfurlRichLive(
  db: AppDb,
  row: SlackUnfurlProjection,
): Promise<boolean> {
  if (row.desired !== "rich" || !row.rich || !row.sourceChannelId || !row.sourceFingerprint)
    return false;
  const scope: ChannelReadScope = {
    kind: "human",
    taskId: row.taskId,
    projectId: row.projectId,
    accountId: row.accountId,
    userId: row.sharerUserId,
    sourceChannelId: row.sourceChannelId,
  };
  const viewerAccess = await prepareHumanChannelReadAccess(db, scope);
  return db.transaction(async (tx) => {
    if (viewerAccess && !(await verifyViewerAccess(tx, viewerAccess))) return false;
    const [task] = await tx.select().from(tasks).where(eq(tasks.id, row.taskId)).for(TASK_ROW_LOCK);
    const [source] = await tx
      .select()
      .from(taskChannels)
      .where(
        and(eq(taskChannels.id, row.sourceChannelId ?? ""), eq(taskChannels.taskId, row.taskId)),
      );
    if (
      !task ||
      !source ||
      unfurlSourceFingerprint(source) !== row.sourceFingerprint ||
      !physicalSource(source, row.accountIntegrationId, row.channel)
    )
      return false;
    if (!(await hasHumanChannelReadAccess(tx, scope, source, source, viewerAccess))) return false;
    const visible = await listChannelsVisibleFrom(tx, source.id);
    if (!visible.some((channel) => channel.id === source.id)) return false;
    if (!row.grantId) return true;
    if (row.grantGeneration === null || row.grantChannelId !== source.id) return false;
    const grant = await lockDisclosureGrant(
      tx,
      { grantId: row.grantId, generation: row.grantGeneration },
      row.taskId,
    );
    if (
      grant.revokedAt ||
      !grant.destinationChannelIds.includes(source.id) ||
      (grant.purpose === "result" && !grant.consentSnapshot)
    )
      return false;
    if (
      (grant.purpose === "result" && grant.target.kind !== "result_attempt") ||
      (grant.purpose === "summary" && grant.target.kind !== "summary_draft")
    )
      return false;
    return [grant.target, ...grant.coveredEntities].some(
      (entity) =>
        entity.kind === row.entity.kind &&
        entity.id === row.entity.id &&
        entity.revision === row.entity.revision,
    );
  });
}
