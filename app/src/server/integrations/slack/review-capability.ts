import { isResultProjectionDisclosureLive } from "./result-card-disclosure";
import { withProjectForUser } from "@/server/trpc/access";
import {
  prepareResultDocumentPublicationChoices,
  readResultDocumentPublicationControls,
  getResultDocumentPublicationProvider,
  type ResultDocumentPublicationChoice,
} from "@/server/engine/results/document-publication";
import { resultDocumentPublicationRefSchema } from "@/server/engine/results/document-publication-schema";
import { prevalidateCapabilityPress } from "../routing/capability-prevalidation";
import type { NormalizedOccurrence } from "../routing/registry";
import { isJsonObject } from "@/lib/json-value";
import { admitAndProcessNow } from "../routing/admission";
import { RoutingRetry } from "../routing/settlement-errors";
import {
  parseResultAcceptanceRefusalReason,
  resultAcceptanceRefusalWarning,
} from "@/lib/result-acceptance-refusal";
import { signCapabilityTarget } from "../routing/capabilities";
import { slackCoordinatesSchema } from "./routing-types";
import { readSlackRoutingBinding } from "./routing-authority";
import { loadSlackAccountIntegration } from "./provider-storage";
import { dueWorkTime } from "@/server/scheduler/due-work-time";
import type { ResultEmbedDecision } from "./result-card-capabilities";
/**
 * Slack Result review capability: an opaque, short-lived handle that lets one
 * linked Slack user read and decide one exact Result attempt from a Work Object
 * details panel, without a unc session.
 *
 * - Mint: one row per `entity_details_requested` press by a Slack user linked
 *   through `external_identities` who is a member of the card's account.
 * - The raw token exists only in the embed URL and the API `Authorization`
 *   header. The table holds its SHA-256.
 * - `verifySlackReviewCapability` is the one check. GET and POST call it first.
 *   It rechecks expiry, the card's Slack binding and project grant, the
 *   identity mapping and account membership on every use.
 * - Decisions run the shared member decision policy with the token's user as
 *   actor, so acceptance, Library move and publish intent are the web's code.
 *
 * Nothing here logs the token. Only mint returns it, inside the embed URL.
 */
