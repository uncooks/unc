import { wakeDueWorkJobs } from "@/server/scheduler/due-work-poke";
import { idleClaimProbe } from "@/server/scheduler/idle-claim-probe";
import { classifyExternalFailure, externalBlockedWorkSql } from "@/server/external-failure";
import {
  withSlackExternalClient,
  slackInstallationBlockedSql,
  SlackExternalAdmissionSuperseded,
} from "./external-work";
import {
  beginProviderDispatchLease,
  assertProviderDispatchLease,
  providerDispatchSignal,
  SLACK_PROVIDER_CALL_MAX_MS,
} from "@/server/db/provider-dispatch-lease";
import type { SlackAttemptOptions } from "./client";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
/**
 * Import a Slack Canvas that a human linked in a task's Slack conversation.
 *
 * Ingress arms one `canvas_import_requests` row per Canvas ref in the author's
 * own message, in the ingress transaction. The Canvas sweep claims due rows,
 * reads `files.info` with the bound installation client, checks type, team,
 * bot write access and requester access, then attaches the document that
 * already backs the Canvas in this provider scope or creates a task-placed
 * `canvas` document with an `imported` live binding and an exact observation.
 * Every failure posts one fail-soft thread notice per link.
 *
 * Every settlement is fenced on the claim's lease token and `state = pending`.
 * A settlement that matches no row rolls its transaction back: the lease was
 * re-claimed, or retention deleted the row.
 */
import { and, asc, eq, inArray, isNotNull, sql, type SQL } from "drizzle-orm";
import {
  canvasLeaseAttempt,
  withCanvasLeaseClient,
  CanvasLeaseLostError,
  CANVAS_JOB_LEASE_MS,
} from "./due-work/canvas-lease";
import { ulid } from "ulid";

import { CANVAS_DOCUMENT_KIND_NAME } from "@/lib/document-markdown";
import { withoutProviderQuotedContent } from "@/lib/document-ref-ingress";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import type {
  SlackCanvasInstallationAuthority,
  SlackCanvasSourceAuthority,
} from "@/server/db/json-types";
import { TASK_ROW_LOCK } from "@/server/db/row-locks";
import { lockRoutingAuthorityFences } from "../routing/access-fence";
import {
  recheckSlackCanvasSourceAuthority,
  slackCanvasSourceAuthorityFences,
  SlackCanvasAuthorityError,
} from "./canvas-authority";
import { enqueueCanvasImportNotice, type CanvasImportFailureReason } from "./canvas-import-notices";
import type { AppDb } from "@/server/db/client";
import {
  canvasImportRequests,
  documentBindings,
  documents,
  integrationEntities,
  tasks,
} from "@/server/db/schema";
import { McpToolError } from "@/server/engine/delivery";
import {
  dispatchDocumentAttachmentNotices,
  grantDocumentAttachmentAsHumanInTransaction,
  reserveDocumentAttachmentNoticesInTransaction,
  type DocumentAttachmentNoticeTrigger,
} from "@/server/engine/document-attachments";
import {
  createImportedProviderDocumentInTransaction,
  publishCommittedDocumentChanges,
  recordImportedProviderObservationInTransaction,
} from "@/server/engine/documents";
import { EmittedSystemInputs } from "@/server/engine/pending-input-insert";
import type { Tx } from "@/server/task-state/tx";
import {
  bindProviderDocument,
  providerScopeIdentity,
  upsertProviderEntity,
} from "@/server/integrations/provider-entities";
import type { ProviderBindingIdentity } from "@/server/integrations/provider-registry";
import { loadSlackBindingContext, type SlackBindingContext } from "./access";
import { lockCanvasTaskInTransaction, lockCanvasTasksInTransaction } from "./canvas-lock";
import { readSlackCanvasWithClient } from "./canvas-provider-adapter";
import { parseCanvasObservationResult } from "./canvas-round-trip-service";
import { requestCanvasSync } from "./canvas-sync-requests";
import {
  defaultSlackClientFactory,
  flattenSlackBindingContext,
  SlackApiError,
  type SlackCanvasFileInfo,
  type SlackClientFactory,
} from "./client";
import { requestCanvasPulls } from "./canvas-pull-demand";

type DbWriter = AppDb | Tx;
export type CanvasImportRequestRow = typeof canvasImportRequests.$inferSelect;

/** At most this many distinct Canvas refs per message are armed. */
export const MAX_CANVAS_IMPORTS_PER_MESSAGE = 10;
/** A transient failure or a bot-created defer fails the row at this attempt count. */
export const MAX_CANVAS_IMPORT_ATTEMPTS = 5;
export const canvasImportLeaseColumns = {
  table: canvasImportRequests,
  idColumn: canvasImportRequests.id,
  dueColumn: canvasImportRequests.nextAttemptAt,
  claimTokenColumn: canvasImportRequests.leaseToken,
  rowLock: "update" as const,
  claimUntilColumn: canvasImportRequests.leaseExpiresAt,
};
const BACKOFF_BASE_SECONDS = 30;
const BACKOFF_MAX_SECONDS = 600;
const MAX_BLOCK_DEPTH = 8;
const MAX_BLOCK_NODES = 500;
const IMPORT_RATIONALE = "Imported from a Slack Canvas link";
/** An unproven-team row whose `files.info` never named the bound team. */
const TEAM_UNPROVEN_CODE = "team_unproven";

const TEAM_ID = /^[TE][A-Z0-9]{8,12}$/;
const CANVAS_ID = /^F[A-Z0-9]{8,12}$/;
const CANVAS_PATH = /^\/docs\/([^/]+)\/([^/]+)$/;
const TEXT_LINK = /<(https:\/\/[^<>|\s]+)(?:\|[^<>]*)?>/g;
const CANVAS_MIMETYPE = "application/vnd.slack-docs";
const CANVAS_FILETYPE = "quip";
const TRANSIENT_SLACK_CODES = new Set([
  "timeout",
  "network_error",
  "internal_error",
  "fatal_error",
  "ratelimited",
  "rate_limited",
  "malformed_response",
]);