import { createHash, randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { z } from "zod";
import { commandIdSchema } from "@/lib/task-state/commands";
import type { AppDb } from "@/server/db/client";
import {
  resultAttempts,
  slackResultCardProjections,
  taskChannels,
  slackReviewCapabilities,
  tasks,
  integrationDisclosureGrants,
  type ResultAttemptState,
} from "@/server/db/schema";
import { dbNow, dbNowPlus } from "@/server/db/sql-clock";
import type { DocumentDiffCommentsTarget } from "@/server/engine/document-diff-comments";
import {
  DocumentDiffReadUnavailableError,
  readBrowserDocumentDiff,
  type BrowserDocumentDiffRead,
} from "@/server/engine/document-diff-reads";
import { formatResultChangesRequestedMessage } from "@/server/engine/messages/delivery";
import {
  loadMemberResultDecisionActions,
  type MemberResultDecision,
} from "@/server/engine/results/member-decision";
import {
  loadResultTaskViewById,
  type ResultTaskAttemptView,
  type ResultTaskItemView,
} from "@/server/engine/results/task-view";
import { buildTaskTarget, withOrigin } from "@/server/routing/task-url";
import { getUrlPolicy } from "@/server/routing/url-policy";
import { externalUrlFor } from "@/lib/tenant-host";
import {
  isDeliverableResultItem,
  itemTypeLabel,
  resultItemOpenTarget,
  resultItemPullRequest,
} from "@/lib/result-item-presentation";
import type { ResultItemLineCode } from "@/components/result-item-line-body";
import type { ResultPublishStatus } from "@/server/engine/results/publish-status";
import { loadSlackBindingContext } from "./access";
import type { AccountIntegrationRow } from "./client";
import { isAccountMember, lookupIdentity } from "./identity";
import { resultPublicOrigin } from "./result-destinations";
import type { SlackReviewStatus } from "@/lib/result-card-labels";
import { loadResultCardStatus } from "./result-card-view";

export const SLACK_REVIEW_CAPABILITY_TTL_MINUTES = 10;
export const SLACK_REVIEW_EMBED_PATH = "/embed/slack/result/";

/**
 * How long a decision waits for a routing worker that leased its delivery
 * before the inline caller could process it.
 */
export const SLACK_REVIEW_DECISION_WAIT_MS = 10_000;

/** 32 random bytes in base64url. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type SlackReviewCapabilityErrorCode =
  | "capability_invalid"
  | "invalid_request"
  | "conflict"
  /** A refused member acceptance; the message is the user-facing warning. */
  | "acceptance_refused"
  /** A routing worker still owns the decision; a retry with the same command replays it. */
  | "processing";

export class SlackReviewCapabilityError extends Error {
  constructor(
    readonly code: SlackReviewCapabilityErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "SlackReviewCapabilityError";
  }
}

function invalidCapability(): never {
  throw new SlackReviewCapabilityError("capability_invalid", "Review link is invalid or expired");
}

function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export type MintSlackReviewCapabilityResult =
  | { kind: "minted"; url: string; expiresAt: Date }
  | { kind: "unlinked" }
  | { kind: "unavailable" };

/**
 * Mint a review handle for the Slack user who opened a Result card's details
 * panel. `unlinked` tells the caller to show the identity link prompt.
 */
export async function mintSlackReviewCapability(
  db: AppDb,
  input: { integration: AccountIntegrationRow; slackUserId: string; cardId: string },
): Promise<MintSlackReviewCapabilityResult> {
  if (input.integration.disabledAt !== null) return { kind: "unavailable" };
  const [card] = await db
    .select({
      projection: slackResultCardProjections,
      channel: taskChannels,
      attempt: resultAttempts,
    })
    .from(slackResultCardProjections)
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .innerJoin(resultAttempts, eq(resultAttempts.id, slackResultCardProjections.attemptId))
    .where(eq(slackResultCardProjections.id, input.cardId));
  if (
    !card ||
    card.projection.desiredDeleted ||
    card.attempt.state === "invalidated" ||
    card.channel.status === "closed" ||
    card.channel.coordinates.installationId !== input.integration.id
  )
    return { kind: "unavailable" };
  if (!(await isResultProjectionDisclosureLive(db, card.projection)))
    return { kind: "unavailable" };
  const context = await readSlackRoutingBinding(
    db,
    input.integration.accountId,
    input.integration.id,
    card.attempt.projectId,
  );
  const workspaceId = context?.integration.externalWorkspaceId;
  if (
    !context ||
    !workspaceId ||
    context.integration.accessRevision !== card.channel.accessRevision ||
    context.binding.bindingRevision !== card.channel.bindingRevision
  )
    return { kind: "unavailable" };
  const identity = await lookupIdentity(db, {
    accountId: context.integration.accountId,
    provider: "slack",
    externalWorkspaceId: workspaceId,
    externalUserId: input.slackUserId,
  });
  if (!identity || !(await isAccountMember(db, identity.userId, context.integration.accountId))) {
    return { kind: "unlinked" };
  }
  if (card.channel.privacy === "private" && card.channel.ownerUserId !== identity.userId)
    return { kind: "unavailable" };
  const origin = resultPublicOrigin();
  if (!origin) return { kind: "unavailable" };

  const token = randomBytes(32).toString("base64url");
  const [row] = await db
    .insert(slackReviewCapabilities)
    .values({
      id: ulid(),
      tokenHash: hashToken(token),
      projectionId: card.projection.id,
      accountId: context.integration.accountId,
      accountIntegrationId: context.integration.id,
      projectIntegrationId: context.binding.id,
      externalWorkspaceId: workspaceId,
      externalUserId: input.slackUserId,
      userId: identity.userId,
      projectId: card.attempt.projectId,
      taskId: card.attempt.taskId,
      resultId: card.attempt.resultId,
      attemptId: card.attempt.id,
      createdAt: dbNow(),
      expiresAt: dbNowPlus(
        sql.raw(`interval '${String(SLACK_REVIEW_CAPABILITY_TTL_MINUTES)} minutes'`),
      ),
    })
    .returning();
  if (!row) return { kind: "unavailable" };
  return {
    kind: "minted",
    url: withOrigin(origin, `${SLACK_REVIEW_EMBED_PATH}${token}`),
    expiresAt: row.expiresAt,
  };
}

export interface SlackReviewCapabilityContext {
  capabilityId: string;
  projectionId: string;
  accountIntegrationId: string;
  externalUserId: string;
  userId: string;
  projectId: string;
  taskId: string;
  resultId: string;
  attemptId: string;
}

/**
 * The one capability check. Every miss (shape, unknown, expired, binding or
 * grant gone, identity remapped, membership ended, attempt moved) is the same
 * `capability_invalid`, so the answer does not say which one.
 */
export async function verifySlackReviewCapability(
  db: AppDb,
  token: string,
): Promise<SlackReviewCapabilityContext> {
  return db.transaction((tx) =>
    verifySlackReviewCapabilityInTransaction(tx as AppDb & typeof tx, token),
  );
}

async function verifySlackReviewCapabilityInTransaction(
  db: AppDb,
  token: string,
): Promise<SlackReviewCapabilityContext> {
  if (!TOKEN_PATTERN.test(token)) invalidCapability();
  const [row] = await db
    .select()
    .from(slackReviewCapabilities)
    .where(
      and(
        eq(slackReviewCapabilities.tokenHash, hashToken(token)),
        sql`${slackReviewCapabilities.expiresAt} > now()`,
      ),
    )
    .limit(1);
  if (!row?.projectionId) invalidCapability();
  try {
    await withProjectForUser(db, row.userId, row.projectId, () => Promise.resolve());
  } catch {
    invalidCapability();
  }
  const [projection] = await db
    .select({ projection: slackResultCardProjections, channel: taskChannels })
    .from(slackResultCardProjections)
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .where(eq(slackResultCardProjections.id, row.projectionId));
  if (
    !projection ||
    projection.projection.desiredDeleted ||
    projection.channel.status === "closed" ||
    projection.projection.attemptId !== row.attemptId ||
    projection.channel.coordinates.installationId !== row.accountIntegrationId ||
    (projection.channel.privacy === "private" && projection.channel.ownerUserId !== row.userId)
  )
    invalidCapability();
  if (!(await isResultProjectionDisclosureLive(db, projection.projection))) invalidCapability();
  const context = await loadSlackBindingContext(db, {
    bindingId: row.projectIntegrationId,
    projectId: row.projectId,
  });
  if (
    !context ||
    context.integration.id !== row.accountIntegrationId ||
    context.integration.externalWorkspaceId !== row.externalWorkspaceId ||
    context.integration.accountId !== row.accountId
  ) {
    invalidCapability();
  }
  const identity = await lookupIdentity(db, {
    accountId: row.accountId,
    provider: "slack",
    externalWorkspaceId: row.externalWorkspaceId,
    externalUserId: row.externalUserId,
  });
  if (identity?.userId !== row.userId || !(await isAccountMember(db, row.userId, row.accountId))) {
    invalidCapability();
  }
  const [attempt] = await db
    .select({ id: resultAttempts.id })
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.projectId, row.projectId),
        eq(resultAttempts.id, row.attemptId),
        eq(resultAttempts.taskId, row.taskId),
        eq(resultAttempts.resultId, row.resultId),
      ),
    )
    .limit(1);
  if (!attempt) invalidCapability();
  return {
    capabilityId: row.id,
    projectionId: row.projectionId,
    accountIntegrationId: row.accountIntegrationId,
    externalUserId: row.externalUserId,
    userId: row.userId,
    projectId: row.projectId,
    taskId: row.taskId,
    resultId: row.resultId,
    attemptId: row.attemptId,
  };
}

async function loadCapabilityAttempt(
  db: AppDb,
  capability: SlackReviewCapabilityContext,
): Promise<{ resultRef: string; currentAttemptId: string | null; attempt: ResultTaskAttemptView }> {
  const view = await loadResultTaskViewById(db, {
    projectId: capability.projectId,
    resultId: capability.resultId,
    viewerUserId: capability.userId,
  });
  const attempt = view?.attempts.find((candidate) => candidate.id === capability.attemptId);
  if (!view || !attempt) invalidCapability();
  return { resultRef: view.ref, currentAttemptId: view.currentAttemptId, attempt };
}

/**
 * Where an item's embed line leads, absolute because the embed is framed on
 * Slack. A provider or task link is the web row's own; an item the web opens
 * in a dialog or drawer leads to that exact Result item in unc, which the
 * session-authenticated task page resolves as one ref.
 */
function embedItemHref(
  item: ResultTaskItemView,
  pullRequest: ReturnType<typeof resultItemPullRequest>,
  urls: { origin: string | null; taskUrl: string | null },
): string | null {
  const opened = resultItemOpenTarget(item, pullRequest);
  if (opened.dialogArtifact || opened.commitArtifact)
    return urls.taskUrl ? `${urls.taskUrl}?ref=${encodeURIComponent(item.ref)}` : null;
  if (!opened.href) return null;
  if (!opened.href.startsWith("/")) return opened.href;
  return urls.origin ? withOrigin(urls.origin, opened.href) : null;
}