/** The author's own message, as ingress received it. Attachments and unfurls are never read. */
export interface SlackCanvasRefSource {
  blocks?: JsonValue;
  text?: string | null;
}

/** A Canvas URL's team and Canvas ids. */
interface SlackCanvasUrl {
  team: string;
  canvasId: string;
}

/**
 * The team and Canvas a URL names, or null. Exact `https:`, no userinfo, no
 * port, host `slack.com` or a `*.slack.com` subdomain, path exactly
 * `/docs/<team>/<canvas>`, canonical ids. The team is unchecked.
 */
function parseSlackCanvasUrl(value: string): SlackCanvasUrl | null {
  if (!value.startsWith("https://")) return null;
  const authority = /^https:\/\/([^/?#]*)/.exec(value)?.[1] ?? "";
  if (authority.includes("@") || authority.includes(":")) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
  const host = url.hostname;
  if (host !== "slack.com" && !host.endsWith(".slack.com")) return null;
  const match = CANVAS_PATH.exec(url.pathname);
  const team = match?.[1];
  const canvasId = match?.[2];
  if (!team || !canvasId || !TEAM_ID.test(team) || !CANVAS_ID.test(canvasId)) return null;
  return { team, canvasId };
}

/**
 * The Canvas id a URL names, or null. The URL rules are `parseSlackCanvasUrl`'s,
 * and the team must be `workspaceId`.
 */
export function slackCanvasIdFromUrl(value: string, workspaceId: string): string | null {
  const parsed = parseSlackCanvasUrl(value);
  return parsed?.team === workspaceId ? parsed.canvasId : null;
}

/**
 * One Canvas a message references. `teamProven` is false for a bare `canvas`
 * node whose flat text names no `/docs/<team>/<canvas>` URL for it; the
 * processor then proves the team from the `files.info` permalink.
 */
export interface SlackCanvasRef {
  canvasId: string;
  teamProven: boolean;
}

interface RefWalkState {
  refs: SlackCanvasRef[];
  nodes: number;
  workspaceId: string;
  /** Teams each Canvas id is linked under anywhere in the flat text. */
  textTeams: ReadonlyMap<string, ReadonlySet<string>>;
}

function walkRichTextNode(state: RefWalkState, node: JsonValue, depth: number): void {
  if (depth > MAX_BLOCK_DEPTH || state.nodes >= MAX_BLOCK_NODES) return;
  if (Array.isArray(node)) {
    for (const child of node) walkRichTextNode(state, child, depth + 1);
    return;
  }
  if (!isJsonObject(node)) return;
  state.nodes += 1;
  const type = typeof node.type === "string" ? node.type : "";
  // Quoted, preformatted and inline-code content is somebody citing text.
  if (type === "rich_text_quote" || type === "rich_text_preformatted") return;
  const style = node.style !== undefined && isJsonObject(node.style) ? node.style : null;
  if (style?.code === true) return;
  if (type === "link") {
    const canvasId =
      typeof node.url === "string" ? slackCanvasIdFromUrl(node.url, state.workspaceId) : null;
    if (canvasId) state.refs.push({ canvasId, teamProven: true });
    return;
  }
  if (type === "canvas") {
    if (typeof node.file_id === "string" && CANVAS_ID.test(node.file_id)) {
      const ref = canvasNodeRef(node.file_id, state);
      if (ref) state.refs.push(ref);
    }
    return;
  }
  if (type !== "rich_text" && !type.startsWith("rich_text_")) return;
  const elements = node.elements;
  if (Array.isArray(elements)) {
    for (const child of elements) walkRichTextNode(state, child, depth + 1);
  }
}

/**
 * A bare `canvas` node carries only `file_id`; Slack keeps the pasted
 * `/docs/<team>/<canvas>` URL in the flat text. Any foreign team for the id
 * drops the ref, the bound team proves it, and no URL leaves it unproven.
 */
function canvasNodeRef(canvasId: string, state: RefWalkState): SlackCanvasRef | null {
  const teams = state.textTeams.get(canvasId);
  if (!teams) return { canvasId, teamProven: false };
  for (const team of teams) if (team !== state.workspaceId) return null;
  return { canvasId, teamProven: true };
}

function canvasTeamsFromText(text: string): Map<string, Set<string>> {
  const teams = new Map<string, Set<string>>();
  for (const match of text.matchAll(TEXT_LINK)) {
    const url = match[1]?.replaceAll("&amp;", "&");
    const parsed = url ? parseSlackCanvasUrl(url) : null;
    if (!parsed) continue;
    const seen = teams.get(parsed.canvasId) ?? new Set<string>();
    seen.add(parsed.team);
    teams.set(parsed.canvasId, seen);
  }
  return teams;
}

function refsFromBlocks(
  blocks: JsonValue | undefined,
  text: string,
  workspaceId: string,
): SlackCanvasRef[] | null {
  if (!Array.isArray(blocks)) return null;
  const state: RefWalkState = {
    refs: [],
    nodes: 0,
    workspaceId,
    textTeams: canvasTeamsFromText(text),
  };
  let sawRichText = false;
  for (const block of blocks) {
    if (!isJsonObject(block) || block.type !== "rich_text") continue;
    sawRichText = true;
    const elements = block.elements;
    if (Array.isArray(elements)) {
      for (const element of elements) walkRichTextNode(state, element, 1);
    }
  }
  return sawRichText ? state.refs : null;
}

function refsFromText(text: string, workspaceId: string): SlackCanvasRef[] {
  const refs: SlackCanvasRef[] = [];
  let fenced = false;
  for (const line of withoutProviderQuotedContent(text).split("\n")) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith("```")) {
      // A line that opens and closes a fence is code on its own.
      const closes = trimmed.length > 3 && trimmed.slice(3).includes("```");
      if (!closes) fenced = !fenced;
      continue;
    }
    if (fenced || trimmed.startsWith(">") || trimmed.startsWith("&gt;")) continue;
    const prose = line.replace(/`[^`]*`/g, " ");
    for (const match of prose.matchAll(TEXT_LINK)) {
      const url = match[1]?.replaceAll("&amp;", "&");
      const canvasId = url ? slackCanvasIdFromUrl(url, workspaceId) : null;
      if (canvasId) refs.push({ canvasId, teamProven: true });
    }
  }
  return refs;
}

/**
 * Distinct Canvas refs a message links, in document order. Rich-text blocks
 * win: labelled links are `link` nodes, bare pastes are `canvas` nodes whose
 * team comes from the flat text's URL for the same id. Links are scanned from
 * the flat text only when the message has no rich-text block. A ref seen both
 * proven and unproven is proven.
 */
export function extractSlackCanvasRefs(
  message: SlackCanvasRefSource,
  workspaceId: string | null,
): SlackCanvasRef[] {
  if (!workspaceId || !TEAM_ID.test(workspaceId)) return [];
  const text = message.text ?? "";
  const refs = refsFromBlocks(message.blocks, text, workspaceId) ?? refsFromText(text, workspaceId);
  return dedupeCanvasRefs(refs);
}

function dedupeCanvasRefs(refs: readonly SlackCanvasRef[]): SlackCanvasRef[] {
  const byId = new Map<string, SlackCanvasRef>();
  for (const ref of refs) {
    const seen = byId.get(ref.canvasId);
    if (!seen) byId.set(ref.canvasId, { ...ref });
    else if (ref.teamProven) seen.teamProven = true;
  }
  return [...byId.values()];
}

export interface ArmCanvasImportsInput {
  context: SlackBindingContext;
  hostTaskId: string;
  /** The unc user the message author maps to. */
  requestedByUserId: string;
  /** The message author's Slack user id. */
  requesterExternalUserId: string;
  sourceRefId: string | null;
  sourceAuthority: SlackCanvasSourceAuthority;
  channelId: string;
  messageTs: string;
  threadTs: string;
  /** Refs in document order; only the first ten distinct ids are armed. */
  refs: readonly SlackCanvasRef[];
}

/**
 * Arm one request per Canvas ref in the ingress transaction. A repeated ref
 * re-arms only a `failed` row, from the new message. Refs past the cap get one
 * overflow notice on the message.
 */
export async function armCanvasImportsInTransaction(
  tx: Tx,
  input: ArmCanvasImportsInput,
): Promise<{ armed: number; overflow: number }> {
  const workspaceId = input.context.integration.externalWorkspaceId;
  const refs = dedupeCanvasRefs(input.refs);
  if (!workspaceId || !input.requesterExternalUserId || refs.length === 0) {
    return { armed: 0, overflow: 0 };
  }
  const armedRefs = refs.slice(0, MAX_CANVAS_IMPORTS_PER_MESSAGE);
  const overflow = refs.length - armedRefs.length;
  const message = {
    accountIntegrationId: input.context.integration.id,
    projectIntegrationId: input.context.binding.id,
    externalWorkspaceId: workspaceId,
    sourceAuthority: input.sourceAuthority,
    requestedByUserId: input.requestedByUserId,
    requesterExternalUserId: input.requesterExternalUserId,
    sourceRefId: input.sourceRefId,
    channelId: input.channelId,
    messageTs: input.messageTs,
    threadTs: input.threadTs,
  };
  const armed = await tx.execute<{ allowed: boolean }>(sql`
    WITH admission AS MATERIALIZED (
      SELECT NOT ${slackInstallationBlockedSql(input.context.integration.id)} AS allowed
    ), inserted AS (
      INSERT INTO ${canvasImportRequests}
        (id, account_id, project_id, host_task_id, canvas_id, team_proven,
         account_integration_id, project_integration_id, external_workspace_id,
         source_authority, requested_by_user_id, requester_external_user_id,
         source_ref_id, channel_id, message_ts, thread_ts)
      SELECT v.id, ${input.context.integration.accountId}, ${input.context.binding.projectId},
        ${input.hostTaskId}, v.canvas_id, v.team_proven,
        ${message.accountIntegrationId}, ${message.projectIntegrationId}, ${workspaceId},
        ${JSON.stringify(message.sourceAuthority)}::jsonb, ${message.requestedByUserId},
        ${message.requesterExternalUserId}, ${message.sourceRefId}, ${message.channelId},
        ${message.messageTs}, ${message.threadTs}
      FROM jsonb_to_recordset(${JSON.stringify(armedRefs.map((ref) => ({ id: ulid(), canvas_id: ref.canvasId, team_proven: ref.teamProven })))}::jsonb)
        AS v(id text, canvas_id text, team_proven boolean), admission
      WHERE admission.allowed
      ON CONFLICT (host_task_id, canvas_id) DO UPDATE SET
        account_integration_id = EXCLUDED.account_integration_id,
        project_integration_id = EXCLUDED.project_integration_id,
        external_workspace_id = EXCLUDED.external_workspace_id,
        source_authority = EXCLUDED.source_authority,
        requested_by_user_id = EXCLUDED.requested_by_user_id,
        requester_external_user_id = EXCLUDED.requester_external_user_id,
        source_ref_id = EXCLUDED.source_ref_id, channel_id = EXCLUDED.channel_id,
        message_ts = EXCLUDED.message_ts, thread_ts = EXCLUDED.thread_ts,
        team_proven = EXCLUDED.team_proven, state = 'pending', outcome = NULL,
        failure_code = NULL, attempts = 0, next_attempt_at = date_trunc('milliseconds', now()),
        lease_token = NULL, lease_expires_at = NULL, document_id = NULL, binding_id = NULL,
        updated_at = date_trunc('milliseconds', now())
      WHERE canvas_import_requests.state = 'failed' AND (SELECT allowed FROM admission)
      RETURNING id
    ) SELECT allowed FROM admission`);
  if (!armed.rows[0]?.allowed) return { armed: 0, overflow: 0 };
  // A link to a Canvas that already backs a document reads it again; an
  // unbound one is read by its import.
  await requestCanvasPulls(tx, {
    accountIntegrationId: input.context.integration.id,
    canvasIds: armedRefs.map((ref) => ref.canvasId),
  });
  if (overflow > 0) {
    const [request] = await tx
      .select()
      .from(canvasImportRequests)
      .where(
        and(
          eq(canvasImportRequests.hostTaskId, input.hostTaskId),
          eq(canvasImportRequests.canvasId, armedRefs[0]?.canvasId ?? ""),
        ),
      )
      .limit(1);
    if (request && request.sourceAuthority?.inboxId === input.sourceAuthority.inboxId)
      await enqueueCanvasImportNotice(tx, { request, reason: "overflow", overflow });
  }
  return { armed: armedRefs.length, overflow };
}

/**
 * The bot's own relation (`files.info` `file.access`) decides every
 * write-access check. Live samples on human-made Canvases: a view-only share
 * gives `read`, a can-edit share gives `write`, and `editable` is `true` in
 * both, so it says nothing about the bot. A bot-created Canvas gives `owner`.
 * Anything else counts as read-only.
 */
export function canvasBotCanWrite(info: SlackCanvasFileInfo): boolean {
  return info.access === "owner" || info.access === "write";
}

function isSlackCanvas(info: SlackCanvasFileInfo): boolean {
  return info.filetype === CANVAS_FILETYPE && info.mimetype === CANVAS_MIMETYPE;
}

/** The requester can see the Canvas: shared into the conversation, owned by the requester, or explicit access. */
function requesterCanAccess(info: SlackCanvasFileInfo, request: CanvasImportRequestRow): boolean {
  if (
    info.channels.includes(request.channelId) ||
    info.groups.includes(request.channelId) ||
    info.ims.includes(request.channelId) ||
    info.shareConversationIds.includes(request.channelId)
  ) {
    return true;
  }
  if (info.user === request.requesterExternalUserId) return true;
  return info.usersWithFileAccess.some((entry) => entry.userId === request.requesterExternalUserId);
}

type FailureReason = CanvasImportFailureReason;

class StaleCanvasImportClaim extends Error {
  constructor() {
    super("canvas import claim is stale");
    this.name = "StaleCanvasImportClaim";
  }
}

class CanvasBoundElsewhere extends Error {
  constructor() {
    super("canvas binding appeared during import");
    this.name = "CanvasBoundElsewhere";
  }
}

async function settle(
  tx: DbWriter,
  claim: CanvasImportRequestRow,
  set: Partial<{
    state: CanvasImportRequestRow["state"] | SQL;
    outcome: CanvasImportRequestRow["outcome"];
    failureCode: string | null | SQL;
    attempts: number;
    nextAttemptAt: ReturnType<typeof sql>;
    documentId: string | null;
    bindingId: string | null;
  }>,
  suppressBlocked = false,
): Promise<boolean> {
  const blocked = slackInstallationBlockedSql(claim.accountIntegrationId);
  const settled = await tx
    .update(canvasImportRequests)
    .set({
      ...set,
      ...(suppressBlocked
        ? {
            state: sql`CASE WHEN ${blocked} THEN 'failed' ELSE ${set.state ?? "pending"} END`,
            failureCode: sql`CASE WHEN ${blocked} THEN 'external_cause_blocked' ELSE ${set.failureCode ?? null} END`,
            nextAttemptAt: sql`CASE WHEN ${blocked} THEN ${canvasImportRequests.nextAttemptAt} ELSE ${set.nextAttemptAt ?? sql`${canvasImportRequests.nextAttemptAt}`} END`,
          }
        : {}),
      leaseToken: null,
      leaseExpiresAt: null,
      updatedAt: sql`date_trunc('milliseconds', now())`,
    })
    .where(
      and(
        eq(canvasImportRequests.id, claim.id),
        eq(canvasImportRequests.leaseToken, claim.leaseToken ?? ""),
        sql`${canvasImportRequests.leaseExpiresAt} > CURRENT_TIMESTAMP`,
        eq(canvasImportRequests.state, "pending"),
      ),
    )
    .returning({
      id: canvasImportRequests.id,
      blocked: suppressBlocked ? blocked : sql<boolean>`false`,
    });
  if (settled.length !== 1) throw new StaleCanvasImportClaim();
  return settled[0]?.blocked ?? false;
}

async function failQuietly(db: AppDb, claim: CanvasImportRequestRow, code: string): Promise<void> {
  await db.transaction((tx) => settle(tx, claim, { state: "failed", failureCode: code }));
}

/** Canvas prelocks precede this provider/member/task/channel prefix. */
async function lockImportSource(
  tx: Tx,
  claim: CanvasImportRequestRow,
  additionalInstallations: readonly SlackCanvasInstallationAuthority[] = [],
): Promise<void> {
  const source = claim.sourceAuthority;
  if (
    !source ||
    source.userId !== claim.requestedByUserId ||
    source.externalUserId !== claim.requesterExternalUserId ||
    source.channel.taskId !== claim.hostTaskId ||
    source.installation.accountId !== claim.accountId ||
    source.installation.projectId !== claim.projectId ||
    source.installation.accountIntegrationId !== claim.accountIntegrationId ||
    source.installation.projectIntegrationId !== claim.projectIntegrationId ||
    source.installation.externalWorkspaceId !== claim.externalWorkspaceId ||
    source.channel.coordinates.channel !== claim.channelId ||
    source.channel.coordinates.installationId !== claim.accountIntegrationId ||
    (source.channel.kind !== "dm" &&
      (source.channel.coordinates.thread_ts ?? claim.messageTs) !== claim.threadTs)
  )
    throw new SlackCanvasAuthorityError();
  await lockRoutingAuthorityFences(
    tx,
    slackCanvasSourceAuthorityFences(source, additionalInstallations),
  );
  await lockNormalWorkProjects(tx, [
    claim.projectId,
    ...additionalInstallations.map((installation) => installation.projectId),
  ]);
  const [host] = await tx
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, claim.hostTaskId), eq(tasks.projectId, claim.projectId)))
    .for(TASK_ROW_LOCK);
  if (!host) throw new SlackCanvasAuthorityError();
  await recheckSlackCanvasSourceAuthority(tx, source);
}

/** The existing import request owns each files/download/sections attempt, not a synthetic receipt. */
async function importProviderAttempt(
  db: AppDb,
  claim: CanvasImportRequestRow,
): Promise<SlackAttemptOptions> {
  const prepare = async (tx: Tx) => {
    await lockCanvasTaskInTransaction(tx, claim.hostTaskId);
    await lockAccountNotDeleting(tx, claim.accountId);
    await lockImportSource(tx, claim);
  };
  const lease = await db.transaction(async (tx) => {
    await prepare(tx);
    return beginProviderDispatchLease(
      tx,
      { kind: "canvas_import", id: claim.id, leaseToken: claim.leaseToken ?? "" },
      SLACK_PROVIDER_CALL_MAX_MS,
    );
  });
  const signal = await providerDispatchSignal(db, lease);
  return {
    signal,
    async dispatch<T>(send: () => Promise<T>): Promise<T> {
      const started: { response?: Promise<T> } = {};
      await db.transaction(async (tx) => {
        await prepare(tx);
        await assertProviderDispatchLease(tx, lease, {
          accountId: claim.accountId,
          projectId: claim.projectId,
        });
        signal.throwIfAborted();
        started.response = send();
        started.response.catch(() => undefined);
      });
      if (!started.response) throw new CanvasLeaseLostError();
      return started.response;
    },
  };
}

async function failWithNotice(
  db: AppDb,
  claim: CanvasImportRequestRow,
  _context: SlackBindingContext,
  reason: FailureReason,
  code: string = reason,
  suppressBlocked = false,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await lockCanvasTaskInTransaction(tx, claim.hostTaskId);
      await lockAccountNotDeleting(tx, claim.accountId);
      await lockImportSource(tx, claim);
      const blocked = await settle(
        tx,
        claim,
        { state: "failed", failureCode: code },
        suppressBlocked,
      );
      if (!blocked) await enqueueCanvasImportNotice(tx, { request: claim, reason });
    });
  } catch (error) {
    if (!(error instanceof SlackCanvasAuthorityError)) throw error;
    await failQuietly(db, claim, "source_authority_changed");
  }
}

/** Back off, or fail with a notice once the attempt budget is spent. */
async function retryLater(
  db: AppDb,
  claim: CanvasImportRequestRow,
  context: SlackBindingContext | null,
  code: string,
): Promise<void> {
  const attempts = claim.attempts + 1;
  if (attempts >= MAX_CANVAS_IMPORT_ATTEMPTS) {
    if (context) await failWithNotice(db, claim, context, "unreadable", code, true);
    else await failQuietly(db, claim, code);
    return;
  }
  const seconds = Math.min(BACKOFF_BASE_SECONDS * 2 ** claim.attempts, BACKOFF_MAX_SECONDS);
  await db.transaction((tx) =>
    settle(
      tx,
      claim,
      {
        attempts,
        failureCode: code,
        nextAttemptAt: sql`date_trunc('milliseconds', now()) + make_interval(secs => ${seconds})`,
      },
      true,
    ),
  );
}

function isTransientSlackCode(code: string): boolean {
  return TRANSIENT_SLACK_CODES.has(code) || /^http_(?:5\d\d|429)$/.test(code);
}

/**
 * Retry a transient Slack failure, fail a definitive one. A null `context`
 * means the Canvas team is unproven, so every failure stays quiet.
 */
async function settleSlackFailure(
  db: AppDb,
  claim: CanvasImportRequestRow,
  context: SlackBindingContext | null,
  error: Error | null,
): Promise<void> {
  if (error instanceof SlackExternalAdmissionSuperseded) {
    await db.transaction((tx) =>
      settle(tx, claim, { nextAttemptAt: sql`CURRENT_TIMESTAMP + interval '1 second'` }),
    );
    return;
  }

  if (
    (error && classifyExternalFailure(error).disposition === "access") ||
    error?.name === "ExternalCauseBlockedError"
  ) {
    await failQuietly(db, claim, "external_cause_blocked");
    return;
  }
  if (error instanceof SlackApiError && isTransientSlackCode(error.code)) {
    await retryLater(db, claim, context, error.code);
    return;
  }
  if (!context) {
    await failQuietly(db, claim, TEAM_UNPROVEN_CODE);
    return;
  }
  const code = error instanceof SlackApiError ? error.code : "invalid_canvas";
  await failWithNotice(db, claim, context, "unreadable", code);
}

interface CanvasBindingHit {
  entityId: string;
  accountIntegrationId: string | null;
  projectIntegrationId: string | null;
  lifecycleRevision: number;
  projectBindingRevision: number;
  documentBindingRevision: number;
  bindingId: string;
  documentId: string;
  documentProjectId: string;
  documentTaskId: string | null;
}

/** The non-terminal binding backing this Canvas in the provider scope, unlocked. */
async function findCanvasBinding(
  db: DbWriter,
  providerScopeId: string,
  canvasId: string,
): Promise<CanvasBindingHit | null> {
  const [hit] = await db
    .select({
      entityId: integrationEntities.id,
      accountIntegrationId: documentBindings.accountIntegrationId,
      projectIntegrationId: documentBindings.projectIntegrationId,
      lifecycleRevision: documentBindings.lifecycleRevision,
      projectBindingRevision: documentBindings.projectBindingRevision,
      documentBindingRevision: documentBindings.documentBindingRevision,
      bindingId: documentBindings.id,
      documentId: documents.id,
      documentProjectId: documents.projectId,
      documentTaskId: documents.taskId,
    })
    .from(integrationEntities)
    .innerJoin(documentBindings, eq(documentBindings.integrationEntityId, integrationEntities.id))
    .innerJoin(documents, eq(documents.id, documentBindings.documentId))
    .where(
      and(
        eq(integrationEntities.providerScopeId, providerScopeId),
        eq(integrationEntities.entityKind, "document"),
        eq(integrationEntities.externalId, canvasId),
        isNotNull(documentBindings.documentId),
        inArray(documentBindings.state, ["provisioning", "live"]),
      ),
    )
    .orderBy(asc(documentBindings.createdAt), asc(documentBindings.id))
    .limit(1);
  return hit ?? null;
}

async function attachExistingDocument(
  db: AppDb,
  claim: CanvasImportRequestRow,
  context: SlackBindingContext,
  hit: CanvasBindingHit,
): Promise<void> {
  const boundContext = hit.projectIntegrationId
    ? await loadSlackBindingContext(db, {
        bindingId: hit.projectIntegrationId,
        projectId: hit.documentProjectId,
      })
    : null;
  if (
    !boundContext ||
    boundContext.integration.id !== claim.accountIntegrationId ||
    boundContext.integration.externalWorkspaceId !== claim.externalWorkspaceId ||
    boundContext.integration.lifecycleRevision !== hit.lifecycleRevision ||
    boundContext.binding.bindingRevision !== hit.projectBindingRevision
  ) {
    await failQuietly(db, claim, "binding_unavailable");
    return;
  }
  const additionalInstallation: SlackCanvasInstallationAuthority = {
    accountId: boundContext.integration.accountId,
    projectId: hit.documentProjectId,
    accountIntegrationId: boundContext.integration.id,
    projectIntegrationId: boundContext.binding.id,
    externalWorkspaceId: claim.externalWorkspaceId,
    lifecycleRevision: boundContext.integration.lifecycleRevision,
    accessRevision: boundContext.integration.accessRevision,
    bindingRevision: boundContext.binding.bindingRevision,
  };
  const emitted = new EmittedSystemInputs();
  const notices: DocumentAttachmentNoticeTrigger[] = [];
  try {
    await db.transaction(async (tx) => {
      await lockCanvasTasksInTransaction(tx, [
        claim.hostTaskId,
        ...(hit.documentTaskId === null ? [] : [hit.documentTaskId]),
      ]);
      await lockAccountNotDeleting(tx, claim.accountId);
      await lockImportSource(tx, claim, [additionalInstallation]);
      const [entity] = await tx
        .select({ id: integrationEntities.id })
        .from(integrationEntities)
        .where(
          and(
            eq(integrationEntities.id, hit.entityId),
            eq(integrationEntities.providerScopeId, providerScopeIdentity(context.integration).id),
            eq(integrationEntities.externalId, claim.canvasId),
            eq(integrationEntities.availability, "available"),
          ),
        )
        .for("update");
      if (!entity) throw new CanvasBoundElsewhere();
      const [binding] = await tx
        .select({ id: documentBindings.id })
        .from(documentBindings)
        .where(
          and(
            eq(documentBindings.id, hit.bindingId),
            eq(documentBindings.integrationEntityId, hit.entityId),
            eq(documentBindings.documentId, hit.documentId),
            eq(documentBindings.accountIntegrationId, boundContext.integration.id),
            eq(documentBindings.projectIntegrationId, boundContext.binding.id),
            eq(documentBindings.documentBindingRevision, hit.documentBindingRevision),
            eq(documentBindings.lifecycleRevision, hit.lifecycleRevision),
            eq(documentBindings.projectBindingRevision, hit.projectBindingRevision),
            inArray(documentBindings.state, ["provisioning", "live"]),
          ),
        )
        .for("update");
      if (!binding) throw new CanvasBoundElsewhere();
      const [document] = await tx
        .select({ taskId: documents.taskId, state: documents.state })
        .from(documents)
        .where(
          and(eq(documents.id, hit.documentId), eq(documents.projectId, hit.documentProjectId)),
        )
        .for("update");
      if (document?.state !== "live" || document.taskId !== hit.documentTaskId)
        throw new CanvasBoundElsewhere();
      if (hit.documentTaskId !== claim.hostTaskId) {
        const granted = await grantDocumentAttachmentAsHumanInTransaction(
          tx,
          { userId: claim.requestedByUserId, projectId: hit.documentProjectId },
          {
            taskId: claim.hostTaskId,
            documentId: hit.documentId,
            role: "reference",
            agentAccess: "edit",
          },
        );
        if (granted.notice !== null) notices.push(granted.notice);
        await requestCanvasSync(tx, [
          {
            projectId: hit.documentProjectId,
            documentId: hit.documentId,
            hostTaskId: claim.hostTaskId,
            reason: "mention",
            access: false,
          },
        ]);
        await reserveDocumentAttachmentNoticesInTransaction(tx, notices, emitted);
      }
      await settle(tx, claim, {
        state: "done",
        outcome: "attached",
        failureCode: null,
        documentId: hit.documentId,
        bindingId: hit.bindingId,
      });
    });
  } catch (error) {
    if (error instanceof McpToolError) {
      await failWithNotice(db, claim, context, "not_attachable");
      return;
    }
    throw error;
  }
  await emitted.publish(db);
  await dispatchDocumentAttachmentNotices(db, notices);
}

interface PgErrorWithConstraint extends Error {
  code: string;
  constraint?: string;
}

function hasPgCode(error: Error): error is PgErrorWithConstraint {
  return "code" in error && typeof (error as PgErrorWithConstraint).code === "string";
}

/** Drizzle puts the underlying pg DatabaseError on `Error.cause`. */
function isBindingUniqueViolation(error: Error): boolean {
  let current: Error | undefined = error;
  for (let depth = 0; depth < 8 && current !== undefined; depth += 1) {
    if (hasPgCode(current)) {
      return (
        current.code === "23505" &&
        (current.constraint === "document_bindings_live_entity_uidx" ||
          current.constraint === "integration_entities_scope_key_uidx")
      );
    }
    current = current.cause instanceof Error ? current.cause : undefined;
  }
  return false;
}

type ImportOutcome = "settled" | "bound_elsewhere";

async function importCanvas(
  db: AppDb,
  claim: CanvasImportRequestRow,
  context: SlackBindingContext,
  providerScopeId: string,
  read: {
    parsed: ReturnType<typeof parseCanvasObservationResult>;
    providerActorExternalId: Awaited<
      ReturnType<typeof readSlackCanvasWithClient>
    >["providerActorExternalId"];
  },
): Promise<ImportOutcome> {
  const { parsed } = read;
  const created: { documentId?: string } = {};
  try {
    const outcome = await db.transaction(async (tx): Promise<ImportOutcome> => {
      await lockCanvasTaskInTransaction(tx, claim.hostTaskId);
      await lockAccountNotDeleting(tx, claim.accountId);
      await lockImportSource(tx, claim);
      // The source prefix holds these exact installation/binding revisions through commit.
      const locked = { ...context, actorUserId: claim.requestedByUserId };
      const entity = await upsertProviderEntity(tx, locked, {
        entityKind: "document",
        externalId: claim.canvasId,
        cachedDisplayName: parsed.title,
      });
      if (await findCanvasBinding(tx, providerScopeId, claim.canvasId)) {
        throw new CanvasBoundElsewhere();
      }
      const document = await createImportedProviderDocumentInTransaction(tx, {
        projectId: claim.projectId,
        hostTaskId: claim.hostTaskId,
        userId: claim.requestedByUserId,
        title: parsed.title,
        markdown: parsed.markdown,
        kind: CANVAS_DOCUMENT_KIND_NAME,
        rationale: IMPORT_RATIONALE,
      });
      const binding = await bindProviderDocument(tx, locked, {
        bindingId: `binding_imported_${ulid().toLowerCase()}`,
        documentId: document.id,
        entityId: entity.id,
        creationProvenance: "slack_canvas_link",
        createdByUserId: claim.requestedByUserId,
      });
      await recordImportedProviderObservationInTransaction(tx, {
        projectId: claim.projectId,
        bindingId: binding.id,
        documentId: document.id,
        documentRevisionId: document.currentRevisionId,
        providerRevisionToken: parsed.metadata.exactFingerprint,
        providerContentHash: parsed.metadata.semanticFingerprint,
        providerMetadata: parsed.metadata,
        cause: "canvas_import",
        providerActorExternalId: read.providerActorExternalId,
        observedAt: new Date(),
      });
      await settle(tx, claim, {
        state: "done",
        outcome: "imported",
        failureCode: null,
        documentId: document.id,
        bindingId: binding.id,
      });
      created.documentId = document.id;
      return "settled";
    });
    if (created.documentId !== undefined) {
      await publishCommittedDocumentChanges(db, {
        projectId: claim.projectId,
        documentIds: [created.documentId],
      });
    }
    return outcome;
  } catch (error) {
    if (
      error instanceof CanvasBoundElsewhere ||
      (error instanceof Error && isBindingUniqueViolation(error))
    ) {
      return "bound_elsewhere";
    }
    throw error;
  }
}

async function processClaim(
  db: AppDb,
  deps: CanvasImportDeps,
  claim: CanvasImportRequestRow,
): Promise<void> {
  if (!claim.sourceAuthority) {
    await failQuietly(db, claim, "source_authority_missing");
    return;
  }
  const context = await loadSlackBindingContext(db, {
    bindingId: claim.projectIntegrationId,
    projectId: claim.projectId,
  });
  if (
    !context ||
    context.integration.id !== claim.accountIntegrationId ||
    context.integration.externalWorkspaceId !== claim.externalWorkspaceId ||
    context.integration.lifecycleRevision !==
      claim.sourceAuthority.installation.lifecycleRevision ||
    context.integration.accessRevision !== claim.sourceAuthority.installation.accessRevision ||
    context.binding.bindingRevision !== claim.sourceAuthority.installation.bindingRevision
  ) {
    await failQuietly(db, claim, "binding_unavailable");
    return;
  }
  const [host] = await db
    .select({ id: tasks.id })
    .from(tasks)
    .where(and(eq(tasks.id, claim.hostTaskId), eq(tasks.projectId, claim.projectId)))
    .limit(1);
  if (!host) {
    await failQuietly(db, claim, "task_gone");
    return;
  }

  const integration = flattenSlackBindingContext(context);
  const client = withCanvasLeaseClient(
    withSlackExternalClient(
      db,
      context.integration,
      "slack_canvas_import",
      (deps.clientFactory ?? defaultSlackClientFactory)(integration),
      {
        workKind: "canvas_import_requests",
        workId: claim.id,
        projectId: claim.projectId,
        taskId: claim.hostTaskId,
        leaseToken: claim.leaseToken ?? "",
        firstFailedAt: claim.attempts > 0 ? claim.createdAt : null,
      },
    ),
    canvasLeaseAttempt(db, canvasImportLeaseColumns, claim.id, claim.leaseToken ?? ""),
    () => importProviderAttempt(db, claim),
  );
  const botUserId = context.integration.botUserId;
  let info: SlackCanvasFileInfo;
  try {
    info = await client.filesInfoCanvas({ file: claim.canvasId });
  } catch (error) {
    // Until the permalink proves the team, a link from another workspace
    // must not get a notice.
    const noticeContext = claim.teamProven ? context : null;
    await settleSlackFailure(db, claim, noticeContext, error instanceof Error ? error : null);
    return;
  }
  const permalinkCanvas =
    info.permalink === null
      ? null
      : slackCanvasIdFromUrl(info.permalink, claim.externalWorkspaceId);
  if (!claim.teamProven && permalinkCanvas !== claim.canvasId) {
    await failQuietly(db, claim, TEAM_UNPROVEN_CODE);
    return;
  }
  if (info.id !== claim.canvasId || !isSlackCanvas(info) || permalinkCanvas !== claim.canvasId) {
    await failWithNotice(db, claim, context, "unreadable", "not_a_canvas");
    return;
  }

  const providerScopeId = providerScopeIdentity(context.integration).id;
  // A bot-created Canvas is unc's own mirror. It is never imported: attach once
  // its binding is visible, and wait through the create-to-attach window.
  const botCreated =
    botUserId.length > 0 && (info.user === botUserId || info.canvasCreatorId === botUserId);
  if (botCreated && !(await findCanvasBinding(db, providerScopeId, claim.canvasId))) {
    await retryLater(db, claim, context, "bot_canvas_unbound");
    return;
  }
  if (!canvasBotCanWrite(info)) {
    await failWithNotice(db, claim, context, "read_only");
    return;
  }
  if (!requesterCanAccess(info, claim)) {
    await failWithNotice(db, claim, context, "no_access");
    return;
  }

  const hit = await findCanvasBinding(db, providerScopeId, claim.canvasId);
  if (hit) {
    await attachExistingDocument(db, claim, context, hit);
    return;
  }
  if (botCreated) {
    await retryLater(db, claim, context, "bot_canvas_unbound");
    return;
  }

  const scope: ProviderBindingIdentity = {
    provider: "slack",
    accountId: context.integration.accountId,
    accountIntegrationId: context.integration.id,
    projectId: claim.projectId,
    projectIntegrationId: context.binding.id,
    lifecycleRevision: context.integration.lifecycleRevision,
    accessRevision: context.integration.accessRevision,
    bindingRevision: context.binding.bindingRevision,
  };
  let read: Parameters<typeof importCanvas>[4];
  try {
    const raw = await readSlackCanvasWithClient(client, botUserId, scope, {
      integrationEntityId: "",
      documentBindingId: "",
      documentBindingRevision: 0,
      externalId: claim.canvasId,
    });
    read = {
      parsed: parseCanvasObservationResult(raw),
      providerActorExternalId: raw.providerActorExternalId,
    };
  } catch (error) {
    await settleSlackFailure(db, claim, context, error instanceof Error ? error : null);
    return;
  }

  let outcome: ImportOutcome;
  try {
    outcome = await importCanvas(db, claim, context, providerScopeId, read);
  } catch (error) {
    if (error instanceof McpToolError) {
      await failWithNotice(db, claim, context, "unreadable", "document_rejected");
      return;
    }
    throw error;
  }
  if (outcome === "bound_elsewhere") {
    const raced = await findCanvasBinding(db, providerScopeId, claim.canvasId);
    if (raced) await attachExistingDocument(db, claim, context, raced);
    else await retryLater(db, claim, context, "binding_race");
  }
}

export function canvasImportCandidatesSql(options: { limit: number; now?: Date }, lock: boolean) {
  const clock = options.now ? sql`${options.now}::timestamptz` : sql`now()`;
  return sql`
      SELECT ${canvasImportRequests}.ctid AS row_ctid FROM ${canvasImportRequests}
        WHERE ${canvasImportRequests.state} = 'pending'
          AND (SELECT ${externalBlockedWorkSql("canvas_import_requests", sql`${canvasImportRequests.id}`)}) IS FALSE
          AND ${canvasImportRequests.nextAttemptAt} <= ${clock}
          AND (${canvasImportRequests.leaseExpiresAt} IS NULL OR ${canvasImportRequests.leaseExpiresAt} <= ${clock})
        ORDER BY ${canvasImportRequests.nextAttemptAt}, ${canvasImportRequests.id}
        LIMIT ${options.limit} ${lock ? sql`FOR UPDATE SKIP LOCKED` : sql``}`;
}

export function claimCanvasImportRequestsSql(options: { limit: number; now?: Date }) {
  return sql`WITH candidates AS MATERIALIZED (${canvasImportCandidatesSql(options, true)})
      UPDATE ${canvasImportRequests}
      SET lease_token = ${ulid()},
          lease_expires_at = date_trunc('milliseconds', now()) + make_interval(secs => ${CANVAS_JOB_LEASE_MS / 1000}),
          updated_at = date_trunc('milliseconds', now())
      WHERE ${canvasImportRequests}.ctid = ANY(ARRAY(SELECT row_ctid FROM candidates))
      RETURNING ${canvasImportRequests.id} AS id
    `;
}

export async function claimCanvasImportRequests(
  db: AppDb,
  options: { limit: number; now?: Date },
): Promise<CanvasImportRequestRow[]> {
  if (
    idleClaimProbe(db) &&
    !(await db.execute(canvasImportCandidatesSql({ ...options, limit: 1 }, false))).rows.length
  )
    return [];
  return db.transaction(async (tx) => {
    const result = await tx.execute<{ id: string }>(claimCanvasImportRequestsSql(options));
    const ids = result.rows.map((row) => row.id);
    if (ids.length === 0) return [];
    return tx.select().from(canvasImportRequests).where(inArray(canvasImportRequests.id, ids));
  });
}

export async function releaseUnstartedCanvasImport(
  tx: Tx,
  claim: CanvasImportRequestRow,
): Promise<void> {
  if (!claim.leaseToken) return;
  await tx
    .update(canvasImportRequests)
    .set({ leaseToken: null, leaseExpiresAt: null })
    .where(
      and(
        eq(canvasImportRequests.id, claim.id),
        eq(canvasImportRequests.leaseToken, claim.leaseToken),
        eq(canvasImportRequests.state, "pending"),
      ),
    );
  wakeDueWorkJobs(["slack-canvas-import"]);
}

export interface CanvasImportDeps {
  /** Builds the bound installation's client; the account default when absent. */
  clientFactory?: SlackClientFactory;
}

/** Run one claimed import; settlement retains the import retry and authority protocol. */
export async function runClaimedCanvasImport(
  db: AppDb,
  claim: CanvasImportRequestRow,
  deps: CanvasImportDeps = {},
): Promise<void> {
  try {
    await processClaim(db, deps, claim);
  } catch (error) {
    if (error instanceof StaleCanvasImportClaim || error instanceof CanvasLeaseLostError) return;
    if (error instanceof SlackCanvasAuthorityError) {
      try {
        await failQuietly(db, claim, "source_authority_changed");
      } catch (settleError) {
        if (!(settleError instanceof StaleCanvasImportClaim)) throw settleError;
      }
      return;
    }
    console.error("[canvas-import] request failed", {
      requestId: claim.id,
      error: error instanceof Error ? error.message : String(error),
    });
    try {
      await retryLater(db, claim, null, "internal_error");
    } catch (settleError) {
      if (!(settleError instanceof StaleCanvasImportClaim)) throw settleError;
    }
  }
}