/** The diff target of a document item, from its frozen refs; null for any other item. */
function documentItemTarget(item: ResultTaskItemView): DocumentDiffCommentsTarget | null {
  if (item.type === "document_proposal" && item.documentProposalRef !== null) {
    return { kind: "proposal_diff", proposalRef: item.documentProposalRef };
  }
  if (
    item.type === "document_revision" &&
    item.documentRef !== null &&
    item.documentRevisionRef !== null
  ) {
    return {
      kind: "revision_diff",
      documentRef: item.documentRef,
      fromRef: item.baseDocumentRevisionRef,
      toRef: item.documentRevisionRef,
    };
  }
  return null;
}

export interface SlackReviewItemView {
  id: string;
  position: number;
  type: ResultTaskItemView["type"];
  role: ResultTaskItemView["role"];
  title: string;
  /** Exact frozen diff for a document item; null for other items or an unavailable source. */
  diff: BrowserDocumentDiffRead | null;
  /** Canvas publish status of a proposal document after an accept that asked to publish. */
  publishStatus: ResultPublishStatus | null;
  canvasUrl?: string | null;
  publishFailureReason: ResultTaskItemView["publishFailureReason"];
  publicationRetry: ResultTaskItemView["publicationRetry"];
  /** The web Result card's word for the item. */
  typeLabel: string;
  /** Branch, head and pull request of a code item; null for a disclosure card. */
  code: ResultItemLineCode | null;
  sourceUnavailable: boolean;
  /**
   * Absolute destination of the item's line: its provider or task link, or for
   * an item the web opens in a dialog or drawer, its exact Result item ref in
   * unc. Null for a disclosure card, a document, or an unavailable source.
   */
  href: string | null;
}

export interface SlackReviewView {
  /** `#N title`, the Result card's title. The page header shows it. */
  taskTitle: string;
  resultRef: string;
  attempt: {
    ref: string;
    number: number;
    state: ResultAttemptState;
    summary: string;
    submittedAt: Date;
  };
  /** The status the Slack card shows for this attempt, or `invalidated` once its frozen inputs changed. */
  status: SlackReviewStatus;
  items: SlackReviewItemView[];
  /** Who decided and how. The stored feedback carries refs and quotes, so the page gets none of it. */
  reviews: {
    decision: ResultTaskAttemptView["reviews"][number]["decision"];
    actor: string;
    documentPublication: ResultTaskAttemptView["reviews"][number]["documentPublication"];
    publicationControls: ResultTaskAttemptView["reviews"][number]["publicationControls"];
    createdAt: Date;
  }[];
  allowedActions: MemberResultDecision[];
}

/** `SlackReviewView` as JSON carries it: the GET body and the embed page's props. */
export type SlackReviewViewJson = Omit<SlackReviewView, "attempt" | "reviews"> & {
  attempt: Omit<SlackReviewView["attempt"], "submittedAt"> & { submittedAt: string };
  reviews: (Omit<SlackReviewView["reviews"][number], "createdAt"> & { createdAt: string })[];
};

export function slackReviewViewJson(view: SlackReviewView): SlackReviewViewJson {
  return {
    ...view,
    attempt: { ...view.attempt, submittedAt: view.attempt.submittedAt.toISOString() },
    reviews: view.reviews.map((review) => ({
      ...review,
      createdAt: review.createdAt.toISOString(),
    })),
  };
}

/** The card status of the capability's attempt; `invalidated` for an invalidated one. */
async function loadCapabilityAttemptStatus(
  db: AppDb,
  capability: SlackReviewCapabilityContext,
): Promise<SlackReviewStatus> {
  const [row] = await db
    .select({
      state: resultAttempts.state,
      validationStanding: resultAttempts.validationStanding,
      validationRequired: resultAttempts.validationRequired,
    })
    .from(resultAttempts)
    .where(
      and(
        eq(resultAttempts.projectId, capability.projectId),
        eq(resultAttempts.id, capability.attemptId),
      ),
    )
    .limit(1);
  if (!row) invalidCapability();
  const status = await loadResultCardStatus(db, {
    taskId: capability.taskId,
    attemptId: capability.attemptId,
    attemptState: row.state,
    validationStanding: row.validationStanding,
    validationRequired: row.validationRequired,
  });
  return status ?? "invalidated";
}

/** Review data for the embed: the capability's exact attempt only, as data. */
export async function readSlackReviewCapabilityView(
  db: AppDb,
  token: string,
): Promise<SlackReviewView> {
  return db.transaction((tx) =>
    readSlackReviewCapabilityViewInTransaction(tx as AppDb & typeof tx, token),
  );
}

async function readSlackReviewCapabilityViewInTransaction(
  db: AppDb,
  token: string,
): Promise<SlackReviewView> {
  const capability = await verifySlackReviewCapability(db, token);
  const { resultRef, currentAttemptId, attempt } = await loadCapabilityAttempt(db, capability);
  const [projection] = await db
    .select()
    .from(slackResultCardProjections)
    .where(eq(slackResultCardProjections.id, capability.projectionId));
  if (!projection) invalidCapability();
  const disclosed = projection.purpose === "disclosure";
  const [grant] =
    disclosed && projection.disclosureGrantId
      ? await db
          .select()
          .from(integrationDisclosureGrants)
          .where(
            and(
              eq(integrationDisclosureGrants.id, projection.disclosureGrantId),
              eq(integrationDisclosureGrants.taskId, capability.taskId),
            ),
          )
      : [];
  const snapshot = grant?.consentSnapshot;

  const origin = resultPublicOrigin();
  const taskTarget = !disclosed && origin ? await buildTaskTarget(db, capability.taskId) : null;
  const taskUrl = taskTarget && origin ? externalUrlFor(taskTarget, getUrlPolicy(), origin) : null;
  const items: SlackReviewItemView[] = [];
  for (const item of attempt.items.filter(isDeliverableResultItem)) {
    const frozenDocument = snapshot?.documents.find(
      (document) => document.documentId === item.documentId,
    );
    // The owner consented to the snapshot's documents only: a shared card
    // shows no other item, so no branch, commit or file title leaves with it.
    if (disclosed && !frozenDocument) continue;
    const target = documentItemTarget(item);
    let diff: BrowserDocumentDiffRead | null = null;
    if (target !== null) {
      try {
        diff = await readBrowserDocumentDiff(db, {
          projectId: capability.projectId,
          taskId: capability.taskId,
          userId: capability.userId,
          target,
          resultAttemptRef: attempt.ref,
        });
      } catch (error) {
        if (!(error instanceof DocumentDiffReadUnavailableError)) throw error;
      }
    }
    const sourceUnavailable = item.source === "source unavailable";
    const pullRequest = disclosed ? null : resultItemPullRequest(item, attempt.publication);
    items.push({
      id: item.id,
      position: item.position,
      type: item.type,
      role: item.role,
      title: frozenDocument?.title ?? item.title,
      diff,
      publishStatus: item.publishStatus,
      canvasUrl: item.canvasUrl ?? null,
      publishFailureReason: item.publishFailureReason,
      publicationRetry: item.publicationRetry,
      typeLabel: itemTypeLabel(item),
      code:
        disclosed || !item.snapshot
          ? null
          : {
              branch: item.snapshot.branch,
              headSha: item.snapshot.headSha,
              pullRequest: pullRequest
                ? { provider: pullRequest.provider, number: pullRequest.number }
                : null,
            },
      sourceUnavailable,
      href:
        disclosed || sourceUnavailable || target !== null
          ? null
          : embedItemHref(item, pullRequest, { origin, taskUrl }),
    });
  }
  const status = await loadCapabilityAttemptStatus(db, capability);
  const decidable = currentAttemptId === attempt.id && attempt.state === "submitted";
  const [task] = await db
    .select({ number: tasks.number })
    .from(tasks)
    .where(and(eq(tasks.projectId, capability.projectId), eq(tasks.id, capability.taskId)))
    .limit(1);
  if (!task) invalidCapability();
  const [currentTask] = !disclosed
    ? await db.select({ title: tasks.title }).from(tasks).where(eq(tasks.id, capability.taskId))
    : [];
  return {
    taskTitle: `#${String(task.number)} ${disclosed ? (snapshot?.taskTitle ?? "Shared Result") : (currentTask?.title ?? "Result")}`,
    resultRef,
    attempt: {
      ref: attempt.ref,
      number: attempt.number,
      state: attempt.state,
      summary: disclosed
        ? (snapshot?.resultSummary ?? "Result details unavailable.")
        : attempt.summary,
      submittedAt: attempt.submittedAt,
    },
    status,
    items,
    reviews: attempt.reviews.map((review) => ({
      decision: review.decision,
      actor: review.actor,
      documentPublication: review.documentPublication,
      publicationControls: review.publicationControls,
      createdAt: review.createdAt,
    })),
    allowedActions: decidable
      ? await loadMemberResultDecisionActions(db, {
          taskId: capability.taskId,
          attemptId: capability.attemptId,
          actorUserId: capability.userId,
          sourceChannelId: projection.channelId,
        })
      : [],
  };
}

const COMMENT_TEXT_MAX = 8192;

/** The POST body. Caps match document diff comment ingress. */
export const slackReviewDecisionRequestSchema = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("accept"), commandId: commandIdSchema }).strict(),
  z.object({ decision: z.literal("approve"), commandId: commandIdSchema }).strict(),
  z
    .object({
      decision: z.literal("accept_and_publish"),
      commandId: commandIdSchema,
      documentPublication: resultDocumentPublicationRefSchema,
    })
    .strict(),
  z
    .object({
      decision: z.literal("request_changes"),
      commandId: commandIdSchema,
      feedback: z.string().trim().min(1).max(COMMENT_TEXT_MAX),
    })
    .strict(),
]);

export type SlackReviewDecisionRequest = z.infer<typeof slackReviewDecisionRequestSchema>;

export interface SlackReviewDecisionResult {
  outcome: "approved" | "accepted" | "changes_requested" | "document_application_pending";
  replayed: boolean;
}

/** Text the person wrote themselves: the note. */
export function slackReviewAuthorControlledFeedback(
  request: Extract<SlackReviewDecisionRequest, { decision: "request_changes" }>,
): string {
  return request.feedback;
}

async function prepareChangesWithCapability(
  db: AppDb,
  capability: SlackReviewCapabilityContext,
  request: Extract<SlackReviewDecisionRequest, { decision: "request_changes" }>,
): Promise<{ feedback: string; authorControlledFeedback: string }> {
  const { attempt } = await loadCapabilityAttempt(db, capability);
  return {
    feedback: formatResultChangesRequestedMessage({
      resultAttemptRef: attempt.ref,
      feedback: request.feedback,
    }),
    authorControlledFeedback: slackReviewAuthorControlledFeedback(request),
  };
}

/** Run one decision on the capability's attempt as the capability's user. */
export async function decideWithSlackReviewCapability(
  db: AppDb,
  token: string,
  request: SlackReviewDecisionRequest,
  options: { decisionWaitMs?: number } = {},
): Promise<SlackReviewDecisionResult> {
  const parsed = slackReviewDecisionRequestSchema.safeParse(request);
  if (!parsed.success)
    throw new SlackReviewCapabilityError("invalid_request", "Invalid Result review decision");
  request = parsed.data;
  const capability = await verifySlackReviewCapability(db, token);
  const installation = await loadSlackAccountIntegration(db, capability.accountIntegrationId);
  const [projection] = await db
    .select({ channel: taskChannels })
    .from(slackResultCardProjections)
    .innerJoin(taskChannels, eq(taskChannels.id, slackResultCardProjections.channelId))
    .where(eq(slackResultCardProjections.id, capability.projectionId));
  if (!installation || !projection) invalidCapability();
  const coordinates = slackCoordinatesSchema.parse(projection.channel.coordinates);
  const decision: ResultEmbedDecision = {
    capabilityId: capability.capabilityId,
    commandId: request.commandId,
    ...(request.decision === "request_changes"
      ? await prepareChangesWithCapability(db, capability, request)
      : {}),
    ...(request.decision === "accept_and_publish"
      ? { documentPublication: request.documentPublication }
      : {}),
  };
  const now = await dueWorkTime(db);
  const identity = createHash("sha256")
    .update(JSON.stringify([capability.capabilityId, request]))
    .digest("hex");
  const payload = {
    channelId: coordinates.channel,
    ...(coordinates.thread_ts ? { threadTs: coordinates.thread_ts } : {}),
    channelType: projection.channel.kind === "dm" ? "im" : "channel",
    authenticatedActorProviderUserId: capability.externalUserId,
    reviewDecision: { ...decision },
  };
  const occurrence: NormalizedOccurrence = {
    accountId: installation.accountId,
    provider: "slack",
    connectionKey: installation.id,
    occurrenceId: `result-embed:${identity}`,
    payloadHash: createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
    eventClass: "capability_press",
    receivedAt: now,
    routingKeys: [],
    payload,
    capabilityTarget: signCapabilityTarget({
      kind:
        request.decision === "request_changes"
          ? "result.request_changes"
          : request.decision === "accept_and_publish"
            ? "result.publish_confirm"
            : request.decision === "approve"
              ? "result.approve"
              : "result.accept",
      targetId: `${capability.projectionId}:${identity}`,
      taskId: capability.taskId,
      generation: 0,
      exp: Math.floor(now.getTime() / 1000) + 600,
    }),
    authorityEvidence: {
      lifecycleRevision: installation.lifecycleRevision,
      accessRevision: installation.accessRevision,
    },
    envelope: {
      provider: "slack",
      type: "slack.capability_press",
      actor: {
        providerUserId: capability.externalUserId,
        uncUserId: capability.userId,
        isBot: false,
        machine: false,
      },
      subject: {
        channelId: coordinates.channel,
        channelType: payload.channelType,
        ...(coordinates.thread_ts ? { threadTs: coordinates.thread_ts } : {}),
      },
      receivedAt: now.toISOString(),
    },
  };
  const validation = await prevalidateCapabilityPress(db, occurrence);
  if (validation && "refused" in validation)
    throw new SlackReviewCapabilityError(
      "invalid_request",
      "This Result feedback is not available",
    );
  let result: Awaited<ReturnType<typeof admitAndProcessNow>>;
  try {
    result = await admitAndProcessNow(occurrence, db, {
      decisionWaitMs: options.decisionWaitMs ?? SLACK_REVIEW_DECISION_WAIT_MS,
    });
  } catch (error) {
    if (error instanceof RoutingRetry)
      throw new SlackReviewCapabilityError(
        "processing",
        "This Result decision is still processing; try again",
      );
    throw error;
  }
  // A refused Accept / Publish names its blocker and when to retry, as the
  // card's own press reply does.
  const acceptanceRefusal =
    result.decision === "refused" && result.reason
      ? parseResultAcceptanceRefusalReason(result.reason)
      : null;
  if (acceptanceRefusal)
    throw new SlackReviewCapabilityError(
      "acceptance_refused",
      resultAcceptanceRefusalWarning(acceptanceRefusal.cause, acceptanceRefusal.disposition),
    );
  if (result.decision !== "action")
    throw new SlackReviewCapabilityError("conflict", "This Result decision is no longer available");
  const outcome = result.actionResult;
  if (
    !outcome ||
    !isJsonObject(outcome) ||
    typeof outcome.outcome !== "string" ||
    !["approved", "accepted", "changes_requested", "document_application_pending"].includes(
      outcome.outcome,
    )
  )
    throw new SlackReviewCapabilityError("conflict", "This Result decision is still processing");
  return {
    outcome: outcome.outcome as SlackReviewDecisionResult["outcome"],
    replayed:
      outcome.outcome !== "document_application_pending" &&
      (result.duplicate || result.reason === "already_applied" || outcome.replayed === true),
  };
}

/** Delete a bounded batch of expired review handles under row locks. */
export function expireSlackReviewCapabilitiesSql(opts: { now?: Date; limit?: number } = {}) {
  const clock = opts.now ? sql`${opts.now}::timestamptz` : sql`now()`;
  return sql`
    WITH candidates AS MATERIALIZED (
      SELECT ${slackReviewCapabilities}.ctid AS row_ctid FROM ${slackReviewCapabilities}
      WHERE ${slackReviewCapabilities.expiresAt} <= ${clock}
      ORDER BY ${slackReviewCapabilities.expiresAt}, ${slackReviewCapabilities.id}
      LIMIT ${opts.limit ?? 64} FOR UPDATE SKIP LOCKED
    )
    DELETE FROM ${slackReviewCapabilities}
    WHERE ${slackReviewCapabilities}.ctid = ANY(ARRAY(SELECT row_ctid FROM candidates)) RETURNING ${slackReviewCapabilities.id} AS id
  `;
}

export async function expireSlackReviewCapabilities(
  db: AppDb,
  opts: { now?: Date; limit?: number } = {},
): Promise<string[]> {
  const result = await db.execute<{ id: string }>(expireSlackReviewCapabilitiesSql(opts));
  return result.rows.map((row) => row.id);
}

/** No cookie/session fields enter the embed publication management contract. */
export const slackReviewPublicationRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("prepare"),
    provider: z.string().min(1).max(64),
    requestNonce: z.string().min(1).max(128),
  }),
  z.strictObject({
    action: z.enum(["controls", "retry"]),
    documentPublication: resultDocumentPublicationRefSchema,
  }),
]);
export type SlackReviewPublicationRequest = z.infer<typeof slackReviewPublicationRequestSchema>;
export type SlackReviewPublicationChoiceJson = Omit<
  ResultDocumentPublicationChoice,
  "expiresAt"
> & { expiresAt: string };
export async function actWithSlackReviewPublicationCapability(
  db: AppDb,
  token: string,
  input: SlackReviewPublicationRequest,
) {
  const parsed = slackReviewPublicationRequestSchema.safeParse(input);
  if (!parsed.success)
    throw new SlackReviewCapabilityError("invalid_request", "Invalid Canvas publication request");
  input = parsed.data;
  const capability = await verifySlackReviewCapability(db, token);
  if (input.action === "prepare") {
    const [projection] = await db
      .select({ generation: slackResultCardProjections.generation })
      .from(slackResultCardProjections)
      .where(eq(slackResultCardProjections.id, capability.projectionId));
    if (!projection) invalidCapability();
    const choices = await prepareResultDocumentPublicationChoices(db, input.provider, {
      taskId: capability.taskId,
      resultId: capability.resultId,
      attemptId: capability.attemptId,
      requestNonce: input.requestNonce,
      authenticatedSurface: {
        kind: "embed",
        actorUserId: capability.userId,
        capabilityId: capability.capabilityId,
        projectionId: capability.projectionId,
        generation: projection.generation,
      },
    });
    return {
      choices: choices.map((choice): SlackReviewPublicationChoiceJson => ({
        ...choice,
        expiresAt: choice.expiresAt.toISOString(),
      })),
    };
  }
  const management = {
    taskId: capability.taskId,
    actorUserId: capability.userId,
    publication: input.documentPublication,
  };
  if (input.action === "controls") return readResultDocumentPublicationControls(db, management);
  const provider = getResultDocumentPublicationProvider(input.documentPublication.provider);
  if (!provider.retry)
    throw new SlackReviewCapabilityError(
      "invalid_request",
      `${input.documentPublication.provider} publications do not support retry`,
    );
  return provider.retry(db, management);
}
