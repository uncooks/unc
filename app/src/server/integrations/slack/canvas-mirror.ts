import type { DueWorkClaimOptions } from "@/server/scheduler/due-work";
import { asError } from "@/server/tracing";
import {
  withSlackExternalClient,
  settleReleasedSlackBlock,
  SlackExternalAdmissionSuperseded,
} from "./external-work";
import { classifyExternalFailure, externalFailureFromError } from "@/server/external-failure";
import { pullEditableSlackCanvas } from "./canvas-round-trip-service";
import { readSlackCanvasDownloadWithClient } from "./canvas-provider-adapter";
import { requestCanvasPublicationRebind, requestCanvasSyncForTasks } from "./canvas-sync-requests";
import { SLACK_PROVIDER_CALL_MAX_MS } from "@/server/db/provider-dispatch-lease";
import {
  beginCanvasProviderDispatch,
  canvasProviderAttempt,
  canvasDispatchCredentialFence,
  type CanvasProviderAttemptGuard,
} from "./canvas-dispatch";
import { lockNormalWorkProjects } from "@/server/db/normal-work-authority";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { enqueueCanvasNotices, reconcileCanvasNoticeWithdrawals } from "./canvas-notices";
import { isCanvasAccessCleanupPending, withCanvasContentDispatch } from "./canvas-content-barrier";
import { slackCanvasInstallationFence } from "./canvas-authority";
import { SLACK_AUTHORITY, slackCoordinatesSchema } from "./routing-types";
import {
  readCanvasAccessState,
  readCanvasAccessInventory,
  withCanvasAccessState,
  CanvasAccessDiscoveryChanged,
  canvasAccessOppositeWitness,
  canvasAccessWitnessMatches,
  sameCanvasPhysicalPrincipal,
} from "./canvas-access-entitlements";
import {
  canvasLeaseAttempt,
  withCanvasLeaseClient,
  CanvasLeaseLostError,
  CANVAS_JOB_LEASE_MS,
} from "./due-work/canvas-lease";
import { renewDueRowLease } from "@/server/scheduler/due-work";
import { createHash } from "node:crypto";
import { armObservationInvalidationIntent } from "@/server/engine/results/input-invalidation-intents";
import { BlockList, isIP } from "node:net";
import { and, asc, desc, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { ulid } from "ulid";
import { isJsonObject, type JsonObject, type JsonValue } from "@/lib/json-value";
import { type AppDb } from "@/server/db/client";
import { requireLiveDocumentRow, type LiveDocumentRow } from "@/server/db/live-document";
import { bumpPublishedResultCardsForDocument } from "@/server/db/result-card-bumps";
import {
  accountIntegrationProjects,
  accountIntegrations,
  documentBindings,
  documentBindingWork,
  documentObservations,
  documents,
  integrationEntities,
  integrationActionReceiptSteps,
  projectIntegrations,
  projects,
  slackCanvasBindingState,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  taskChannels,
  tasks,
  type IntegrationAccessPrincipalKind,
  type SlackCanvasConversionPhase,
  type SlackCanvasMirrorStatus,
} from "@/server/db/schema";
import { allocateProjectOwnedSerial } from "@/server/engine/serials";
import {
  allocateAccessOp,
  allocateSystemOp,
  attachBindingEntity,
  claimBindingWork,
  claimDueBindingWorkWithDocument,
  bindingWorkCandidatesQuery,
  leaseBindingWorkCandidateQuery,
  confirmSystemOp,
  deleteBindingWork as deleteBindingWorkStorage,
  deleteUnstartedBinding,
  dispatchSystemOp,
  isOpenSystemOp,
  joinSystemOp,
  leaseSystemOpRecovery,
  lockBindingWorkLease,
  lockBindingAllocationDeletionFence,
  ProjectDeletionFenceLostError,
  markBindingCleanupUnavailable,
  markBindingWork,
  promoteBindingLive,
  readGrantedPrincipals,
  readOpenCreateOps,
  readSystemOps,
  readSystemOpsForBindings,
  releaseBindingWork as releaseBindingWorkStorage,
  releaseFailedBindingWork as releaseFailedBindingWorkStorage,
  removeBinding,
  retireBinding,
  setBindingFailureCode,
  setBindingRevisions,
  supersedeSystemOp,
  restoreUnsentSystemOp,
  terminalizeBinding,
  wakeBindingWork,
  type BindingWorkFence,
  type BindingWorkRow,
  type DocumentBindingRow,
  type ProjectDeletionFence,
  type SystemOp,
  type SystemOpTarget,
} from "@/server/integrations/provider-sync-storage";
import {
  CANVAS_MIRROR_CREATION_PROVENANCE,
  canvasMirrorBindingSql,
  ensureCanvasBindingState,
  markCanvasBindingDirty,
  provisionCanvasBinding,
  writeCanvasBindingState,
  type CanvasBindingSource,
  type CanvasBindingStatePatch,
} from "./canvas-binding-state";
import { productionTaskEntityMutationBoundary } from "@/server/engine/user-signals";
import {
  SlackApiError,
  defaultSlackClientFactory,
  type IntegrationRow,
  type SlackAttemptOptions,
  type SlackClient,
  type SlackClientFactory,
  flattenSlackBindingContext,
} from "./client";
import { lockCanvasTasksInTransaction, withCanvasTaskLocks } from "./canvas-lock";
import { CanvasDocumentOwnerChangedError, withCanvasDocumentLocks } from "./canvas-document-lock";
import { mergeSlackBinding, mergeSlackInstallation } from "./provider-storage";
import { providerScopeIdentity } from "@/server/integrations/provider-entities";
import { parseCanvasObservation, type CanvasObservationEnvelope } from "./canvas-round-trip";

type DbTx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];
type CanvasDb = AppDb | DbTx;

async function loadLiveBindingRuntime(
  db: CanvasDb,
  bindingId: string,
  projectId: string,
): Promise<IntegrationRow | null> {
  const [row] = await db
    .select({
      integration: accountIntegrations,
      secrets: slackInstallationSecrets,
      binding: projectIntegrations,
      settings: slackProjectBindingSettings,
      project: projects,
      grantProjectId: accountIntegrationProjects.projectId,
    })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.accountId, projectIntegrations.accountId),
        eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
      ),
    )
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .innerJoin(
      projects,
      and(
        eq(projects.accountId, projectIntegrations.accountId),
        eq(projects.id, projectIntegrations.projectId),
      ),
    )
    .leftJoin(
      accountIntegrationProjects,
      and(
        eq(accountIntegrationProjects.accountIntegrationId, accountIntegrations.id),
        eq(accountIntegrationProjects.projectId, projects.id),
      ),
    )
    .where(
      and(
        eq(projectIntegrations.id, bindingId),
        eq(projectIntegrations.projectId, projectId),
        eq(accountIntegrations.provider, "slack"),
        isNull(projectIntegrations.disabledAt),
        isNull(accountIntegrations.disabledAt),
      ),
    )
    .limit(1);
  if (!row || (row.integration.accessMode === "selected_projects" && row.grantProjectId === null))
    return null;
  return flattenSlackBindingContext({
    integration: mergeSlackInstallation(row.integration, row.secrets),
    binding: mergeSlackBinding(row.binding, row.settings),
    project: row.project,
  });
}

// The canvas carries prose only: the projected body, nothing that identifies
// unc's document inside it. The one-way mirror compares the whole read-back
// against the whole projection and replaces the whole document when they
// differ; block identity matters only once the canvas is editable, and then it
// comes from the latest observation's `blocks[]`.
const CANVAS_CHANGE_LIMIT = 1_048_576;
const DEFAULT_HTML_LIMIT = 5 * 1024 * 1024;
const DEFAULT_DEBOUNCE_MS = 2_000;
const DEFAULT_MAX_WAIT_MS = 10_000;
const CAPABILITY_REPROBE_MS = 24 * 60 * 60 * 1_000;
// Outbound reservations are intentionally unreapable for two minutes while a
// competing post may still be in flight. Retry the same stable key after that
// repair window, never by blindly reposting immediately.
const OUTBOUND_REPAIR_MS = 3 * 60 * 1_000;
const MAX_HTML_TAGS = 100_000;
const MAX_HTML_DEPTH = 256;
const MAX_HTML_TEXT = 6 * 1024 * 1024;
/** Blocks retained in a parse diagnostic, and characters of each preview. */
const MAX_DIAGNOSTIC_BLOCKS = 40;
const MAX_DIAGNOSTIC_PREVIEW = 80;
/**
 * Consecutive non-converging reconciles before a document is quarantined.
 *
 * One is too few: a single transient read-back, such as a partially-applied
 * edit or a concurrent human keystroke, would permanently orphan the document,
 * because every later pass keeps the quarantined status and only a re-mirror
 * starts a new generation.
 */
const MAX_UNRECONCILED_ATTEMPTS = 3;
/**
 * Consecutive no-progress runs of the SAME content operation before the
 * document is quarantined, and the ceiling on the retry backoff between them.
 *
 * An operation whose result can never match its own desired hash would
 * otherwise re-run about once a second forever — no logs, no degradation, and
 * `grantDesired` (which is what actually shares the canvas into the channel)
 * permanently unreachable behind it. A repeat is defined by the operation KEY,
 * so a document making real progress never spends budget.
 */
const MAX_CONTENT_ATTEMPTS = 5;
const CONTENT_ATTEMPT_MAX_BACKOFF_MS = 60 * 1_000;
/** Pause after Slack reports the canvas edit lock held; see `isEditingLocked`. */
const CANVAS_EDIT_LOCK_RETRY_MS = 5 * 1_000;
/**
 * Pause of a create held back while the document's previous binding retires.
 * Finishing that cleanup wakes the held work at once.
 */
const CANVAS_ROTATION_RETRY_MS = 60 * 1_000;
/** Slack's documented cap: "300 cells per table", rows times columns. */
const MAX_TABLE_CELLS = 300;
const MAX_HTML_TAG_LENGTH = 16 * 1024;
const MAX_HTML_ATTRIBUTES = 200_000;

const CAPABILITY_CODES = new Set([
  "missing_scope",
  "canvas_disabled_user_team",
  "free_teams_cannot_create_non_tabbed_canvases",
  "free_teams_cannot_create_standalone_canvases",
  "free_teams_cannot_edit_standalone_canvases",
]);

function envMs(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

export const CANVAS_MIRROR_DEBOUNCE_MS = envMs("CANVAS_MIRROR_DEBOUNCE_MS", DEFAULT_DEBOUNCE_MS);
export const CANVAS_MIRROR_MAX_WAIT_MS = envMs("CANVAS_MIRROR_MAX_WAIT_MS", DEFAULT_MAX_WAIT_MS);

function outboundRepairAt(deps: CanvasMirrorDeps): Date {
  return new Date((deps.now?.() ?? new Date()).getTime() + OUTBOUND_REPAIR_MS);
}

/**
 * What access work needs: the binding's live credential and the desired set.
 * It exists with or without a destination.
 */
interface AccessContext {
  /** The binding the context was loaded for; the fences reload from it. */
  binding: ContextBinding;
  document: LiveDocumentRow;
  integration: IntegrationRow;
  /** Union of current independent native and exact consumed publication reasons. */
  desiredAccess: CanvasAccessPrincipal[];
  /** The candidate tasks the context was derived from, sorted. */
  candidateTaskIds: string[];
}

interface MirrorContext extends AccessContext {
  /**
   * The task whose ref is the destination. It receives the link post, and its
   * Canvas lock fences the Slack writes.
   */
  destinationTaskId: string;
  /** The Markdown the canvas projects: the document body. */
  body: string;
  ref: typeof taskChannels.$inferSelect;
  channelId: string;
}

/**
 * What the parser saw for one canvas block, for the quarantine log.
 *
 * Quarantine means "unc's read-back of its own projection never matched it",
 * and without this there is no way to learn WHICH blocks disagreed from a
 * production run — `setDegraded` logged nothing at all, so three documents
 * quarantined on 2026-08-18 with no evidence beyond the notice text.
 *
 * Deliberately lossy: a tag, an id and a short prefix of the reconstructed
 * Markdown are enough to recognise an element Slack injected or a human typed,
 * and this is customer prose, so the preview is capped hard and the array is
 * bounded.
 */
interface CanvasBlockDiagnostic {
  id: string;
  tag: string;
  preview: string;
}

/** Lookup results per container kind, keyed the way `section_types` names them. */
export type CanvasContainerSections = Record<
  CanvasContainerKind,
  readonly { id: string; childSectionIds?: string[] }[]
>;

interface RemoteSnapshot {
  /** The canvas title as Slack reports it, the plain stored form. */
  title: string;
  observation: CanvasObservationEnvelope;
  /** `canvasSemanticHash` of the read-back body, to compare with the projection. */
  bodyHash: string;
  /** Bounded parse trace; see `CanvasBlockDiagnostic`. */
  blocks: CanvasBlockDiagnostic[];
}

export interface CanvasMirrorDeps {
  clientFactory?: SlackClientFactory;
  now?: () => Date;
}

function escapeInlineMarkdown(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/([`*_{}\[\]()#+.!|>~-])/g, "\\$1")
    .replace(/\r\n?/g, "\n");
}

const BLOCKED_CANVAS_LINK_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
] as const) {
  BLOCKED_CANVAS_LINK_ADDRESSES.addSubnet(network, prefix, "ipv4");
}
for (const [network, prefix] of [
  ["::", 128],
  ["::1", 128],
  ["::ffff:0:0", 96],
  ["2001:db8::", 32],
  ["fc00::", 7],
  ["fe80::", 10],
  ["ff00::", 8],
] as const) {
  BLOCKED_CANVAS_LINK_ADDRESSES.addSubnet(network, prefix, "ipv6");
}

const CANVAS_LINK_RAW_FORBIDDEN = /[\u0000-\u0020\u007f\\]/;
const CANVAS_LINK_DECODED_FORBIDDEN = /[\u0000-\u001f\u007f\\]/;
const CANVAS_LINK_MARKDOWN_BYTES = /[()[\]\\]/g;

function markdownDestination(value: string): string {
  return value.replace(
    CANVAS_LINK_MARKDOWN_BYTES,
    (character) =>
      `%${character.codePointAt(0)?.toString(16).toUpperCase().padStart(2, "0") ?? ""}`,
  );
}

/**
 * Return one inert-in-Markdown public HTTP(S) target, or null.
 *
 * Canvas links are rendered for a browser; unc never fetches them and never
 * follows redirects. Structural parsing still matters because URL accepts
 * control trimming, legacy numeric IP spellings, and credentials that a prefix
 * test cannot distinguish from an ordinary public link.
 */
export function normalizeSafeCanvasLinkTarget(target: string): string | null {
  if (target === "" || target !== target.trim() || CANVAS_LINK_RAW_FORBIDDEN.test(target)) {
    return null;
  }
  if (/%(?![0-9a-f]{2})/i.test(target)) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(target);
  } catch {
    return null;
  }
  if (CANVAS_LINK_DECODED_FORBIDDEN.test(decoded)) return null;

  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return null;
  }
  if (
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.username !== "" ||
    url.password !== "" ||
    url.hostname === ""
  ) {
    return null;
  }

  const hostname = url.hostname
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/g, "")
    .toLowerCase();
  if (
    hostname === "" ||
    (!hostname.includes(".") && isIP(hostname) === 0) ||
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    hostname.endsWith(".home.arpa")
  ) {
    return null;
  }
  const family = isIP(hostname);
  if (
    family !== 0 &&
    BLOCKED_CANVAS_LINK_ADDRESSES.check(hostname, family === 4 ? "ipv4" : "ipv6")
  ) {
    return null;
  }
  return markdownDestination(url.href);
}

interface CanvasCodeRegion {
  kind: "normal" | "inline" | "block";
  value: string;
}

/**
 * The deliberately small code grammar we trust Slack to keep inert.
 *
 * Root backtick fences follow CommonMark's unambiguous subset. Tildes,
 * containers and indented-looking fences stay ordinary input until Slack's
 * canvas parser is proven to agree. Inline spans are protected only after an
 * equal maximal backtick run has been found; an unmatched opener is prose.
 */
function tokenizeCanvasCodeRegions(input: string): CanvasCodeRegion[] {
  const value = input.replace(/\r\n?/g, "\n");
  const blockRegions: CanvasCodeRegion[] = [];
  let normalStart = 0;
  let offset = 0;
  let open: { start: number; size: number } | null = null;

  while (offset <= value.length) {
    const newline = value.indexOf("\n", offset);
    const end = newline < 0 ? value.length : newline;
    const line = value.slice(offset, end);
    if (open === null) {
      const opener = /^ {0,3}(`{3,})(.*)$/.exec(line);
      const marker = opener?.[1] ?? "";
      const info = opener?.[2] ?? "";
      if (marker !== "" && !info.includes("`")) open = { start: offset, size: marker.length };
    } else {
      const closer = /^ {0,3}(`{3,})[ \t]*$/.exec(line)?.[1];
      if (closer && closer.length >= open.size) {
        if (open.start > normalStart)
          blockRegions.push({ kind: "normal", value: value.slice(normalStart, open.start) });
        const blockEnd = newline < 0 ? end : newline + 1;
        blockRegions.push({ kind: "block", value: value.slice(open.start, blockEnd) });
        normalStart = blockEnd;
        open = null;
      }
    }
    if (newline < 0) break;
    offset = newline + 1;
  }

  if (open !== null) {
    if (open.start > normalStart)
      blockRegions.push({ kind: "normal", value: value.slice(normalStart, open.start) });
    const block = value.slice(open.start);
    const closer = "`".repeat(open.size);
    blockRegions.push({
      kind: "block",
      value: `${block}${block.endsWith("\n") ? "" : "\n"}${closer}`,
    });
    normalStart = value.length;
  }
  if (normalStart < value.length || blockRegions.length === 0) {
    blockRegions.push({ kind: "normal", value: value.slice(normalStart) });
  }

  const regions: CanvasCodeRegion[] = [];
  for (const region of blockRegions) {
    if (region.kind === "block") {
      regions.push(region);
      continue;
    }
    let cursor = 0;
    for (let index = 0; index < region.value.length;) {
      if (region.value[index] !== "`") {
        index += 1;
        continue;
      }
      let runEnd = index + 1;
      while (region.value[runEnd] === "`") runEnd += 1;
      const size = runEnd - index;
      const lineStart = region.value.lastIndexOf("\n", index - 1) + 1;
      const linePrefix = region.value.slice(lineStart, index);
      // Container parsing has block precedence over inline parsing. We do not
      // model Slack's list/quote/indented containers, so their backticks are
      // intentionally left active for sanitization rather than guessed inert.
      if (/^(?: {4,}|\t| {0,3}>| {0,3}(?:[-+*]|\d+[.)])\s)/.test(linePrefix)) {
        index = runEnd;
        continue;
      }
      let closing = -1;
      for (let search = runEnd; search < region.value.length;) {
        const candidate = region.value.indexOf("`", search);
        if (candidate < 0) break;
        let candidateEnd = candidate + 1;
        while (region.value[candidateEnd] === "`") candidateEnd += 1;
        if (candidateEnd - candidate === size) {
          closing = candidateEnd;
          break;
        }
        search = candidateEnd;
      }
      if (closing < 0) {
        index = runEnd;
        continue;
      }
      if (index > cursor)
        regions.push({ kind: "normal", value: region.value.slice(cursor, index) });
      regions.push({ kind: "inline", value: region.value.slice(index, closing) });
      cursor = closing;
      index = closing;
    }
    if (cursor < region.value.length || region.value.length === 0) {
      regions.push({ kind: "normal", value: region.value.slice(cursor) });
    }
  }
  return regions;
}

function sanitizeUnfencedCanvasMarkdown(value: string): string {
  const safe = value
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/?[a-z][^>]*>/gi, "")
    .replace(/<[@#!][^>]*>/g, (token) => token.slice(1, -1).replace(/[|^]/g, " "))
    .replace(
      /<((?:https?:\/\/|mailto:)[^>|]+)(?:\|([^>]*))?>/gi,
      (_whole, target: string, label: string | undefined) =>
        label && label.trim() !== "" ? label : target.replace(":", "[:]"),
    )
    .replace(/<[^>]+>/g, "")
    // Canvas image syntax is also Slack's mention/unfurl syntax. Images are
    // never part of the safe projection, even when their target is https/#.
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!\[([^\]]*)\]\[[^\]]*\]/g, "$1");
  return safe.replace(
    /\[((?:\\.|[^\]\\\n])+)\]\(((?:\\.|[^()\\\n]|\((?:\\.|[^()\\\n])*\))+?)\)/g,
    (_whole, label: string, target: string) => {
      const text = escapeInlineMarkdown(label.replace(/\\(.)/g, "$1"));
      const safeTarget = normalizeSafeCanvasLinkTarget(target.replace(/\\(.)/g, "$1"));
      return safeTarget ? `[${text}](${safeTarget})` : text;
    },
  );
}

const LIST_ITEM = /^(\s*)(?:[*+-]|\d+[.)])\s+(.*)$/;
const ORDERED_ITEM = /^(\s*)\d+[.)]\s+(.*)$/;
const CHECKLIST_ITEM = /^(\s*)[*+-]\s+\[([ xX])\]\s*(.*)$/;
const THEMATIC_BREAK = /^ {0,3}(?:-{3,}|\*{3,}|_{3,})[ \t]*$/;
const TABLE_DELIMITER = /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/;

/** A canvas has three list types, and `checklist` is genuinely its own. */
type CanvasListItemType = "bullet" | "ordered" | "checklist";

function listItemType(line: string): CanvasListItemType | null {
  if (!LIST_ITEM.test(line)) return null;
  if (CHECKLIST_ITEM.test(line)) return "checklist";
  return ORDERED_ITEM.test(line) ? "ordered" : "bullet";
}

function listItemIndent(line: string): number {
  return (LIST_ITEM.exec(line)?.[1] ?? "").replace(/\t/g, "    ").length;
}

/** Re-spell one list item under a different list type, preserving its text. */
function rewriteListItem(line: string, target: CanvasListItemType): string {
  const checklist = CHECKLIST_ITEM.exec(line);
  const indent = (LIST_ITEM.exec(line)?.[1] ?? "").replace(/\t/g, "    ");
  if (checklist) {
    const text = checklist[3] ?? "";
    // A checklist item demoted to a bullet keeps its state as a glyph. Emitting
    // `- [ ]` instead would either rebuild the refused mixed shape or, in a
    // block that was never a checklist, silently turn prose into tasks.
    if (target !== "checklist")
      return `${indent}${target === "ordered" ? "1." : "-"} ${
        (checklist[2] ?? " ").toLowerCase() === "x" ? "☑" : "☐"
      } ${text}`.trimEnd();
    return line;
  }
  const text = LIST_ITEM.exec(line)?.[2] ?? "";
  if (target === "ordered") return `${indent}1. ${text}`.trimEnd();
  if (target === "checklist") return `${indent}- [ ] ${text}`.trimEnd();
  return `${indent}- ${text}`.trimEnd();
}

/**
 * Reduce a section to the Markdown subset a Slack canvas round-trips, so the
 * projection can be compared to its own read-back at all. Live-probed
 * 2026-08-25; every rule here is a measurement, not a precaution.
 *
 *  - **Tables, block quotes and dividers are KEPT.** They were flattened here
 *    on the belief that their id-less `<table>`/`<blockquote>`/`<hr>` containers
 *    could be emptied but never deleted. That was read off the HTML export
 *    alone, and it is wrong: `canvases.sections.lookup` returns a real id for
 *    each of them under `section_types`, deleting by that id removes the whole
 *    container leaving no skeleton, and the response carries an undocumented
 *    `child_section_ids` naming the paragraphs inside.
 *  - **A table past `MAX_TABLE_CELLS` still flattens.** Slack caps a canvas
 *    table at 300 cells, so an oversized grid loses its shape or the write is
 *    refused outright.
 *  - **A block quote collapses to one line.** `> a` then `> b` comes back as a
 *    single paragraph reading "a b", because Slack treats the newline as a soft
 *    break, so the projection has to spell it the way the read-back will.
 *  - **A list containing any nesting is made type-uniform**, not debulleted;
 *    see `uniformNestedListTypes`.
 *  - **Fences are dedented and lose their info string.** A fence indented into
 *    a list item is refused outright ("Unsupported block type (FencedCodeBlock)
 *    within list item"), and Slack drops the language on the way in, returning a
 *    bare `<p class="prettyprint">`.
 */
/**
 * Whether this line opens a new Markdown block rather than continuing one.
 *
 * Only used to decide where a lazy continuation stops. A table row is not here:
 * a `|` line under a quote has no delimiter row to make it a table, so it really
 * is continuation text.
 */
function startsCanvasBlock(line: string): boolean {
  return (
    /^ {0,3}#{1,6}\s/.test(line) ||
    /^ {0,3}(?:[*+-]|\d+[.)])\s/.test(line) ||
    /^ {0,3}(?:`{3,}|~{3,})/.test(line) ||
    THEMATIC_BREAK.test(line)
  );
}

function normalizeCanvasBlocks(value: string): string {
  const lines = value.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    if (line.includes("|") && TABLE_DELIMITER.test(lines[index + 1] ?? "")) {
      const rows = [markdownTableCells(line)];
      let cursor = index + 1;
      while (cursor + 1 < lines.length && (lines[cursor + 1] ?? "").includes("|")) {
        cursor += 1;
        rows.push(markdownTableCells(lines[cursor] ?? ""));
      }
      index = cursor;
      const width = Math.max(...rows.map((row) => row.length));
      if (width * rows.length > MAX_TABLE_CELLS) {
        // Over Slack's cap, so fall back to flattening. Rows are blank-line
        // separated to keep each one its own canvas block: adjacent plain lines
        // are a soft break that would otherwise join into one run-on paragraph.
        rows.forEach((row, rowIndex) => {
          if (rowIndex > 0) out.push("");
          out.push(row.join(" | "));
        });
        continue;
      }
      const pad = (row: string[]) =>
        `| ${Array.from({ length: width }, (_, cell) => row[cell] ?? "").join(" | ")} |`;
      out.push(pad(rows[0] ?? []));
      out.push(`| ${Array.from({ length: width }, () => "---").join(" | ")} |`);
      for (const row of rows.slice(1)) out.push(pad(row));
      continue;
    }
    // A break is only a break on its own; the same run of dashes under a
    // paragraph is a setext heading, which is a different construct.
    if (THEMATIC_BREAK.test(line) && (out.length === 0 || (out.at(-1) ?? "").trim() === "")) {
      out.push("---");
      continue;
    }
    if (/^ {0,3}>/.test(line)) {
      // One canvas block, so one projected line. Anything structural inside the
      // quote flattens with it, which is what the reader is able to give back.
      const quoted: string[] = [];
      let cursor = index;
      while (cursor < lines.length) {
        const next = lines[cursor] ?? "";
        if (/^ {0,3}>/.test(next)) {
          quoted.push((/^ {0,3}> ?(.*)$/.exec(next)?.[1] ?? "").trim());
          cursor += 1;
          continue;
        }
        // Lazy continuation. A plain line directly under a quote is part of its
        // paragraph under CommonMark, and Slack agrees — live probe, 2026-08-25:
        // `Before.\n> quoted\nAfter.` came back as `> quoted After.`, so a
        // projection that kept "After." as its own line could never match its
        // own read-back and the section looped until it quarantined.
        if (quoted.length === 0 || next.trim() === "" || startsCanvasBlock(next)) break;
        quoted.push(next.trim());
        cursor += 1;
      }
      index = cursor - 1;
      const joined = quoted.filter(Boolean).join(" ");
      out.push(joined === "" ? ">" : `> ${joined}`);
      continue;
    }
    out.push(line);
  }
  return uniformNestedListTypes(out).join("\n");
}

/**
 * Within one list block that nests, force every level to bullets.
 *
 * Live-probed 2026-08-25. A canvas refuses mixed nesting outright, in every
 * direction and for all three types: "Unsupported list type (bullet) within
 * numbered list", "(checklist) within bullet list", "(numbered) within checklist
 * list", and their converses.
 *
 * A NUMBERED list is the one type that will not nest. Slack accepts the write
 * and then silently flattens the nested item into its parent's TEXT —
 * `1. one / 2. two / ␣␣␣3. deep` reads back as two items, the second of them
 * "two 3. deep" — at three, four and six spaces of indent alike. Accepting the
 * write is not the same as rendering it, and reading a 200 as success is how the
 * previous revision of this rule came to keep numbering that Slack destroys. A
 * nesting block therefore surrenders its numbering to keep its structure, which
 * is the half a reader can still see. Bullets nest at any indent, tab included,
 * and so do checklists.
 *
 * Only a block that actually nests is touched. A FLAT numbered list keeps its
 * numbers, and adjacent flat lists of different types are legal, because Slack
 * makes each its own canvas block.
 *
 * A demoted checklist keeps its task state as ☐/☑ — see `rewriteListItem` for
 * why not `- [ ]`.
 */
function uniformNestedListTypes(lines: readonly string[]): string[] {
  const result = [...lines];
  let start = -1;
  const flush = (end: number) => {
    if (start < 0) return;
    const items: { index: number; type: CanvasListItemType }[] = [];
    let nested = false;
    for (let index = start; index < end; index += 1) {
      const line = result[index] ?? "";
      const type = listItemType(line);
      if (type === null) continue;
      if (listItemIndent(line) > 0) nested = true;
      items.push({ index, type });
    }
    const types = new Set(items.map((entry) => entry.type));
    // Mixed nesting is refused outright; numbered nesting is accepted and then
    // flattened. Bullets and checklists both nest for real, so a block that is
    // uniformly one of those is left exactly as written.
    if (nested && (types.size > 1 || types.has("ordered"))) {
      const target: CanvasListItemType = "bullet";
      for (const entry of items) {
        result[entry.index] = rewriteListItem(result[entry.index] ?? "", target);
      }
    }
    start = -1;
  };
  for (let index = 0; index < result.length; index += 1) {
    if (LIST_ITEM.test(result[index] ?? "")) {
      if (start < 0) start = index;
      continue;
    }
    // A non-blank line inside a list is a lazy continuation, not a terminator.
    if ((result[index] ?? "").trim() === "") flush(index);
  }
  flush(result.length);
  return result;
}

function normalizeCanvasFence(value: string): string {
  const normalized = value.replace(/\r\n?/g, "\n");
  // The region always ends at the closing fence; anything after it is the
  // separator that keeps the next block a separate block, and dropping it glued
  // the following paragraph onto the closer.
  const trailing = /\n*$/.exec(normalized)?.[0] ?? "";
  const lines = normalized.slice(0, normalized.length - trailing.length).split("\n");
  const first = lines[0] ?? "";
  const indent = /^( *)/.exec(first)?.[1]?.length ?? 0;
  const marker = /^ {0,3}(`{3,})/.exec(first)?.[1] ?? "```";
  // Strip only the fence's own indentation, and only where it is really
  // whitespace. Slicing a fixed count of characters ate the first bytes of any
  // code line that did not happen to start with spaces.
  const dedent = new RegExp(`^ {0,${String(indent)}}`);
  const body = lines.slice(1, -1).map((line) => line.replace(dedent, ""));
  return `${[marker, ...body, marker].join("\n")}${trailing}`;
}

/** Preserve ordinary Markdown blocks, but remove syntax Slack could execute. */
export function sanitizeCanvasMarkdown(value: string): string {
  const output: string[] = [];
  let unfenced: CanvasCodeRegion[] = [];
  const flushUnfenced = () => {
    if (unfenced.length === 0) return;
    const protectedValues: string[] = [];
    const raw = unfenced.map((region) => region.value).join("");
    let sentinel = "\uE000";
    while (raw.includes(sentinel)) sentinel += "\uE000";
    const placeholder = (index: number) => `${sentinel}${String(index)}\uE001`;
    const joined = unfenced
      .map((region) => {
        if (region.kind === "normal") return region.value;
        protectedValues.push(region.value);
        return placeholder(protectedValues.length - 1);
      })
      .join("");
    // Structural normalization runs while inline code is still a placeholder,
    // so a pipe or a leading `>` inside a code span cannot be read as table or
    // quote syntax.
    let safe = normalizeCanvasBlocks(sanitizeUnfencedCanvasMarkdown(joined));
    for (let index = 0; index < protectedValues.length; index += 1) {
      // Function replacement, never a string one: a string replacement makes
      // `$&`, `` $` ``, `$'`, `$$` and `$1` inside the protected code active
      // patterns, so `echo "$&"` came back as `echo "0"` and `` $` `` spliced
      // the whole preceding document into the middle of a code span.
      safe = safe.replace(placeholder(index), () => protectedValues[index] ?? "");
    }
    output.push(safe);
    unfenced = [];
  };
  for (const region of tokenizeCanvasCodeRegions(value)) {
    if (region.kind === "block") {
      flushUnfenced();
      output.push(normalizeCanvasFence(region.value));
    } else {
      unfenced.push(region);
    }
  }
  flushUnfenced();
  return output.join("");
}

/**
 * The literal title Slack stores, and the only spelling any comparison uses.
 *
 * The two title APIs disagree, live-probed 2026-08-25 and 2026-10-05.
 * `canvases.create` takes `title` as a plain string that keeps backslash escapes
 * byte for byte but decodes HTML entities twice — see `canvasCreateTitle`.
 * `canvases.edit`'s `rename` takes markdown and consumes escapes (`v2\.1` lands
 * as `v2.1`, `*star*` lands as `star`) and decodes entities once — see
 * `canvasTitleMarkdown`. One escaped string was fed to both, so create wrote a
 * literal `ToS v2\.1` into the canvas and `remote.title !== projectedTitle` then
 * compared that backslash against itself forever — the mirror could not see the
 * damage, let alone repair it.
 */
export function canvasTitleText(value: string): string {
  const sanitized = sanitizeUnfencedCanvasMarkdown(value.replace(/\r\n?/g, "\n"))
    .replace(/\s+/g, " ")
    .trim();
  return sanitized === "" ? "Untitled" : sanitized;
}

/**
 * The same title spelled for `rename`, whose markdown parse would otherwise eat
 * an asterisk or underscore the title genuinely contains.
 *
 * Escaping belongs here and nowhere else. Escaping in both places writes the
 * backslash at create; escaping in neither makes `rename` strip a real `*`, so
 * the read-back never equals the projection and the rename branch loops until
 * the content budget quarantines the document.
 *
 * `rename` also decodes HTML entities once, so `&` is spelled `&amp;`: a title
 * that genuinely reads `a &lt; b` would otherwise land as `a < b`.
 */
export function canvasTitleMarkdown(value: string): string {
  return escapeInlineMarkdown(canvasTitleText(value)).replace(/&/g, "&amp;");
}

/**
 * The same title spelled for `canvases.create`, which decodes HTML entities
 * TWICE before storing it — live-probed 2026-10-05. Sent literally, `x R&D`
 * lands as `x RD`, and `R&D plan` or `&D y` fail the whole create with
 * `canvas_creation_failed` / "Invalid text passed". Escaping `&`, `<` and `>`
 * twice (`R&amp;amp;D plan`) is what lands as the literal title.
 *
 * Create also drops emphasis (`*star*` lands as `star`) while keeping a
 * backslash escape literally, so a title holding emphasis cannot be created
 * exactly. The read-back then differs from the projection and the next pass
 * renames it, which does converge.
 */
export function canvasCreateTitle(value: string): string {
  return canvasTitleText(value)
    .replace(/&/g, "&amp;amp;")
    .replace(/</g, "&amp;lt;")
    .replace(/>/g, "&amp;gt;");
}

/**
 * Clamp every ATX heading to the depth a canvas stores.
 *
 * A canvas accepts h1 to h3 and REFUSES the rest: `#### x` fails the whole
 * create with `canvas_creation_failed` / "Unsupported heading depth (4)" —
 * live-probed 2026-08-25, and it is a refusal, not a silent downgrade, so one
 * deep heading anywhere in a document could take the whole canvas down.
 *
 * Levels 4-6 collapse onto h3. That loses depth a deep document had, but it is
 * the deepest heading Slack will store, and the read-back carries the same
 * clamp, so both sides of the comparison agree. Fenced code is left alone: a
 * `####` inside a fence is code, not a heading.
 */
export function clampCanvasHeadings(value: string): string {
  return tokenizeCanvasCodeRegions(value)
    .map((region) =>
      region.kind === "normal"
        ? region.value.replace(/^( {0,3})#{4,6}(?=\s)/gm, "$1###")
        : region.value,
    )
    .join("");
}

function markdownTableCells(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

/**
 * Spell Markdown the way a canvas reads it back: tables padded, lists
 * re-marked, lazy continuations folded, escapes consumed, one blank line
 * between blocks. Applied to both sides of every comparison, and to every
 * proposal before it is hashed, merged or sent, so the requested target equals
 * Slack's own spelling of it.
 */
export function canonicalizeCanvasMarkdown(value: string): string {
  const protectedBlocks: string[] = [];
  const tokenized = tokenizeCanvasCodeRegions(value);
  let blockSentinel = "\uE100";
  while (value.includes(blockSentinel)) blockSentinel += "\uE100";
  const blockPlaceholder = (index: number) => `${blockSentinel}${String(index)}\uE101`;
  // Inline spans are protected alongside fences — a pipe, a leading `>` or a
  // backslash inside `code` is literal text Slack keeps verbatim — but under a
  // DIFFERENT sentinel. Sharing one made every paragraph containing an inline
  // code span look like a fenced block to the reflow pass below, which then
  // neither folded nor de-indented it.
  let inlineSentinel = "\uE200";
  while (value.includes(inlineSentinel)) inlineSentinel += "\uE200";
  const inlinePlaceholder = (index: number) => `${inlineSentinel}${String(index)}\uE201`;
  const protectedInline: string[] = [];
  const canonicalInput = tokenized
    .map((region) => {
      if (region.kind === "normal") return region.value;
      if (region.kind === "inline") {
        protectedInline.push(region.value);
        return inlinePlaceholder(protectedInline.length - 1);
      }
      // The placeholder line supplies the separator on both sides, so the
      // fence's own trailing newline goes; kept, it would come back after the
      // blank-line collapse below and leave three newlines between the closer
      // and the next block, which no read-back ever has.
      protectedBlocks.push(region.value.replace(/\n+$/, ""));
      // A fence is its own block, so its placeholder gets its own line; without
      // that it lands mid-line and reads as ordinary prose to be folded into the
      // paragraph above it.
      return `\n${blockPlaceholder(protectedBlocks.length - 1)}\n`;
    })
    .join("");
  const lines = canonicalInput.split("\n");
  const out: string[] = [];
  const listStack: { indent: number; type: "ul" | "ol"; ordered: number }[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const next = lines[index + 1] ?? "";
    if (line.includes("|") && /^\s*\|?\s*:?-{1,}:?\s*(?:\|\s*:?-{1,}:?\s*)+\|?\s*$/.test(next)) {
      const header = markdownTableCells(line);
      out.push(`| ${header.join(" | ")} |`);
      out.push(`| ${header.map(() => "---").join(" | ")} |`);
      index += 2;
      while (index < lines.length && (lines[index] ?? "").includes("|")) {
        out.push(`| ${markdownTableCells(lines[index] ?? "").join(" | ")} |`);
        index += 1;
      }
      index -= 1;
      listStack.splice(0);
      continue;
    }
    const unordered = /^(\s*)[*+-]\s+(.*)$/.exec(line);
    const orderedMatch = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
    const listMatch = unordered ?? orderedMatch;
    if (listMatch) {
      const rawIndent = (listMatch[1] ?? "").replace(/\t/g, "    ").length;
      const type: "ul" | "ol" = unordered ? "ul" : "ol";
      while (listStack.length > 0 && rawIndent < (listStack.at(-1)?.indent ?? 0)) listStack.pop();
      if (listStack.length === 0 || rawIndent > (listStack.at(-1)?.indent ?? -1)) {
        listStack.push({ indent: rawIndent, type, ordered: 0 });
      } else if (listStack.at(-1)?.type !== type) {
        // Slack materializes adjacent root lists of different types as
        // separate canvas blocks. Normalize the source-side transition to the
        // same blank block boundary even when its Markdown omitted one.
        if (listStack.length === 1 && out.at(-1) !== "") out.push("");
        listStack[listStack.length - 1] = { indent: rawIndent, type, ordered: 0 };
      }
      const current = listStack.at(-1);
      if (!current) continue;
      current.ordered = type === "ol" ? current.ordered + 1 : 0;
      const marker = type === "ul" ? "-" : `${String(current.ordered)}.`;
      out.push(`${"  ".repeat(listStack.length - 1)}${marker} ${listMatch[2] ?? ""}`);
      continue;
    }
    // Lazy continuation: a plain line hard against the item above it is part of
    // that item, and Slack returns it joined into the same `<li>`. Modelling it
    // here is what lets a source that never blank-lined its lists converge.
    //
    // Only PROSE continues an item. A quote, rule, heading or fence hard against
    // a list is still a block of its own to Slack, and swallowing it here made
    // the projection disagree with a read-back that had kept them apart.
    if (
      listStack.length > 0 &&
      line.trim() !== "" &&
      out.length > 0 &&
      !THEMATIC_BREAK.test(line) &&
      !/^ {0,3}>/.test(line) &&
      !/^#{1,6}\s/.test(line) &&
      !/^\s*```/.test(line)
    ) {
      out[out.length - 1] = `${out.at(-1) ?? ""} ${line.trim()}`;
      continue;
    }
    listStack.splice(0);
    out.push(line);
  }
  // Both rewrites run while code is still a placeholder: Slack keeps `code`
  // content verbatim, so neither an escape nor a blank line inside it may be
  // touched.
  //
  // Slack consumes Markdown backslash escapes on the way in and returns the bare
  // character, so an escaped source and its own read-back are the same document.
  // A run of blank lines is one block boundary to Slack, never several.
  let canonical = blankLineBetweenBlocks(out, blockSentinel)
    .join("\n")
    .replace(/\\([\\`*_{}\[\]()#+.!|>~-])/g, "$1")
    .replace(/\n{3,}/g, "\n\n");
  // Function replacements for the same reason as in `sanitizeCanvasMarkdown`:
  // a string replacement would treat `$`-patterns in the protected code as
  // active, and the canonicalizer feeds the hash both sides compare on.
  for (let index = 0; index < protectedInline.length; index += 1) {
    canonical = canonical.replace(inlinePlaceholder(index), () => protectedInline[index] ?? "");
  }
  for (let index = 0; index < protectedBlocks.length; index += 1) {
    canonical = canonical.replace(blockPlaceholder(index), () => protectedBlocks[index] ?? "");
  }
  return canonical;
}

/**
 * Reflow a canonical document the way a Slack canvas does, live-probed
 * 2026-08-25. Two rules, both of which a real document trips constantly:
 *
 *  - Each Markdown block becomes its own canvas block, and the reader rejoins
 *    blocks with a blank line. A source that wrote a list, heading or fence hard
 *    against the paragraph above it reads back with a blank line it never had.
 *  - Adjacent plain lines are a SOFT break: Slack folds them into one paragraph
 *    joined by a space. Only a blank line, or a trailing double space (which
 *    becomes `<br>` and survives), keeps them apart.
 */
function blankLineBetweenBlocks(lines: readonly string[], blockSentinel: string): string[] {
  const kindOf = (
    line: string,
  ): "blank" | "list" | "heading" | "fence" | "table" | "quote" | "rule" | "para" => {
    if (line.trim() === "") return "blank";
    // Table rows, quotes and rules are each ONE canvas block of their own, so
    // they must never be folded into the paragraph above the way plain lines
    // are — and consecutive rows of one table must not be split apart either,
    // which the same-kind check below already guarantees.
    if (THEMATIC_BREAK.test(line)) return "rule";
    if (/^\s*\|/.test(line)) return "table";
    if (/^ {0,3}>/.test(line)) return "quote";
    if (LIST_ITEM.test(line)) return "list";
    if (/^#{1,6}\s/.test(line)) return "heading";
    // A protected fence is still a fence, however it is spelled at this point.
    if (/^\s*```/.test(line) || line.includes(blockSentinel)) return "fence";
    return "para";
  };
  const out: string[] = [];
  for (const line of lines) {
    const kind = kindOf(line);
    const previous = out.at(-1);
    const previousKind = previous === undefined ? "blank" : kindOf(previous);
    if (kind === "para" && previousKind === "para" && !/ {2}$/.test(previous ?? "")) {
      out[out.length - 1] = `${(previous ?? "").trimEnd()} ${line.trim()}`;
      continue;
    }
    if (
      previous !== undefined &&
      kind !== "blank" &&
      previousKind !== "blank" &&
      previousKind !== kind
    ) {
      out.push("");
    }
    // Up to three leading spaces are insignificant in Markdown, and Slack drops
    // them; a source that indented a continuation paragraph gets it back flush.
    out.push(kind === "para" ? line.replace(/^ {1,3}(?! )/, "") : line);
  }
  return out;
}

/**
 * The Markdown a document body is written to a canvas as: sanitized of the
 * syntax Slack could execute, headings clamped to the depth it stores, and
 * spelled canonically so the read-back equals what was sent. Nothing in it
 * identifies unc's document; the canvas carries prose only.
 */
export function renderCanvasDocument(body: string): string {
  return canonicalizeCanvasMarkdown(clampCanvasHeadings(sanitizeCanvasMarkdown(body))).trim();
}

/**
 * The hash both sides of a content comparison meet on.
 *
 * The projection and the read-back go through the SAME canonicalizer, so every
 * asymmetry between what the reader emits and what the writer sends is
 * normalized away on both sides instead of becoming a permanent mismatch.
 */
export function canvasSemanticHash(markdown: string): string {
  return hash(normalizedVisible(canonicalizeCanvasMarkdown(markdown)));
}

function normalizedVisible(value: string): string {
  return value
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/\u00a0/g, " ").trimEnd())
    .join("\n")
    .trim();
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function decodeHtml(value: string): string {
  const named: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: "\u00a0",
  };
  return value.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity: string) => {
    const lower = entity.toLowerCase();
    if (lower.startsWith("#x")) {
      const point = Number.parseInt(lower.slice(2), 16);
      return Number.isFinite(point) ? String.fromCodePoint(point) : whole;
    }
    if (lower.startsWith("#")) {
      const point = Number.parseInt(lower.slice(1), 10);
      return Number.isFinite(point) ? String.fromCodePoint(point) : whole;
    }
    return named[lower] ?? whole;
  });
}

function semanticText(innerHtml: string): string {
  const withBreaks = innerHtml
    .replace(/<\s*br\b[^>]*>/gi, "\n")
    .replace(/<\/(?:p|div|li|h[1-6]|blockquote)>/gi, "\n");
  return normalizedVisible(decodeHtml(withBreaks.replace(/<[^>]*>/g, "")));
}

function inlineMarkdown(innerHtml: string): string {
  const linked = innerHtml
    // `lnk` is SLACK'S OWN element for a hyperlink in a downloaded canvas, and
    // it is the only one it uses — live probe, 2026-08-25:
    //
    //   <p id="temp:C:fRD944…" class="line"><lnk href="https://unc.sh/toon/toon/11">#11</lnk></p>
    //
    // Nothing in Slack's documentation says so, and the workspace data export
    // uses plain `<a>` instead, so both spellings are read. Until this existed
    // every link fell through to the generic tag strip and came back as bare
    // label text, which no projected body could ever hash-match, so a mirrored
    // document holding a link looped forever without reaching the channel grant.
    .replace(
      /<(a|lnk)\b[^>]*\bhref=(?:"([^"]*)"|'([^']*)')[^>]*>([\s\S]*?)<\/\1>/gi,
      (
        _whole,
        _tag: string,
        double: string | undefined,
        single: string | undefined,
        label: string,
      ) => {
        const target = normalizeSafeCanvasLinkTarget(decodeHtml(double ?? single ?? ""));
        const text = escapeInlineMarkdown(semanticText(label));
        return target ? `[${text}](${target})` : text;
      },
    )
    .replace(/<(?:strong|b)>/gi, "**")
    .replace(/<\/(?:strong|b)>/gi, "**")
    .replace(/<(?:em|i)>/gi, "*")
    .replace(/<\/(?:em|i)>/gi, "*")
    // Slack returns `~~strike~~` as `<del>`; same live probe.
    .replace(/<del\b[^>]*>/gi, "~~")
    .replace(/<\/del>/gi, "~~")
    .replace(/<code\b[^>]*>/gi, "`")
    .replace(/<\/code>/gi, "`")
    .replace(/<br\b[^>]*>/gi, "\n");
  return normalizedVisible(decodeHtml(linked.replace(/<[^>]*>/g, "")));
}

function tableMarkdown(innerHtml: string): string {
  const rows = [...innerHtml.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)]
    .map((row) =>
      [...(row[1] ?? "").matchAll(/<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi)].map((cell) =>
        inlineMarkdown(cell[1] ?? "").replace(/\|/g, "\\|"),
      ),
    )
    .filter((row) => row.length > 0);
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length));
  const format = (row: string[]) =>
    `| ${Array.from({ length: width }, (_, index) => row[index] ?? "").join(" | ")} |`;
  return [
    format(rows[0] ?? []),
    format(Array.from({ length: width }, () => "---")),
    ...rows.slice(1).map(format),
  ].join("\n");
}

/**
 * Every `<div data-section-style='N'>` range in the document, innermost last.
 *
 * Slack gives that wrapper no `id`, so it is never a block in its own right —
 * but it is the ONLY place a list's ordered-ness is recorded, so the ranges are
 * indexed once here and looked up per list block. One pass, rather than a
 * backwards scan per list, keeps a document full of lists linear.
 */
function sectionStyleRanges(html: string): { start: number; end: number; style: string }[] {
  const ranges: { start: number; end: number; style: string }[] = [];
  const open: { start: number; style: string | undefined }[] = [];
  for (const match of html.matchAll(/<(\/?)div\b([^>]*)>/gi)) {
    if (match[0].endsWith("/>")) continue;
    if (match[1] === "/") {
      const started = open.pop();
      if (started?.style !== undefined) {
        ranges.push({ start: started.start, end: match.index, style: started.style });
      }
      continue;
    }
    const style = /\bdata-section-style\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(match[2] ?? "");
    open.push({ start: match.index, style: style?.[1] ?? style?.[2] });
  }
  return ranges;
}

function styleAt(
  ranges: readonly { start: number; end: number; style: string }[],
  position: number,
): string | undefined {
  let best: { start: number; end: number; style: string } | undefined;
  for (const range of ranges) {
    if (range.start > position || range.end < position) continue;
    if (!best || range.start > best.start) best = range;
  }
  return best?.style;
}

function matchingElement(
  html: string,
  tag: string,
  innerStart: number,
): { inner: string; end: number } | null {
  const pattern = new RegExp(`<\\/?${tag}\\b[^>]*>`, "gi");
  pattern.lastIndex = innerStart;
  let depth = 1;
  for (let match = pattern.exec(html); match; match = pattern.exec(html)) {
    if (match[0].startsWith("</")) depth -= 1;
    else if (!match[0].endsWith("/>")) depth += 1;
    if (depth === 0) {
      return { inner: html.slice(innerStart, match.index), end: pattern.lastIndex };
    }
  }
  return null;
}

/**
 * Slack's list dialect, live-probed 2026-08-25. Three facts, none documented:
 *
 *  1. The element is ALWAYS `<ul>`. Ordered-ness lives on the wrapping
 *     `<div data-section-style='N'>`: 5 bullet, 6 numbered, 7 checklist. Keying
 *     off the tag name — which is what this did — read every numbered list back
 *     as bullets, so no section containing one could ever hash-match.
 *  2. A nested list is a SIBLING of the `<li>` it belongs under, not a child:
 *     `<ul><li>a</li><ul><li>b</li></ul></ul>`. Scanning for `<ul>` inside the
 *     item html therefore found nothing and every nested list read back flat.
 *  3. Checklist state is `class='checked'` on the `<li>`.
 *
 * `<li>` may still contain the nested list on other Slack surfaces (the
 * workspace data export nests the ordinary HTML way), so both shapes are read.
 */
type CanvasListStyle = "bullet" | "ordered" | "checklist";

function listStyleFromSectionStyle(value: string | undefined): CanvasListStyle {
  return value === "6" ? "ordered" : value === "7" ? "checklist" : "bullet";
}

interface ListChild {
  kind: "item" | "list";
  html: string;
  attrs: string;
}

/** Split one list element's children into its own items and its nested lists. */
function listChildren(innerHtml: string): ListChild[] {
  const children: ListChild[] = [];
  const pattern = /<(\/?)(li|ul|ol)\b([^>]*)>/gi;
  let itemDepth = 0;
  let nestedDepth = 0;
  let start = -1;
  let attrs = "";
  for (const match of innerHtml.matchAll(pattern)) {
    const closing = match[1] === "/";
    const tag = (match[2] ?? "").toLowerCase();
    const selfClosing = match[0].endsWith("/>");
    if (tag === "li") {
      if (selfClosing) continue;
      if (!closing) {
        if (itemDepth === 0 && nestedDepth === 0) {
          start = match.index + match[0].length;
          attrs = match[3] ?? "";
        }
        itemDepth += 1;
        continue;
      }
      itemDepth = Math.max(0, itemDepth - 1);
      if (itemDepth === 0 && nestedDepth === 0 && start >= 0) {
        children.push({ kind: "item", html: innerHtml.slice(start, match.index), attrs });
        start = -1;
      }
      continue;
    }
    if (selfClosing) continue;
    if (!closing) {
      if (itemDepth === 0 && nestedDepth === 0) start = match.index + match[0].length;
      nestedDepth += 1;
      continue;
    }
    nestedDepth = Math.max(0, nestedDepth - 1);
    if (itemDepth === 0 && nestedDepth === 0 && start >= 0) {
      children.push({ kind: "list", html: innerHtml.slice(start, match.index), attrs: "" });
      start = -1;
    }
  }
  return children;
}

function listMarkdown(innerHtml: string, style: CanvasListStyle, depth = 0): string {
  const lines: string[] = [];
  let number = 0;
  for (const child of listChildren(innerHtml)) {
    if (child.kind === "list") {
      // A nested list inherits its parent's style: Slack emits no wrapper div
      // for it. (Nesting under a numbered list is unreachable anyway — Slack
      // refuses to create that shape at all, so the projection never sends it.)
      const nested = listMarkdown(child.html, style, depth + 1);
      if (nested) lines.push(nested);
      continue;
    }
    // The nested-inside-`li` spelling, for surfaces that use it.
    const ownHtml: string[] = [];
    const nested: string[] = [];
    const nestedPattern = /<(ul|ol)\b[^>]*>/gi;
    let cursor = 0;
    for (let nestedMatch = nestedPattern.exec(child.html); nestedMatch;) {
      const nestedTag = nestedMatch[1]?.toLowerCase() as "ul" | "ol" | undefined;
      if (!nestedTag) break;
      ownHtml.push(child.html.slice(cursor, nestedMatch.index));
      const inner = matchingElement(child.html, nestedTag, nestedPattern.lastIndex);
      if (!inner) {
        ownHtml.push(child.html.slice(nestedMatch.index));
        cursor = child.html.length;
        break;
      }
      nested.push(listMarkdown(inner.inner, style, depth + 1));
      cursor = inner.end;
      nestedPattern.lastIndex = inner.end;
      nestedMatch = nestedPattern.exec(child.html);
    }
    ownHtml.push(child.html.slice(cursor));
    number += 1;
    const checked = /\bclass\s*=\s*(?:"[^"]*\bchecked\b[^"]*"|'[^']*\bchecked\b[^']*')/i.test(
      child.attrs,
    );
    const marker =
      style === "ordered"
        ? `${String(number)}.`
        : style === "checklist"
          ? `- [${checked ? "x" : " "}]`
          : "-";
    const own = inlineMarkdown(ownHtml.join(""));
    lines.push(`${"  ".repeat(depth)}${marker}${own ? ` ${own}` : ""}`);
    lines.push(...nested.filter(Boolean));
  }
  return lines.join("\n");
}

/**
 * The three elements a canvas renders with NO `id` in the downloaded HTML.
 *
 * Each is a real, addressable canvas section — `canvases.sections.lookup` under
 * `section_types` returns an id for it and deleting by that id removes the whole
 * container cleanly (live-probed 2026-08-25). The id simply never appears in the
 * export, so the reader recognises them structurally and resolves their ids
 * separately. Their inner paragraphs DO carry ids, which is what made them look
 * like loose paragraphs to an id-driven scan.
 */
type CanvasContainerKind = "table" | "blockquote" | "horizontal_line";

const CANVAS_CONTAINER_TAGS: Record<string, CanvasContainerKind | undefined> = {
  table: "table",
  blockquote: "blockquote",
  hr: "horizontal_line",
};

function containerMarkdown(kind: CanvasContainerKind, innerHtml: string): string {
  if (kind === "horizontal_line") return "---";
  if (kind === "table") return tableMarkdown(innerHtml);
  // Slack joins a multi-line quote into one paragraph, so the read-back is one
  // line and the projection spells it the same way.
  const quoted = inlineMarkdown(innerHtml)
    .split("\n")
    .map((line) => line.trim());
  const joined = quoted.filter(Boolean).join(" ");
  return joined === "" ? ">" : `> ${joined}`;
}

function blockMarkdown(
  tag: string,
  innerHtml: string,
  opts: { listStyle?: CanvasListStyle; code?: boolean } = {},
): string {
  const lower = tag.toLowerCase();
  // A fenced block comes back as ONE paragraph carrying Slack's `prettyprint`
  // class, its lines joined by `<br>` — not as `<pre><code>`. The info string
  // (```ts) is dropped by Slack, which is why the projection drops it too.
  if (opts.code === true) {
    const value = normalizedVisible(
      decodeHtml(innerHtml.replace(/<\s*br\b[^>]*>/gi, "\n").replace(/<[^>]*>/g, "")),
    );
    return `\`\`\`\n${value}\n\`\`\``;
  }
  if (/^h[1-6]$/.test(lower))
    return `${"#".repeat(Number(lower[1]))} ${inlineMarkdown(innerHtml)}`.trimEnd();
  if (lower === "ul" || lower === "ol") {
    return listMarkdown(innerHtml, opts.listStyle ?? (lower === "ol" ? "ordered" : "bullet"));
  }
  if (lower === "table") return tableMarkdown(innerHtml);
  if (lower === "pre") {
    const code = /<code\b([^>]*)>([\s\S]*?)<\/code>/i.exec(innerHtml);
    const language = /\b(?:language-|lang-)([a-z0-9_+-]+)/i.exec(code?.[1] ?? "")?.[1] ?? "";
    const value = decodeHtml((code?.[2] ?? innerHtml).replace(/<[^>]*>/g, "")).replace(/\n$/, "");
    return `\`\`\`${language}\n${value}\n\`\`\``;
  }
  if (lower === "blockquote")
    return inlineMarkdown(innerHtml)
      .split("\n")
      .map((line) => `> ${line}`)
      .join("\n");
  return inlineMarkdown(innerHtml);
}

/** One addressable canvas block, as read back out of the HTML download. */
export interface ExtractedCanvasBlock {
  id: string;
  tag: string;
  start: number;
  text: string;
  markdown: string;
  /**
   * Set when this block is a container Slack gave no HTML `id`. Its real
   * section id has to come from `canvases.sections.lookup`; `childIds` are the
   * addressable blocks inside it, which is how the lookup entry is matched
   * back to this position without trusting result ordering.
   */
  container?: { kind: CanvasContainerKind; childIds: string[]; ordinal: number };
}

/**
 * Scan a downloaded canvas into its addressable blocks, in document order.
 *
 * Bounded before anything is read out of it, and structural rather than
 * id-driven: the three containers Slack exports without an id are recognised by
 * tag and resolved to their section ids afterwards. `parseCanvasObservation`
 * turns the result into the whole-document read-back every provider path
 * stores, with Slack's injected title block excluded. Live probe, 2026-08-19:
 *
 *   <h1 id="temp:C:FGB37bf…">unc live probe</h1>
 *   <p  id="temp:C:FGBc87d…" class="line">Ship readiness</p>
 *   …
 *
 * Slack injects that first `<h1>` itself — unc's markdown never contained it —
 * and `h1` is in the block whitelist and carries an id, so a reader that kept
 * it saw drift it could never remove and quarantined every mirrored document on
 * its first sweep (three did, on 2026-08-18). Body-block ids ARE `temp:C:`-
 * shaped, but so is the title's, so the id family cannot tell them apart —
 * hence anchoring on the title TEXT instead.
 */
export function readCanvasBlocks(
  html: string,
  options: { containers?: CanvasContainerSections; lookupIds?: readonly string[] } = {},
): { blocks: ExtractedCanvasBlock[]; unresolvedContainers: boolean } {
  const { containers, lookupIds } = options;
  if (html.length > DEFAULT_HTML_LIMIT)
    throw new SlackApiError("canvases.download", "response_too_large");
  const tags = html.match(/<[^>]*>/g) ?? [];
  if (tags.length > MAX_HTML_TAGS) throw new SlackApiError("canvases.download", "too_many_tags");
  let depth = 0;
  let maxDepth = 0;
  let attributes = 0;
  for (const tag of tags) {
    if (tag.length > MAX_HTML_TAG_LENGTH)
      throw new SlackApiError("canvases.download", "html_tag_too_large");
    attributes += tag.match(/\s+[a-z_:][-a-z0-9_:.]*\s*=/gi)?.length ?? 0;
    if (attributes > MAX_HTML_ATTRIBUTES)
      throw new SlackApiError("canvases.download", "too_many_attributes");
    if (tag.startsWith("</")) depth = Math.max(0, depth - 1);
    else if (
      !/^<\s*(?:!|\?|meta\b|link\b|br\b|hr\b|img\b|input\b)/i.test(tag) &&
      !tag.endsWith("/>")
    ) {
      depth += 1;
      maxDepth = Math.max(maxDepth, depth);
    }
  }
  if (maxDepth > MAX_HTML_DEPTH) throw new SlackApiError("canvases.download", "html_too_deep");

  const blocks: ExtractedCanvasBlock[] = [];
  let extractedText = 0;
  const styleRanges = sectionStyleRanges(html);
  const wanted = lookupIds ? new Set(lookupIds.filter((id) => id.length <= 200)) : null;
  // Container openers are matched alongside id-bearing blocks so they can claim
  // their range first. Slack emits `<table>`, `<blockquote>` and `<hr>` with no
  // id at all while giving every paragraph INSIDE them one, so scanning for ids
  // alone read a table back as a run of loose cell paragraphs — which no
  // table-bearing projection could ever hash-match.
  const startPattern = /<([a-z][a-z0-9:-]*)\b([^>]*)>/gi;
  const ordinals: Record<CanvasContainerKind, number> = {
    table: 0,
    blockquote: 0,
    horizontal_line: 0,
  };
  let coveredUntil = -1;
  for (const startMatch of html.matchAll(startPattern)) {
    const tag = startMatch[1];
    const idMatch = /\bid=(?:"([^"]+)"|'([^']+)')/i.exec(startMatch[2] ?? "");
    const id = idMatch?.[1] ?? idMatch?.[2];
    if (!tag) continue;
    const lowerTag = tag.toLowerCase();
    const containerKind = id ? undefined : CANVAS_CONTAINER_TAGS[lowerTag];
    if (containerKind === undefined) {
      if (
        !/^(?:p|h[1-6]|ul|ol|table|pre|blockquote)$/i.test(tag) ||
        !id ||
        wanted?.has(decodeHtml(id)) === false
      )
        continue;
    } else if (wanted) {
      // A caller narrowing to specific ids is asking about marker paragraphs,
      // never about containers, which have no id to narrow on.
      continue;
    }
    const start = startMatch.index;
    // Slack may attach volatile ids to nested list containers too. Only the
    // outer block is a canvas section; extracting descendants again would
    // duplicate their Markdown inside the enclosing source range.
    if (start < coveredUntil) continue;
    const innerStart = start + startMatch[0].length;
    // `<hr>` is void: it has no inner range and no closing tag to match.
    const element =
      containerKind === "horizontal_line"
        ? { inner: "", end: innerStart }
        : matchingElement(html, tag, innerStart);
    if (!element) continue;
    coveredUntil = element.end;
    const inner = element.inner;
    const text = semanticText(inner);
    extractedText += text.length;
    if (extractedText > MAX_HTML_TEXT)
      throw new SlackApiError("canvases.download", "html_text_too_large");
    if (containerKind !== undefined) {
      const childIds = [...inner.matchAll(/\bid=(?:"([^"]+)"|'([^']+)')/gi)].flatMap((child) => {
        const value = child[1] ?? child[2];
        return value === undefined ? [] : [decodeHtml(value)];
      });
      blocks.push({
        id: "",
        tag: lowerTag,
        start,
        text,
        markdown: containerMarkdown(containerKind, inner),
        container: { kind: containerKind, childIds, ordinal: ordinals[containerKind]++ },
      });
      continue;
    }
    // Unreachable: the container branch above returns for every id-less tag.
    if (id === undefined) continue;
    // Two facts about this block live OUTSIDE the element itself: a list's
    // ordered-ness is on the wrapping `<div data-section-style>` (which carries
    // no id, so it is never a block of its own), and a fenced block is a plain
    // paragraph marked only by Slack's `prettyprint` class.
    // Only a wrapper that actually declares a style overrides the tag. Deriving
    // one unconditionally made every `<ol>` outside such a div — the ordinary
    // HTML spelling other Slack surfaces use — read back as bullets.
    const sectionStyle = /^(?:ul|ol)$/i.test(tag) ? styleAt(styleRanges, start) : undefined;
    const listStyle =
      sectionStyle === undefined ? undefined : listStyleFromSectionStyle(sectionStyle);
    const code =
      tag.toLowerCase() === "p" &&
      /\bclass\s*=\s*(?:"[^"]*\bprettyprint\b[^"]*"|'[^']*\bprettyprint\b[^']*')/i.test(
        startMatch[0],
      );
    blocks.push({
      id: decodeHtml(id),
      tag: tag.toLowerCase(),
      start,
      text,
      markdown: blockMarkdown(tag, inner, { listStyle, code }),
    });
  }
  blocks.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));

  // Give each container the id `canvases.edit` needs. Tables and quotes are
  // matched on the `child_section_ids` the lookup returns, which is exact and
  // does not assume the API lists results in document order; `<hr>` has no
  // children to match on, so it falls back to ordinal — harmless, because every
  // horizontal rule is interchangeable.
  let unresolvedContainers = false;
  const claimed = new Set<string>();
  for (const block of blocks) {
    const container = block.container;
    if (!container) continue;
    const candidates = containers?.[container.kind] ?? [];
    let resolved: string | undefined;
    if (container.kind === "horizontal_line") {
      resolved = candidates[container.ordinal]?.id;
    } else {
      const childSet = new Set(container.childIds);
      resolved = candidates.find(
        (entry) =>
          !claimed.has(entry.id) &&
          (entry.childSectionIds ?? []).some((child) => childSet.has(child)),
      )?.id;
    }
    if (resolved === undefined || claimed.has(resolved)) {
      unresolvedContainers = true;
      continue;
    }
    claimed.add(resolved);
    block.id = resolved;
  }
  return { blocks, unresolvedContainers };
}

/**
 * Debounce check over a work row's timestamps, as ISO strings. The sweeper
 * applies the same rule in SQL through `claimDueBindingWork`.
 */
export function canvasMirrorRefreshDue(
  state: Readonly<{
    dirtySince: string;
    writtenAt: string;
    targetVersion: number;
    nextAttemptAt?: string;
  }>,
  now: number,
  debounceMs = CANVAS_MIRROR_DEBOUNCE_MS,
  maxWaitMs = CANVAS_MIRROR_MAX_WAIT_MS,
): boolean {
  const written = Date.parse(state.writtenAt);
  const dirty = Date.parse(state.dirtySince);
  const next = state.nextAttemptAt ? Date.parse(state.nextAttemptAt) : Number.NaN;
  if (!Number.isNaN(next) && now < next) return false;
  if (Number.isNaN(written) || Number.isNaN(dirty)) return true;
  return now - written >= debounceMs || now - dirty >= maxWaitMs;
}

/**
 * Arm the document's Canvas mirror: a sync request when the document has a
 * non-removed owned binding (see `requestCanvasSync`). Creates no binding. The
 * drain reads the version under the document lock.
 */
export async function markCanvasMirrorDirty(
  db: CanvasDb,
  input: { projectId: string; documentId: string },
): Promise<void> {
  await markCanvasBindingDirty(db, input);
}

/**
 * Arm the bound documents of tasks whose ref lifecycle or task state just
 * changed: documents the tasks own (`taskId`/`sourceTaskId`) or hold an active
 * attachment on. Unbound documents get nothing. Retention and deletion call it
 * before any statement drops ownership or attachment rows.
 */
export async function markCanvasMirrorsForTasksDirty(
  db: CanvasDb,
  taskIds: readonly string[],
): Promise<void> {
  await requestCanvasSyncForTasks(db, taskIds);
}

type CanvasAccessPrincipal = { kind: "channel"; id: string } | { kind: "user"; id: string };

/**
 * One pass's view of a binding: its Slack state row, its entity's Canvas id,
 * the principals its access ledger counts as granted, and its failure code
 * and applied revision. Receipts carry every in-flight Slack call, so the
 * state holds no pending operation.
 */
interface CanvasMirrorState {
  generation: number;
  status: SlackCanvasMirrorStatus;
  refId?: string;
  /** The task whose publish created this lineage; see `publish_task_id`. */
  publishTaskId?: string;
  /** The publishing channel; see `publish_channel_id`. */
  publishChannel?: { teamId: string; channelId: string };
  canvasId?: string;
  /** Granted per the access ledger of this generation, oldest first. */
  grantedPrincipals: CanvasAccessPrincipal[];
  /** Applied document revision: what the canvas shows. */
  mirroredRevisionId?: string;
  title?: string;
  linkPending?: boolean;
  nextProbeAt?: Date;
  reason?: string;
  /**
   * Consecutive non-converging full-document reconciles. It lives in the
   * binding state row, so a work release, which resets the work row's
   * `failure_count`, never refills this budget.
   */
  unreconciledAttempts?: number;
  /**
   * The last content operation and how many times running it in a row failed
   * to change what the canvas reads back.
   *
   * `unreconciledAttempts` bounds only the full-document recover branch; the
   * replace and rename branches need their own budget, or a projection that can
   * never match its own read-back is re-edited about once a second, forever,
   * and the pass never reaches the channel grant that publishes the canvas.
   * `key` is `replace:<semanticHash>` or `rename:<title>`, which is what makes
   * this a budget rather than a counter: an operation that differs from the
   * last one is progress and resets the count.
   */
  contentAttempts?: { key: string; count: number };
  editableConversion?: { phase: SlackCanvasConversionPhase; observationId?: string };
}

interface CanvasWorkFence extends BindingWorkFence {
  releasedExternalBlock: boolean;
}
async function releaseBindingWork(
  db: CanvasDb,
  fence: CanvasWorkFence,
  opts: Parameters<typeof releaseBindingWorkStorage>[2] = {},
) {
  const released = await releaseBindingWorkStorage(db, fence, {
    ...opts,
    observeExternalBlock: true,
  });
  fence.releasedExternalBlock ||= released.externalBlocked;
  return released.result;
}
async function deleteBindingWork(db: CanvasDb, fence: CanvasWorkFence) {
  const released = await deleteBindingWorkStorage(db, fence, { observeExternalBlock: true });
  fence.releasedExternalBlock ||= released.externalBlocked;
  return released.result;
}
async function releaseFailedBindingWork(
  db: CanvasDb,
  fence: CanvasWorkFence,
  input: Parameters<typeof releaseFailedBindingWorkStorage>[2],
) {
  const released = await releaseFailedBindingWorkStorage(db, fence, input, {
    observeExternalBlock: true,
  });
  fence.releasedExternalBlock ||= released.externalBlocked;
  return released.result;
}

/** The claimed work row and the binding it belongs to. */
interface MirrorPass {
  db: AppDb;
  projectId: string;
  binding: DocumentBindingRow;
  fence: CanvasWorkFence;
  work: BindingWorkRow;
  deps: CanvasMirrorDeps;
}

/**
 * The pass's source (document version, destination, integration, main
 * conversation, access principal, or the project's deletion state) changed
 * after the pass loaded it. The fence throws before any Slack write, so
 * nothing needs repair: the sweep releases the work for a prompt retry
 * without counting a failure.
 */
export class CanvasMirrorSourceChangedError extends Error {
  constructor() {
    super("canvas mirror source changed");
    this.name = "CanvasMirrorSourceChangedError";
  }
}

function leaseLost(): Error {
  return new Error("canvas mirror lease lost");
}

function passNow(pass: Pick<MirrorPass, "deps">): Date {
  return pass.deps.now?.() ?? new Date();
}

function reprobeAt(pass: Pick<MirrorPass, "deps">): Date {
  return new Date(passNow(pass).getTime() + CAPABILITY_REPROBE_MS);
}

function principalOf(kind: IntegrationAccessPrincipalKind, id: string): CanvasAccessPrincipal {
  return kind === "channel" ? { kind: "channel", id } : { kind: "user", id };
}

function samePrincipal(
  left: CanvasAccessPrincipal | undefined,
  right: CanvasAccessPrincipal | undefined,
): boolean {
  return left?.kind === right?.kind && left?.id === right?.id;
}

function hasPrincipal(
  list: readonly CanvasAccessPrincipal[],
  principal: CanvasAccessPrincipal,
): boolean {
  return list.some((entry) => samePrincipal(entry, principal));
}

/** Deduplicated, ordered by kind then id: the order access calls run in. */
function sortedPrincipals(list: readonly CanvasAccessPrincipal[]): CanvasAccessPrincipal[] {
  const unique = new Map<string, CanvasAccessPrincipal>();
  for (const principal of list) unique.set(`${principal.kind}:${principal.id}`, principal);
  return [...unique.values()].sort((a, b) =>
    a.kind === b.kind ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.kind < b.kind ? -1 : 1,
  );
}

function principalRequest(
  principal: CanvasAccessPrincipal,
): { channel_ids: [string] } | { user_ids: [string] } {
  return principal.kind === "channel"
    ? { channel_ids: [principal.id] }
    : { user_ids: [principal.id] };
}

async function loadMirrorState(pass: MirrorPass): Promise<CanvasMirrorState> {
  const { db, projectId, binding } = pass;
  const row = await ensureCanvasBindingState(db, { projectId, bindingId: binding.id });
  if (!row) throw new Error("canvas binding state missing");
  const [entity] = binding.integrationEntityId
    ? await db
        .select({ externalId: integrationEntities.externalId })
        .from(integrationEntities)
        .where(eq(integrationEntities.id, binding.integrationEntityId))
        .limit(1)
    : [];
  const canvasId = entity?.externalId ?? row.orphanCanvasId ?? undefined;
  const granted = await readGrantedPrincipals(db, {
    projectId,
    bindingId: binding.id,
    generation: row.generation,
  });
  return {
    generation: row.generation,
    status: row.mirrorStatus,
    ...(row.refId === null ? {} : { refId: row.refId }),
    ...(row.publishTaskId === null ? {} : { publishTaskId: row.publishTaskId }),
    ...(row.publishChannelId === null || row.publishTeamId === null
      ? {}
      : { publishChannel: { teamId: row.publishTeamId, channelId: row.publishChannelId } }),
    ...(canvasId ? { canvasId } : {}),
    grantedPrincipals: granted.map((principal) => principalOf(principal.kind, principal.id)),
    ...(binding.appliedDocumentRevisionId
      ? { mirroredRevisionId: binding.appliedDocumentRevisionId }
      : {}),
    ...(row.title === null ? {} : { title: row.title }),
    ...(row.linkPending ? { linkPending: true } : {}),
    ...(row.nextProbeAt ? { nextProbeAt: row.nextProbeAt } : {}),
    ...(binding.failureCode ? { reason: binding.failureCode } : {}),
    unreconciledAttempts: row.unreconciledAttempts,
    ...(row.contentAttemptsKey !== null
      ? { contentAttempts: { key: row.contentAttemptsKey, count: row.contentAttemptsCount ?? 0 } }
      : {}),
    ...(row.conversionPhase
      ? {
          editableConversion: {
            phase: row.conversionPhase,
            ...(row.conversionObservationId ? { observationId: row.conversionObservationId } : {}),
          },
        }
      : {}),
  };
}

function statePatch(state: CanvasMirrorState): CanvasBindingStatePatch {
  return {
    mirrorStatus: state.status,
    refId: state.refId ?? null,
    title: state.title ?? null,
    linkPending: state.linkPending === true,
    nextProbeAt: state.nextProbeAt ?? null,
    conversionPhase: state.editableConversion?.phase ?? null,
    conversionObservationId: state.editableConversion?.observationId ?? null,
    unreconciledAttempts: state.unreconciledAttempts ?? 0,
    contentAttemptsKey: state.contentAttempts?.key ?? null,
    contentAttemptsCount: state.contentAttempts?.count ?? null,
  };
}

/**
 * Write the state row, and the binding's failure code and applied revision,
 * under the work lease. False when the lease is lost. The Canvas id, grants
 * and generation change only through receipts and new bindings.
 */
async function writeMirrorState(pass: MirrorPass, state: CanvasMirrorState): Promise<boolean> {
  const { projectId, binding } = pass;
  const failureCode = state.reason ?? null;
  const applied = binding.documentId === null ? null : (state.mirroredRevisionId ?? null);
  const patch = statePatch(state);
  const written = await pass.db.transaction(async (tx) => {
    if (!(await lockBindingWorkLease(tx, pass.fence))) return false;
    const [before] = await tx
      .select({
        mirrorStatus: slackCanvasBindingState.mirrorStatus,
        linkPending: slackCanvasBindingState.linkPending,
        conversionPhase: slackCanvasBindingState.conversionPhase,
      })
      .from(slackCanvasBindingState)
      .where(
        and(
          eq(slackCanvasBindingState.bindingId, binding.id),
          eq(slackCanvasBindingState.projectId, projectId),
        ),
      )
      .limit(1);
    await writeCanvasBindingState(tx, pass.fence, { projectId, bindingId: binding.id }, patch);
    if (binding.failureCode !== failureCode)
      await setBindingFailureCode(tx, { projectId, bindingId: binding.id, failureCode });
    if (binding.documentId !== null && binding.appliedDocumentRevisionId !== applied)
      await setBindingRevisions(tx, {
        projectId,
        bindingId: binding.id,
        appliedDocumentRevisionId: applied,
      });
    // Publish status reads these fields. Conversion phase covers the move to
    // live, which `promoteBindingLive` writes outside this lease transaction.
    if (
      binding.documentId !== null &&
      (before?.mirrorStatus !== patch.mirrorStatus ||
        before?.linkPending !== patch.linkPending ||
        before?.conversionPhase !== patch.conversionPhase ||
        binding.failureCode !== failureCode ||
        binding.appliedDocumentRevisionId !== applied)
    )
      await bumpPublishedResultCardsForDocument(tx, binding.documentId);
    return true;
  });
  if (written) pass.binding = { ...binding, failureCode, appliedDocumentRevisionId: applied };
  return written;
}

/** Bump the cards that published the pass binding's document, last in the lease transaction. */
async function bumpBindingDocumentCards(tx: DbTx, pass: MirrorPass): Promise<void> {
  if (pass.binding.documentId !== null)
    await bumpPublishedResultCardsForDocument(tx, pass.binding.documentId);
}

async function releasePass(
  pass: MirrorPass,
  opts: { clearVersion?: number; nextAttemptAt?: Date } = {},
): Promise<void> {
  await releaseBindingWork(pass.db, pass.fence, {
    ...(opts.clearVersion === undefined
      ? {}
      : { clear: { writtenAt: pass.work.writtenAt, version: opts.clearVersion } }),
    ...(opts.nextAttemptAt ? { nextAttemptAt: opts.nextAttemptAt } : {}),
  });
}

/** Frozen receipt target of the binding's next Canvas call. */
function opTarget(pass: MirrorPass, state: CanvasMirrorState): SystemOpTarget {
  const b = pass.binding;
  if (!b.accountIntegrationId || !b.projectIntegrationId || !b.providerScopeId)
    throw new Error("canvas binding has no provider scope");
  const external = state.canvasId !== undefined && b.integrationEntityId !== null;
  return {
    accountId: b.accountId,
    projectId: b.projectId,
    bindingId: b.id,
    generation: state.generation,
    accountIntegrationId: b.accountIntegrationId,
    projectIntegrationId: b.projectIntegrationId,
    providerScopeId: b.providerScopeId,
    integrationEntityId: b.integrationEntityId,
    target: external ? (state.canvasId ?? b.id) : b.id,
    targetKind: external ? "external" : "binding",
    lifecycleRevision: b.lifecycleRevision,
    projectBindingRevision: b.projectBindingRevision,
  };
}

/**
 * A Slack call with its fences. `dispatch` commits the step's
 * `dispatch_unknown` after the fences hold and before the call.
 */
type SlackWrite = <T>(
  call: () => Promise<T>,
  dispatch?: (tx?: DbTx, canvasTaskIds?: readonly string[]) => Promise<void>,
) => Promise<T>;

/** Calls for a pass with a source: lease and source fences. Without one: the lease. */
function slackWriter(pass: MirrorPass, ctx: MirrorContext | null): SlackWrite {
  return async <T>(
    call: () => Promise<T>,
    dispatch?: (tx?: DbTx, canvasTaskIds?: readonly string[]) => Promise<void>,
  ): Promise<T> => {
    if (ctx) return fencedSlackWrite(pass, ctx, call, dispatch);
    if (
      !(await renewDueRowLease(
        pass.db,
        canvasBindingWorkLeaseColumns,
        pass.work.id,
        pass.fence.token,
        CANVAS_JOB_LEASE_MS,
      ))
    )
      throw leaseLost();
    if (dispatch) await dispatch();
    return call();
  };
}

/**
 * Commit `dispatch_unknown` for a `ready` step. With `deletionFence`, the
 * Canvas owner prefix precedes installation, binding, and project SHARE
 * fences, so a create is either dispatched before project deletion starts,
 * and then refuses it, or not at all.
 */
async function dispatchOp(
  pass: MirrorPass,
  op: SystemOp,
  providerTargetId: string | null,
  opts: { deletionFence?: true } = {},
  prepared?: { tx: DbTx; canvasTaskIds: readonly string[] },
): Promise<SystemOp> {
  if (prepared) {
    if (
      !(await lockBindingWorkLease(prepared.tx, pass.fence, {
        ...opts,
        canvasTaskIds: prepared.canvasTaskIds,
      }))
    )
      throw leaseLost();
    if (op.receipt.accessIntent === "grant")
      await lockNormalWorkProjects(prepared.tx, [pass.projectId]);
    const dispatched = await dispatchSystemOp(prepared.tx, pass.fence, {
      op,
      providerTargetId,
      providerPayload: op.receipt.preparedPayload ?? null,
      maxCallMs: SLACK_PROVIDER_CALL_MAX_MS,
    });
    if (!dispatched.ownsDispatch) throw new Error("canvas mirror step already dispatched");
    return dispatched.op;
  }
  return withCanvasAccessState(
    pass.db,
    pass.binding,
    providerTargetId,
    async (tx, state) => {
      if (op.status === "dispatch_unknown")
        return leaseSystemOpRecovery(
          tx,
          pass.fence,
          await joinSystemOp(tx, pass.fence, op),
          SLACK_PROVIDER_CALL_MAX_MS,
        );
      if (
        op.receipt.accessIntent === "grant" ||
        (op.receipt.operation !== "delete" && !op.receipt.accessKey)
      )
        await lockNormalWorkProjects(tx, [
          pass.projectId,
          ...state.entitlements.authorities.map((authority) => authority.installation.projectId),
        ]);
      const dispatched = await dispatchSystemOp(tx, pass.fence, {
        op,
        providerTargetId,
        providerPayload: op.receipt.preparedPayload ?? null,
        maxCallMs: SLACK_PROVIDER_CALL_MAX_MS,
      });
      if (!dispatched.ownsDispatch) throw new Error("canvas mirror step already dispatched");
      return dispatched.op;
    },
    {
      workFence: pass.fence,
      additionalAuthorityFences: [canvasDispatchCredentialFence(pass.binding)],
      ...(opts.deletionFence ? { allocationFence: true } : {}),
    },
  );
}

type CanvasContentOperation = "create" | "replace" | "rename" | "delete";

const PROVIDER_OPERATION: Record<CanvasContentOperation, string> = {
  create: "canvases.create",
  replace: "canvases.edit",
  rename: "canvases.edit",
  delete: "canvases.delete",
};

/**
 * Allocate a Canvas op, or join the open one. A joined `ready` op of the same
 * operation and payload is reused, and so is any open delete for a delete. An
 * open delete blocks every other operation. Any other open op is superseded
 * first: the recovery table settled `dispatch_unknown` content ops earlier in
 * the pass.
 */
async function allocateContentOp(
  pass: MirrorPass,
  state: CanvasMirrorState,
  operation: CanvasContentOperation,
  payload: JsonObject,
): Promise<SystemOp> {
  return pass.db.transaction(async (tx) => {
    const allocate = () =>
      allocateSystemOp(tx, pass.fence, {
        target: opTarget(pass, state),
        operation,
        providerOperation: PROVIDER_OPERATION[operation],
        payload,
      });
    const first = await allocate();
    if (!first.joined) return first.op;
    const joined = first.op;
    if (joined.receipt.operation === "delete") {
      if (operation === "delete") return joined;
      throw new Error("canvas mirror delete pending");
    }
    if (
      joined.receipt.operation === operation &&
      joined.status === "ready" &&
      JSON.stringify(joined.receipt.preparedPayload) === JSON.stringify(payload)
    )
      return joined;
    if (!(await supersedeSystemOp(tx, pass.fence, joined)))
      throw new Error("canvas mirror step changed");
    const next = await allocate();
    if (next.joined) throw new Error("canvas mirror step changed");
    return next.op;
  });
}

function confirmOp(pass: MirrorPass, op: SystemOp, identity: string): Promise<SystemOp> {
  const confirm = (tx: DbTx) =>
    confirmSystemOp(tx, pass.fence, { op, confirmedProviderIdentity: identity });
  return op.receipt.accessKey
    ? withCanvasAccessState(pass.db, pass.binding, identity, confirm, { workFence: pass.fence })
    : pass.db.transaction(confirm);
}

async function supersedeOp(pass: MirrorPass, op: SystemOp): Promise<void> {
  await pass.db.transaction((tx) => supersedeSystemOp(tx, pass.fence, op));
}

/**
 * Run a content op's Slack call. A `ready` step is dispatched inside the
 * fences. A definitive Slack refusal supersedes the step, since nothing
 * landed; an ambiguous one leaves it `dispatch_unknown` for recovery.
 */
async function writeContentOp<T>(
  pass: MirrorPass,
  ctx: MirrorContext,
  write: SlackWrite,
  op: SystemOp,
  providerTargetId: string | null,
  call: (attempt: SlackAttemptOptions) => Promise<T>,
  opts: { deletionFence?: true } = {},
): Promise<{ op: SystemOp; result: T }> {
  let current = op;
  const physical = { started: false };
  try {
    const result = await write(
      async () => {
        if (!current.dispatchLease) throw new Error("provider_dispatch_lease_missing");
        const attempt = await canvasProviderAttempt(
          pass.db,
          pass.binding,
          providerTargetId,
          current.dispatchLease,
        );
        const dispatch = attempt.dispatch;
        if (!dispatch) throw new Error("provider_dispatch_boundary_missing");
        return call({
          ...attempt,
          dispatch: (send) =>
            dispatch(() => {
              physical.started = true;
              return send();
            }),
        });
      },
      async () => {
        await withCanvasContentDispatch(
          pass.db,
          pass.binding,
          providerTargetId,
          async (tx, state) => {
            await assertSourceFence(tx, ctx);
            if (current.status === "ready")
              current = await dispatchOp(
                pass,
                current,
                providerTargetId,
                {},
                {
                  tx,
                  canvasTaskIds: state.entitlements.taskIds,
                },
              );
            else
              current = await leaseSystemOpRecovery(
                tx,
                pass.fence,
                current,
                SLACK_PROVIDER_CALL_MAX_MS,
              );
          },
          {
            workFence: pass.fence,
            additionalTaskIds: contextCanvasTasks(ctx),
            additionalAuthorityFences: [
              slackCanvasInstallationFence({
                accountId: ctx.integration.accountId,
                projectId: pass.projectId,
                accountIntegrationId: ctx.integration.accountIntegrationId,
                projectIntegrationId: ctx.integration.id,
                externalWorkspaceId: ctx.integration.externalWorkspaceId,
                lifecycleRevision: ctx.integration.lifecycleRevision,
                accessRevision: ctx.integration.accessRevision,
                bindingRevision: ctx.integration.bindingRevision,
              }),
              ...(opts.deletionFence
                ? [
                    {
                      identity: {
                        authorityKind: SLACK_AUTHORITY,
                        lockOwner: ctx.integration.accountIntegrationId,
                        projectId: pass.projectId,
                      },
                      acquire: (tx: DbTx) => lockBindingAllocationDeletionFence(tx, pass.binding),
                    },
                  ]
                : []),
            ],
          },
        );
      },
    );
    return { op: current, result };
  } catch (error) {
    if (!physical.started && op.status === "ready" && current.status === "dispatch_unknown") {
      await pass.db.transaction((tx) => restoreUnsentSystemOp(tx, pass.fence, current));
      throw error;
    }
    if (
      current.status === "dispatch_unknown" &&
      error instanceof SlackApiError &&
      !isAmbiguous(error)
    )
      await supersedeOp(pass, current);
    throw error;
  }
}

/** Open non-access ops of the binding's generation. */
async function openContentOps(
  db: CanvasDb,
  pass: MirrorPass,
  state: CanvasMirrorState,
): Promise<SystemOp[]> {
  const ops = await readSystemOps(db, {
    projectId: pass.projectId,
    bindingId: pass.binding.id,
    generation: state.generation,
  });
  return ops.filter(isOpenSystemOp);
}

async function hasUnknownCreate(pass: MirrorPass, state: CanvasMirrorState): Promise<boolean> {
  return (await openContentOps(pass.db, pass, state)).some(
    (op) => op.receipt.operation === "create" && op.status === "dispatch_unknown",
  );
}

/** Supersede open create, replace and rename ops. Access ops and deletes stay. */
async function supersedeOpenContentOps(
  tx: DbTx,
  pass: MirrorPass,
  state: CanvasMirrorState,
): Promise<void> {
  for (const op of await openContentOps(tx, pass, state)) {
    if (op.receipt.operation === "delete") continue;
    const joined = await joinSystemOp(tx, pass.fence, op);
    await supersedeSystemOp(tx, pass.fence, joined);
  }
}

function payloadString(payload: JsonValue | null, key: string): string | undefined {
  if (payload === null || !isJsonObject(payload)) return undefined;
  const value = payload[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * Recovery for replace and rename steps left `dispatch_unknown`: the snapshot
 * decides. A read-back matching the step's payload confirms it, anything else
 * supersedes it. Neither touches the attempt budgets.
 */
async function settleUnknownContentOps(
  pass: MirrorPass,
  state: CanvasMirrorState,
  remote: RemoteSnapshot,
): Promise<void> {
  const canvasId = state.canvasId;
  if (!canvasId) return;
  for (const op of await openContentOps(pass.db, pass, state)) {
    if (op.status !== "dispatch_unknown") continue;
    const operation = op.receipt.operation;
    if (operation !== "replace" && operation !== "rename") continue;
    const desiredHash = payloadString(op.receipt.preparedPayload, "desiredHash");
    const landed =
      operation === "replace"
        ? desiredHash === remote.bodyHash
        : payloadString(op.receipt.preparedPayload, "title") === remote.title;
    await pass.db.transaction(async (tx) => {
      const joined = await joinSystemOp(tx, pass.fence, op);
      if (landed)
        await confirmSystemOp(tx, pass.fence, { op: joined, confirmedProviderIdentity: canvasId });
      else await supersedeSystemOp(tx, pass.fence, joined);
    });
  }
}

async function wakePhysicalAccessOwners(db: AppDb, operations: readonly SystemOp[]): Promise<void> {
  const owners = new Map<string, Set<string>>();
  for (const op of operations) {
    if (!op.receipt.documentBindingId) continue;
    const ids = owners.get(op.receipt.projectId) ?? new Set<string>();
    ids.add(op.receipt.documentBindingId);
    owners.set(op.receipt.projectId, ids);
  }
  for (const [projectId, ids] of owners) {
    for (const workKind of ["cleanup", "reconcile"] as const)
      await wakeBindingWork(db, { projectId, bindingIds: [...ids].sort(), workKind });
  }
}

async function hasActiveOtherAccessClaim(
  tx: DbTx,
  op: SystemOp,
  unknown: readonly SystemOp[],
): Promise<boolean> {
  const stepIds = unknown.flatMap((other) =>
    other.receipt.id !== op.receipt.id && other.step ? [other.step.id] : [],
  );
  if (!stepIds.length) return false;
  const [active] = await tx
    .select({ id: integrationActionReceiptSteps.id })
    .from(integrationActionReceiptSteps)
    .where(
      and(
        inArray(integrationActionReceiptSteps.id, stepIds),
        eq(integrationActionReceiptSteps.state, "dispatch_unknown"),
        sql`${integrationActionReceiptSteps.dispatchClaimExpiresAt} > CURRENT_TIMESTAMP`,
      ),
    )
    .limit(1);
  return !!active;
}

/** Every actual access call, including unknown recovery, uses the physical prefix. */
async function preparePhysicalAccessOp(
  pass: MirrorPass,
  state: CanvasMirrorState,
  principal: CanvasAccessPrincipal,
  intent: "grant" | "revoke",
  original: SystemOp,
  prepared?: { tx: DbTx; canvasTaskIds: readonly string[] },
): Promise<SystemOp> {
  const canvasId = state.canvasId;
  if (!canvasId) throw new Error("canvas id missing for access change");
  const prepare = async (tx: DbTx, canvasTaskIds: readonly string[]) => {
    let op = await joinSystemOp(tx, pass.fence, original);
    if (op.status !== "ready" && op.status !== "dispatch_unknown") throw new AccessCallSkipped();
    const inventory = await readCanvasAccessInventory(tx, pass.binding, canvasId);
    const unknown = inventory.operations
      .filter(
        (other) => sameCanvasPhysicalPrincipal(op, other) && other.status === "dispatch_unknown",
      )
      .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id));
    if (op.status === "dispatch_unknown") {
      // Legacy overlap settles exact original receipts in a deterministic order.
      // Their immutable witnesses remain unchanged; no new effect may overtake them.
      if (
        unknown[0]?.receipt.id !== op.receipt.id ||
        (await hasActiveOtherAccessClaim(tx, op, unknown))
      )
        throw new AccessCallSkipped(unknown);
      return leaseSystemOpRecovery(tx, pass.fence, op, SLACK_PROVIDER_CALL_MAX_MS);
    }
    if (unknown.length) throw new AccessCallSkipped(unknown);
    if (!canvasAccessWitnessMatches(op, inventory.operations)) {
      // Only this lease's definitely-unsent intent can change identity.
      if (!(await supersedeSystemOp(tx, pass.fence, op))) throw new AccessCallSkipped();
      const target = {
        ...opTarget(pass, state),
        target: canvasId,
        targetKind: "external" as const,
      };
      const allocated = await allocateAccessOp(tx, pass.fence, {
        target,
        principal,
        intent,
        providerOperation: op.receipt.providerOperation,
        payload: op.receipt.preparedPayload ?? null,
        settledOppositeEffect: canvasAccessOppositeWitness(op, inventory.operations),
      });
      op = allocated.op;
      if (allocated.joined || op.status !== "ready") throw new AccessCallSkipped();
    }
    return dispatchOp(pass, op, canvasId, {}, { tx, canvasTaskIds });
  };
  return prepared
    ? prepare(prepared.tx, prepared.canvasTaskIds)
    : withCanvasAccessState(
        pass.db,
        pass.binding,
        canvasId,
        (tx, current) => prepare(tx, current.entitlements.taskIds),
        { workFence: pass.fence, allocationFence: true },
      );
}

interface AccessOpResult {
  gone?: SlackApiError;
  skipped?: true;
  /** This invocation started the physical call and confirmed its exact receipt and step. */
  confirmedWrite?: SystemOp;
}

/**
 * One access call through the ledger. An open op of the principal is joined:
 * a `ready` one is dispatched, a `dispatch_unknown` one is sent again. A grant
 * that finds an open revoke of the same principal completes the revoke first.
 * A revoke that finds a `ready` grant supersedes it, since nothing was sent,
 * and one that finds a `dispatch_unknown` grant settles it first
 * (`settleUnknownGrant`).
 * Revoke: ok or a gone Canvas confirms; any other error leaves the step
 * `dispatch_unknown`, so the principal stays granted. Grant: ok confirms; a
 * `grantRefused` answer supersedes, and any other error leaves the step
 * `dispatch_unknown` for the same receipt to be sent again. `gone` carries
 * the Slack error of a revoke that confirmed on a deleted Canvas. `skipped`: the access fence refused the
 * call, so nothing was sent, and a step still `ready` is superseded.
 */
async function runAccessOp(
  pass: MirrorPass,
  state: CanvasMirrorState,
  principal: CanvasAccessPrincipal,
  intent: "grant" | "revoke",
  client: SlackClient,
  write: SlackWrite,
  conversionGuard?: CanvasProviderAttemptGuard,
): Promise<AccessOpResult> {
  const canvasId = state.canvasId;
  if (!canvasId) throw new Error("canvas id missing for access change");
  const request = principalRequest(principal);
  const payload: JsonObject =
    intent === "grant"
      ? { canvas_id: canvasId, access_level: "write", ...request }
      : { canvas_id: canvasId, ...request };
  const allocated = await withCanvasAccessState(
    pass.db,
    pass.binding,
    canvasId,
    async (tx, current): Promise<{ op: SystemOp; blocked: boolean } | { pending: SystemOp[] }> => {
      const target = {
        ...opTarget(pass, state),
        target: canvasId,
        targetKind: "external" as const,
      };
      const ownUnknown = current.inventory.operations.find(
        (entry) =>
          entry.status === "dispatch_unknown" &&
          entry.receipt.documentBindingId === pass.binding.id &&
          entry.receipt.accessGeneration === state.generation &&
          entry.receipt.principalKind === principal.kind &&
          entry.receipt.principalId === principal.id,
      );
      if (!ownUnknown) {
        const pending = current.inventory.operations.filter(
          (entry) =>
            entry.status === "dispatch_unknown" &&
            sameCanvasPhysicalPrincipal(
              {
                receipt: {
                  ...target,
                  principalKind: principal.kind,
                  principalId: principal.id,
                  accessIntent: intent,
                },
              },
              entry,
            ),
        );
        if (pending.length) return { pending };
      }
      if (ownUnknown) {
        const unknown = current.inventory.operations
          .filter(
            (entry) =>
              entry.status === "dispatch_unknown" && sameCanvasPhysicalPrincipal(ownUnknown, entry),
          )
          .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id));
        // A non-selected recovery must not renew a claim that keeps the selected owner waiting.
        if (
          unknown[0]?.receipt.id !== ownUnknown.receipt.id ||
          (await hasActiveOtherAccessClaim(tx, ownUnknown, unknown))
        )
          return { pending: unknown };
      }
      const allocate = () =>
        allocateAccessOp(tx, pass.fence, {
          target,
          settledOppositeEffect: canvasAccessOppositeWitness(
            {
              receipt: {
                ...target,
                principalKind: principal.kind,
                principalId: principal.id,
                accessIntent: intent,
              },
            },
            current.inventory.operations,
          ),
          principal,
          intent,
          providerOperation: intent === "grant" ? "canvases.access.set" : "canvases.access.delete",
          payload,
        });
      const first = await allocate();
      if (!first.joined || first.op.receipt.accessIntent === intent)
        return { op: first.op, blocked: false };
      // An open revoke of the principal settles before a grant, and a grant
      // that may have been sent settles before a revoke.
      if (intent === "grant" || first.op.status === "dispatch_unknown")
        return { op: first.op, blocked: true };
      if (!(await supersedeSystemOp(tx, pass.fence, first.op)))
        throw new Error("canvas mirror step changed");
      return { op: (await allocate()).op, blocked: false };
    },
    { workFence: pass.fence, allocationFence: true },
  );
  if ("pending" in allocated) {
    await wakePhysicalAccessOwners(pass.db, allocated.pending);
    return { skipped: true };
  }
  if (allocated.blocked && intent === "revoke") {
    const settled = await settleUnknownGrant(pass, state, principal, allocated.op, client, write);
    if (settled.gone || settled.skipped) return settled;
    if (!settled.granted) return {};
    return runAccessOp(pass, state, principal, intent, client, write, conversionGuard);
  }
  if (allocated.blocked) {
    const revoked = await runAccessOp(
      pass,
      state,
      principal,
      "revoke",
      client,
      write,
      conversionGuard,
    );
    if (revoked.gone || revoked.skipped) return revoked;
    return runAccessOp(pass, state, principal, intent, client, write, conversionGuard);
  }
  let op = allocated.op;
  const sent: { op?: SystemOp } = {};
  try {
    await write(
      async () => {
        if (!op.dispatchLease) throw new Error("provider_dispatch_lease_missing");
        const attempt = await canvasProviderAttempt(
          pass.db,
          pass.binding,
          canvasId,
          op.dispatchLease,
          intent === "grant" && conversionGuard
            ? {
                ...conversionGuard,
                async assert(tx, current) {
                  await conversionGuard.assert(tx, current);
                  const desired = current.entitlements.desired;
                  if (
                    !hasPrincipal(desired, principal) ||
                    current.inventory.outstanding.some((entry) => !hasPrincipal(desired, entry)) ||
                    current.inventory.readyGrants.some(
                      (entry) =>
                        !desired.some(
                          (p) =>
                            p.kind === entry.receipt.principalKind &&
                            p.id === entry.receipt.principalId,
                        ),
                    )
                  )
                    throw sourceChanged();
                },
              }
            : undefined,
        );
        const dispatch = attempt.dispatch;
        if (!dispatch) throw new Error("provider_dispatch_attempt_missing");
        const witnessedAttempt: SlackAttemptOptions = {
          ...attempt,
          dispatch<T>(send: () => Promise<T>): Promise<T> {
            return dispatch(() => {
              sent.op = op;
              return send();
            });
          },
        };
        return intent === "grant"
          ? client.canvasesAccessSet(
              { canvas_id: canvasId, access_level: "write", ...request },
              witnessedAttempt,
            )
          : client.canvasesAccessDelete({ canvas_id: canvasId, ...request }, witnessedAttempt);
      },
      async (tx, canvasTaskIds) => {
        op = await preparePhysicalAccessOp(
          pass,
          state,
          principal,
          intent,
          op,
          tx && canvasTaskIds ? { tx, canvasTaskIds } : undefined,
        );
      },
    );
  } catch (error) {
    if (!sent.op && allocated.op.status === "ready" && op.status === "dispatch_unknown") {
      op = await pass.db.transaction((tx) => restoreUnsentSystemOp(tx, pass.fence, op));
    }
    if (error instanceof AccessCallSkipped) {
      if (op.status === "ready") await supersedeOp(pass, op);
      await wakePhysicalAccessOwners(pass.db, error.operations);
      return { skipped: true };
    }
    if (op.status !== "dispatch_unknown" || !(error instanceof Error)) throw error;
    if (intent === "revoke" && isCanvasGone(error)) {
      await confirmOp(pass, op, canvasId);
      return { gone: error };
    }
    if (intent === "grant" && grantRefused(error)) await supersedeOp(pass, op);
    throw error;
  }
  const sentOp = sent.op;
  if (conversionGuard && intent === "grant" && !sentOp) throw sourceChanged();
  // Persist a known outcome before the caller revalidates conversion source authority.
  const confirmed = await confirmOp(pass, op, canvasId);
  return sentOp?.step &&
    confirmed.step &&
    sentOp.receipt.id === confirmed.receipt.id &&
    sentOp.step.id === confirmed.step.id
    ? { confirmedWrite: confirmed }
    : {};
}

/**
 * Slack codes for a `canvases.access.set` it evaluated and refused, where the
 * Canvas, the principal or the request itself rules access out. Only these
 * prove an earlier send of the same grant did not leave access behind.
 */
const GRANT_REFUSED_CODES = new Set([
  "canvas_deleted",
  "canvas_not_found",
  "channel_not_found",
  "user_not_found",
  "invalid_arguments",
  "not_in_channel",
  "is_archived",
]);

/**
 * Whether a grant was refused for good: a `GRANT_REFUSED_CODES` answer. Every
 * other failure counts as ambiguous, including `rate_limited`, `ratelimited`,
 * `malformed_response`, `provider_rejected`, auth and capability codes, since
 * the client may have retried a send that timed out, and an earlier send of
 * the same receipt may have landed. Such a grant stays `dispatch_unknown`.
 */
function grantRefused(error: Error): error is SlackApiError {
  return error instanceof SlackApiError && GRANT_REFUSED_CODES.has(error.code);
}

/**
 * Settle a `dispatch_unknown` grant before a revoke of the same principal, so
 * a grant can never land after a revoke the ledger treats as final. The grant
 * is sent again on its own receipt step under the revoke's writer. Ok confirms
 * it. A definitive refusal supersedes it; `granted` then says whether an
 * earlier confirmed grant still needs the revoke, and a gone Canvas with none
 * returns `gone`. Any other error (`grantRefused` false) leaves it
 * `dispatch_unknown` and throws, so no revoke is sent.
 */
async function settleUnknownGrant(
  pass: MirrorPass,
  state: CanvasMirrorState,
  principal: CanvasAccessPrincipal,
  grant: SystemOp,
  client: SlackClient,
  write: SlackWrite,
): Promise<{ gone?: SlackApiError; skipped?: true; granted?: boolean }> {
  const canvasId = state.canvasId;
  if (!canvasId) throw new Error("canvas id missing for access change");
  try {
    await write(
      async () => {
        if (!grant.dispatchLease) throw new Error("provider_dispatch_lease_missing");
        return client.canvasesAccessSet(
          {
            canvas_id: canvasId,
            access_level: "write",
            ...principalRequest(principal),
          },
          await canvasProviderAttempt(pass.db, pass.binding, canvasId, grant.dispatchLease),
        );
      },
      async (tx, canvasTaskIds) => {
        grant = await preparePhysicalAccessOp(
          pass,
          state,
          principal,
          "grant",
          grant,
          tx && canvasTaskIds ? { tx, canvasTaskIds } : undefined,
        );
      },
    );
  } catch (error) {
    if (error instanceof AccessCallSkipped) {
      await wakePhysicalAccessOwners(pass.db, error.operations);
      return { skipped: true };
    }
    if (!(error instanceof Error) || !grantRefused(error)) throw error;
    await supersedeOp(pass, grant);
    const inventory = await readCanvasAccessInventory(pass.db, pass.binding, canvasId);
    const granted = inventory.outstanding.some((entry) => samePrincipal(entry, principal));
    if (isCanvasGone(error) && !granted) return { gone: error };
    return { granted };
  }
  await confirmOp(pass, grant, canvasId);
  return { granted: true };
}

/**
 * Delete the Canvas through a delete op. Ok or a gone Canvas confirms the op
 * and terminalizes the binding and its entity in one transaction. Any other
 * error leaves the step `dispatch_unknown` for the next pass to send again.
 */
async function deleteCanvasOp(
  pass: MirrorPass,
  state: CanvasMirrorState,
  client: SlackClient,
  write: SlackWrite,
): Promise<void> {
  const canvasId = state.canvasId;
  if (!canvasId) return;
  let op = await allocateContentOp(pass, state, "delete", { canvas_id: canvasId });
  try {
    await write(
      async () => {
        if (!op.dispatchLease) throw new Error("provider_dispatch_lease_missing");
        return client.canvasesDelete(
          { canvas_id: canvasId },
          await canvasProviderAttempt(pass.db, pass.binding, canvasId, op.dispatchLease),
        );
      },
      async () => {
        op = await dispatchOp(pass, op, canvasId);
      },
    );
  } catch (error) {
    if (!(error instanceof Error) || !isCanvasGone(error)) throw error;
  }
  await pass.db.transaction(async (tx) => {
    await confirmSystemOp(tx, pass.fence, { op, confirmedProviderIdentity: canvasId });
    if (
      !(await terminalizeBinding(tx, {
        projectId: pass.projectId,
        bindingId: pass.binding.id,
        externalId: canvasId,
      }))
    )
      await removeBinding(tx, { projectId: pass.projectId, bindingId: pass.binding.id });
    await bumpBindingDocumentCards(tx, pass);
  });
}

/** State a replacement binding starts from. */
function carriedState(state: CanvasMirrorState, kind: "lost" | "restart"): CanvasBindingStatePatch {
  return {
    refId: state.refId ?? null,
    publishTaskId: state.publishTaskId ?? null,
    publishChannelId: state.publishChannel?.channelId ?? null,
    publishTeamId: state.publishChannel?.teamId ?? null,
    title: state.title ?? null,
    contentAttemptsKey: state.contentAttempts?.key ?? null,
    contentAttemptsCount: state.contentAttempts?.count ?? null,
    ...(kind === "lost"
      ? {
          linkPending: state.linkPending === true,
          nextProbeAt: state.nextProbeAt ?? null,
          unreconciledAttempts: state.unreconciledAttempts ?? 0,
        }
      : {}),
  };
}

type CanvasReplacementSource = Extract<
  CanvasBindingSource,
  {
    fromBinding: {
      accountIntegrationId: string;
      projectIntegrationId: string;
      providerScopeId: string;
    };
  }
>;

/**
 * In the transaction that ends this binding's reconcile work, create the
 * document's next binding at the next lineage generation and arm its work,
 * then delete this binding's work row. `retire` keeps the old binding's
 * Canvas for its cleanup work; otherwise the binding is removed.
 */
async function handOffToNextBinding(
  pass: MirrorPass,
  documentId: string,
  input: Readonly<{
    carry: CanvasBindingStatePatch;
    /** The integration the next binding uses. */
    source: CanvasReplacementSource;
    targetVersion: number;
    retire?: { failureCode: string };
    canvasId?: string;
    /** Ends the binding instead; returns a generation for the next binding to reuse. */
    endBinding?: (tx: DbTx) => Promise<number | undefined>;
  }>,
): Promise<void> {
  const { projectId, binding } = pass;
  await pass.db.transaction(async (tx) => {
    const [owner] = await tx
      .select({ taskId: documents.taskId, sourceTaskId: documents.sourceTaskId })
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.projectId, projectId)))
      .limit(1);
    const canvasTaskIds = [owner?.taskId, owner?.sourceTaskId].filter(
      (id): id is string => typeof id === "string",
    );
    await lockCanvasTasksInTransaction(tx, canvasTaskIds);
    await lockAccountNotDeleting(tx, binding.accountId);
    // Keep each installation's binding prefix together in the global provider order.
    const sources = [binding, input.source.fromBinding];
    const installationIds = [
      ...new Set(
        sources.flatMap((source) =>
          source.accountIntegrationId ? [source.accountIntegrationId] : [],
        ),
      ),
    ].sort();
    for (const installationId of installationIds) {
      await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(eq(accountIntegrations.id, installationId))
        .for("update");
      const projectBindingIds = sources.flatMap((source) =>
        source.accountIntegrationId === installationId && source.projectIntegrationId
          ? [source.projectIntegrationId]
          : [],
      );
      if (projectBindingIds.length)
        await tx
          .select({ id: projectIntegrations.id })
          .from(projectIntegrations)
          .where(inArray(projectIntegrations.id, projectBindingIds))
          .orderBy(asc(projectIntegrations.id))
          .for("update");
    }
    await lockBindingAllocationDeletionFence(tx, binding);
    const sourceProjectRows = await tx
      .select({ projectId: projectIntegrations.projectId })
      .from(projectIntegrations)
      .where(
        inArray(
          projectIntegrations.id,
          sources.flatMap((source) =>
            source.projectIntegrationId ? [source.projectIntegrationId] : [],
          ),
        ),
      );
    await lockNormalWorkProjects(tx, [
      binding.projectId,
      ...sourceProjectRows.map((source) => source.projectId),
    ]);
    const held = await lockBindingWorkLease(tx, pass.fence, { canvasTaskIds });
    if (!held) throw leaseLost();
    const [currentOwner] = await tx
      .select({ taskId: documents.taskId, sourceTaskId: documents.sourceTaskId })
      .from(documents)
      .where(and(eq(documents.id, documentId), eq(documents.projectId, projectId)))
      .limit(1);
    if (
      (currentOwner?.taskId ?? null) !== (owner?.taskId ?? null) ||
      (currentOwner?.sourceTaskId ?? null) !== (owner?.sourceTaskId ?? null)
    ) {
      throw new CanvasDocumentOwnerChangedError();
    }
    let generation: number | undefined;
    if (input.endBinding) {
      generation = await input.endBinding(tx);
    } else if (input.retire) {
      await retireBinding(tx, {
        projectId,
        bindingId: binding.id,
        failureCode: input.retire.failureCode,
      });
      await markBindingWork(tx, {
        projectId,
        bindingId: binding.id,
        workKind: "cleanup",
        targetVersion: null,
      });
    } else if (
      !input.canvasId ||
      !(await terminalizeBinding(tx, {
        projectId,
        bindingId: binding.id,
        externalId: input.canvasId,
      }))
    ) {
      await removeBinding(tx, { projectId, bindingId: binding.id });
    }
    const next = await provisionCanvasBinding(tx, {
      projectId,
      documentId,
      source: input.source,
      carry: input.carry,
      ...(generation === undefined ? {} : { generation }),
    });
    if (next) {
      await markBindingWork(tx, {
        projectId,
        bindingId: next,
        workKind: "reconcile",
        targetVersion: input.targetVersion,
        ...(held.abandon ? { abandon: true } : {}),
      });
      await requestCanvasPublicationRebind(tx, binding.id);
    }
    await deleteBindingWork(tx, pass.fence);
    await bumpPublishedResultCardsForDocument(tx, documentId);
  });
}

/** Provision the next binding on `integration`, in the binding's provider scope. */
function integrationSource(
  binding: Pick<DocumentBindingRow, "providerScopeId">,
  integration: IntegrationRow,
): CanvasReplacementSource {
  if (!binding.providerScopeId) throw new Error("canvas binding has no provider scope");
  return {
    fromBinding: {
      accountIntegrationId: integration.accountIntegrationId,
      projectIntegrationId: integration.id,
      providerScopeId: binding.providerScopeId,
    },
  };
}

/** The binding's own integration, for a hand-off that keeps its credential. */
function ownSource(binding: DocumentBindingRow): CanvasReplacementSource {
  if (!binding.accountIntegrationId || !binding.projectIntegrationId || !binding.providerScopeId)
    throw new Error("canvas binding has no provider scope");
  return {
    fromBinding: {
      accountIntegrationId: binding.accountIntegrationId,
      projectIntegrationId: binding.projectIntegrationId,
      providerScopeId: binding.providerScopeId,
    },
  };
}

/** Another binding of the document still draining its Canvas holds back a create. */
async function drainingSibling(
  pass: MirrorPass,
  documentId: string,
): Promise<"retiring" | "cleanup_unavailable" | null> {
  const rows = await pass.db
    .select({ state: documentBindings.state })
    .from(documentBindings)
    .where(
      and(
        eq(documentBindings.projectId, pass.projectId),
        eq(documentBindings.documentId, documentId),
        ne(documentBindings.id, pass.binding.id),
        inArray(documentBindings.state, ["retiring", "cleanup_unavailable"]),
        canvasMirrorBindingSql(),
      ),
    );
  if (rows.some((row) => row.state === "retiring")) return "retiring";
  return rows.length > 0 ? "cleanup_unavailable" : null;
}

/** The binding fields a pass reads its credential and scope from. */
type ContextBinding = Pick<
  DocumentBindingRow,
  | "id"
  | "accountId"
  | "documentId"
  | "projectId"
  | "accountIntegrationId"
  | "projectIntegrationId"
  | "providerScopeId"
>;

function integrationScopeId(integration: IntegrationRow): string {
  return providerScopeIdentity({
    id: integration.accountIntegrationId,
    accountId: integration.accountId,
    provider: "slack",
    externalWorkspaceId: integration.externalWorkspaceId,
  }).id;
}

/**
 * The credential a binding writes through: its own project and account
 * integration while both are live. When either is missing or disabled, a live
 * integration of the document's project in the binding's provider scope is the
 * reinstall the binding rotates to. Null when neither is live.
 */
async function resolveBindingIntegration(
  db: CanvasDb,
  binding: ContextBinding,
): Promise<IntegrationRow | null> {
  if (binding.projectIntegrationId) {
    const own = await loadLiveBindingRuntime(db, binding.projectIntegrationId, binding.projectId);
    if (own && own.accountIntegrationId === binding.accountIntegrationId) return own;
  }
  if (!binding.providerScopeId) return null;
  const rows = await db
    .select({ id: projectIntegrations.id })
    .from(projectIntegrations)
    .where(
      and(
        eq(projectIntegrations.projectId, binding.projectId),
        isNull(projectIntegrations.disabledAt),
      ),
    )
    .orderBy(asc(projectIntegrations.id));
  const candidates: IntegrationRow[] = [];
  for (const row of rows) {
    const runtime = await loadLiveBindingRuntime(db, row.id, binding.projectId);
    if (runtime && integrationScopeId(runtime) === binding.providerScopeId)
      candidates.push(runtime);
  }
  return candidates.length === 1 ? (candidates[0] ?? null) : null;
}

/**
 * Why a pass has no context. `document`: the document is gone or its project
 * is being deleted. `integration`: neither the binding's credential nor a
 * reinstall in its scope is live. `destination`: no candidate task has an open
 * validated core channel.
 */
type ContextMiss = "document" | "integration" | "destination";

/**
 * The access context and, when a candidate has an open validated ref, the
 * mirror context. A missing destination leaves `mirror` null while retained
 * receipt cleanup remains independently eligible.
 */
interface DerivedContext {
  access: AccessContext;
  mirror: MirrorContext | null;
}

async function loadContext(
  db: CanvasDb,
  binding: ContextBinding,
): Promise<MirrorContext | ContextMiss> {
  const derived = await deriveContext(db, binding);
  if (typeof derived === "string") return derived;
  return derived.mirror ?? "destination";
}

async function deriveContext(
  db: CanvasDb,
  binding: ContextBinding,
): Promise<DerivedContext | "document" | "integration"> {
  if (!binding.documentId) return "document";
  const [storedDocument] = await db
    .select()
    .from(documents)
    .where(
      and(
        eq(documents.id, binding.documentId),
        eq(documents.projectId, binding.projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  const document = storedDocument ? requireLiveDocumentRow(storedDocument) : null;
  if (!document) return "document";
  const [project] = await db
    .select({ canvasDeletionStartedAt: projects.canvasDeletionStartedAt })
    .from(projects)
    .where(eq(projects.id, document.projectId))
    .limit(1);
  if (project?.canvasDeletionStartedAt !== null) return "document";
  const integration = await resolveBindingIntegration(db, binding);
  if (!integration || !binding.providerScopeId) return "integration";
  const [physical] = await db
    .select({
      canvasId: integrationEntities.externalId,
      orphanCanvasId: slackCanvasBindingState.orphanCanvasId,
    })
    .from(documentBindings)
    .leftJoin(integrationEntities, eq(integrationEntities.id, documentBindings.integrationEntityId))
    .leftJoin(slackCanvasBindingState, eq(slackCanvasBindingState.bindingId, documentBindings.id))
    .where(eq(documentBindings.id, binding.id));
  const { entitlements } = await readCanvasAccessState(
    db,
    binding,
    physical?.canvasId ?? physical?.orphanCanvasId ?? null,
  );
  const destination = [...entitlements.reasons].sort((a, b) => {
    const rank = (reason: typeof a) =>
      reason.publication
        ? 0
        : reason.channel.taskId === document.taskId
          ? 1
          : reason.channel.taskId === document.sourceTaskId
            ? 2
            : 3;
    return rank(a) - rank(b) || a.key.localeCompare(b.key);
  })[0];
  const coordinates = destination
    ? slackCoordinatesSchema.safeParse(destination.channel.coordinates)
    : null;
  const access: AccessContext = {
    binding,
    document,
    integration,
    desiredAccess: entitlements.desired.map((principal) =>
      principalOf(principal.kind, principal.id),
    ),
    candidateTaskIds: entitlements.taskIds,
  };
  if (!destination || !coordinates?.success) return { access, mirror: null };
  return {
    access,
    mirror: {
      ...access,
      destinationTaskId: destination.channel.taskId,
      body: document.body.trim(),
      ref: destination.channel,
      channelId: coordinates.data.channel,
    },
  };
}

/**
 * A lease fences database checkpoints. This second fence protects the disclosure
 * decision itself: an old pass must not keep writing after the document, binding,
 * integration, or chosen main conversation changes underneath it.
 */
async function assertSourceFence(db: CanvasDb, ctx: MirrorContext): Promise<void> {
  const current = await loadContext(db, ctx.binding);
  if (typeof current === "string") throw new CanvasMirrorSourceChangedError();
  if (
    current.document.taskId !== ctx.document.taskId ||
    current.candidateTaskIds.some((id) => !contextCanvasTasks(ctx).includes(id)) ||
    current.document.version !== ctx.document.version ||
    current.destinationTaskId !== ctx.destinationTaskId ||
    current.integration.id !== ctx.integration.id ||
    current.integration.accountIntegrationId !== ctx.integration.accountIntegrationId ||
    current.ref.id !== ctx.ref.id ||
    current.channelId !== ctx.channelId
  ) {
    throw new CanvasMirrorSourceChangedError();
  }
}

/**
 * The Canvas locks a context's writes take: the document owner, destination,
 * and all discovered candidate tasks, sorted before any row authority locks.
 */
function contextCanvasTasks(ctx: MirrorContext): string[] {
  return [
    ...new Set([
      ...ctx.candidateTaskIds,
      ctx.destinationTaskId,
      ...(ctx.document.taskId === null ? [] : [ctx.document.taskId]),
    ]),
  ].sort();
}

async function withSourceFence(db: AppDb, ctx: MirrorContext): Promise<void> {
  await withCanvasTaskLocks(db, contextCanvasTasks(ctx), (tx) => assertSourceFence(tx, ctx));
}

async function fencedSlackWrite<T>(
  pass: MirrorPass,
  ctx: MirrorContext,
  write: () => Promise<T>,
  dispatch?: (tx?: DbTx, canvasTaskIds?: readonly string[]) => Promise<void>,
): Promise<T> {
  if (
    !(await renewDueRowLease(
      pass.db,
      canvasBindingWorkLeaseColumns,
      pass.work.id,
      pass.fence.token,
      CANVAS_JOB_LEASE_MS,
    ))
  )
    throw leaseLost();
  await withSourceFence(pass.db, ctx);
  if (dispatch) await dispatch();
  const result = await write();
  // Never hold a database transaction or pool connection across Slack I/O.
  // Re-check afterwards before the caller commits external-result bookkeeping;
  // if lifecycle changed meanwhile its atomic dirty mark prevents the captured
  // work row from clearing and the next pass revokes/repairs the landed write.
  try {
    await withSourceFence(pass.db, ctx);
  } catch (error) {
    // Deliberately log-only: the external write may have landed and its result
    // (the receipt confirmation, the Canvas entity) must be persisted so the
    // newer lifecycle mark can revoke/delete it. Throwing here would discard
    // the only cleanup handle. The conditional clear of the work release
    // leaves that newer mark armed.
    console.warn("[slack-canvas] source changed during Slack write", {
      documentId: ctx.document.id,
      error: error instanceof Error ? error.name : "unknown",
    });
  }
  return result;
}

function isCapability(error: Error): error is SlackApiError {
  return error instanceof SlackApiError && CAPABILITY_CODES.has(error.code);
}

/**
 * `canvases.edit` refusing because something else holds the canvas edit lock —
 * a person typing in it, or another writer. Slack documents it as "Another edit
 * to this canvas is currently in progress. Please retry after a short delay."
 *
 * Deliberately NOT an ambiguous error: the refusal happens before any change is
 * applied, so nothing landed and nothing needs repairing. It matters because the
 * content-attempt budget is written before the call — five collisions with a
 * human editor used to spend the whole budget and quarantine the document, for
 * an error that means "come back in a moment".
 */
function isEditingLocked(error: Error): error is SlackApiError {
  return error instanceof SlackApiError && error.code === "canvas_editing_locked";
}

function isAmbiguous(error: Error): error is SlackApiError {
  return (
    error instanceof SlackApiError &&
    (error.code === "timeout" ||
      error.code === "network_error" ||
      error.code === "internal_error" ||
      error.code === "fatal_error" ||
      /^http_5\d\d$/.test(error.code))
  );
}

function isCanvasGone(error: Error): error is SlackApiError {
  return (
    error instanceof SlackApiError &&
    (error.code === "canvas_deleted" || error.code === "canvas_not_found")
  );
}

/**
 * The binding's document is gone or the binding is detached. A live document
 * without an owner task or a destination is not orphaned: it keeps its Canvas.
 */
async function documentOrphaned(pass: MirrorPass): Promise<boolean> {
  const documentId = pass.binding.documentId;
  if (documentId === null) return true;
  const [document] = await pass.db
    .select({ id: documents.id })
    .from(documents)
    .where(
      and(
        eq(documents.id, documentId),
        eq(documents.projectId, pass.projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  return !document;
}

/**
 * Drop a binding that never got a Canvas: its open create ops are
 * superseded, then it is deleted outright when no receipt names it, else
 * removed.
 */
async function discardUnstartedBinding(pass: MirrorPass, state: CanvasMirrorState): Promise<void> {
  await pass.db.transaction(async (tx) => {
    if (!(await lockBindingWorkLease(tx, pass.fence))) throw leaseLost();
    await supersedeOpenContentOps(tx, pass, state);
    const ids = { projectId: pass.projectId, bindingId: pass.binding.id };
    if (!(await deleteUnstartedBinding(tx, ids))) await removeBinding(tx, ids);
    await bumpBindingDocumentCards(tx, pass);
  });
}

/** Revoke every granted principal through the binding's own credential. */
async function revokeAllGranted(
  pass: MirrorPass,
  state: CanvasMirrorState,
  client: SlackClient,
  write: SlackWrite,
): Promise<CanvasMirrorState> {
  let next = state;
  const inventory = await readCanvasAccessInventory(pass.db, pass.binding, state.canvasId ?? null);
  for (const op of inventory.readyGrants)
    if (op.receipt.documentBindingId === pass.binding.id) await supersedeOp(pass, op);
  for (const principal of inventory.outstanding.filter(
    (row) => row.bindingId === pass.binding.id,
  )) {
    await runAccessOp(
      pass,
      { ...next, generation: principal.generation },
      principal,
      "revoke",
      client,
      write,
    );
    next = {
      ...next,
      grantedPrincipals: next.grantedPrincipals.filter((p) => !samePrincipal(p, principal)),
    };
  }
  return next;
}

function bindingClient(pass: MirrorPass, integration: IntegrationRow): SlackClient {
  return (pass.deps.clientFactory ?? defaultSlackClientFactory)(integration);
}

async function bindingOwnIntegration(pass: MirrorPass): Promise<IntegrationRow | null> {
  return pass.binding.projectIntegrationId
    ? loadLiveBindingRuntime(pass.db, pass.binding.projectIntegrationId, pass.projectId)
    : null;
}

/**
 * The document is gone or the binding detached: revoke every grant and delete
 * the Canvas. A binding that never got a Canvas goes with its document. A
 * worker may die after allocating a create but before making (or recording)
 * the request; nothing can use the binding any more, so its open create goes
 * too. An actually-landed unknown canvas remains the accepted Slack discovery
 * limit documented at the create path.
 */
async function cleanupOrphanedBinding(
  pass: MirrorPass,
  state: CanvasMirrorState,
): Promise<"done" | "unavailable"> {
  if (!state.canvasId) {
    await discardUnstartedBinding(pass, state);
    return "done";
  }
  const integration = await bindingOwnIntegration(pass);
  if (!integration) return "unavailable";
  const client = bindingClient(pass, integration);
  const write = slackWriter(pass, null);
  const next = await revokeAllGranted(pass, state, client, write);
  await deleteCanvasOp(pass, next, client, write);
  return "done";
}

/**
 * Reconcile work of a binding with no mirror context. `miss` says why:
 * the document is gone, no credential is live, or no destination exists.
 */
async function processWithoutContext(
  pass: MirrorPass,
  state: CanvasMirrorState,
  miss: ContextMiss,
  access?: AccessContext,
): Promise<void> {
  const clearVersion = pass.work.targetVersion ?? 0;
  if (access) await revokeWithoutDestination(pass, state, access);
  if (pass.work.abandon) {
    if (!state.canvasId) {
      // There is no remote canvas to retain as teardown inventory. In
      // particular, keeping an interrupted create here would leave an inert
      // open step that blocks project deletion forever.
      await discardUnstartedBinding(pass, state);
    } else if (!(await writeMirrorState(pass, { ...state, status: "abandoned" }))) {
      throw leaseLost();
    }
    await releasePass(pass, { clearVersion });
    return;
  }
  if (miss === "destination" && access) {
    await releasePass(pass, { clearVersion });
    return;
  }
  const orphaned = miss === "document" && (await documentOrphaned(pass));
  // With no live credential the binding stays as it is and reprobes; a
  // reinstall in its scope picks it up through `resolveBindingIntegration`.
  const cleanup = orphaned
    ? await cleanupOrphanedBinding(pass, state)
    : miss === "integration"
      ? "unavailable"
      : "done";
  if (cleanup === "unavailable") {
    if (state.status === "ambiguous_create") {
      await releasePass(pass, { nextAttemptAt: reprobeAt(pass) });
      return;
    }
    const unavailable: CanvasMirrorState = {
      ...state,
      status: "cleanup_unavailable",
      reason: "integration_disabled_or_missing",
    };
    if (!(await writeMirrorState(pass, unavailable))) throw leaseLost();
    await releasePass(pass, { nextAttemptAt: reprobeAt(pass) });
    return;
  }
  await releasePass(pass, { clearVersion });
}

/** Drain restrictive receipts even with no destination or remaining desired principal. */
async function revokeWithoutDestination(
  pass: MirrorPass,
  state: CanvasMirrorState,
  access: AccessContext,
): Promise<void> {
  if (!state.canvasId) return;
  if (
    pass.binding.projectIntegrationId !== access.integration.id ||
    pass.binding.accountIntegrationId !== access.integration.accountIntegrationId
  )
    return;
  const client = (pass.deps.clientFactory ?? defaultSlackClientFactory)(access.integration);
  try {
    await revokeUndesired(pass, client, access, state);
  } catch (error) {
    if (!(error instanceof Error) || !isCanvasGone(error)) throw error;
  }
}

/**
 * Start this document's canvas over: abandon the current canvas and re-provision.
 *
 * ## Why quarantine needed an exit at all
 *
 * `setDegraded` writes a terminal status to the binding's state row, and every
 * later pass keeps it, so a quarantined document stays quarantined. The other
 * path to a new generation, the branch that handles a canvas Slack has already
 * deleted, is unreachable from quarantine, because a quarantined document
 * short-circuits before it ever calls Slack again.
 *
 * ## Why the canvas is DELETED, not just revoked
 *
 * Quarantine already revokes channel access, which leaves a bot-owned canvas
 * holding a full copy of the document body, visible to nobody and referenced by
 * nothing. Access revocation is
 * the right move while the canvas may still be reconciled; once we have decided
 * to abandon it, leaving the content in Slack is a data-retention leak, so this
 * is the one path that deletes a canvas whose document is still alive.
 *
 * The document continues on a new binding at the next lineage generation.
 * That is what re-arms the link/notice posts: every canvas disclosure key is
 * scoped to the generation, so the new canvas announces itself instead of
 * being suppressed as an already-delivered duplicate.
 */
export async function remirrorCanvasDocument(
  db: AppDb,
  projectId: string,
  documentId: string,
  deps: CanvasMirrorDeps = {},
): Promise<"restarted" | "not_mirrored" | "busy" | "unavailable"> {
  const [existing] = await db
    .select({
      binding: documentBindings,
      refId: slackCanvasBindingState.refId,
      deletionStartedAt: projects.canvasDeletionStartedAt,
    })
    .from(documentBindings)
    .innerJoin(
      slackCanvasBindingState,
      and(
        eq(slackCanvasBindingState.bindingId, documentBindings.id),
        eq(slackCanvasBindingState.projectId, documentBindings.projectId),
      ),
    )
    .innerJoin(projects, eq(projects.id, documentBindings.projectId))
    .where(
      and(
        eq(documentBindings.projectId, projectId),
        eq(documentBindings.documentId, documentId),
        eq(documentBindings.origin, "owned"),
        inArray(documentBindings.state, ["provisioning", "live"]),
      ),
    )
    .orderBy(desc(slackCanvasBindingState.generation))
    .limit(1);
  // A binding the sweeper never ran has no state worth restarting.
  if (existing?.refId == null) return "not_mirrored";
  if (existing.deletionStartedAt !== null) return "unavailable";

  const [document] = await db
    .select({ version: documents.version })
    .from(documents)
    .where(
      and(
        eq(documents.id, documentId),
        eq(documents.projectId, projectId),
        eq(documents.state, "live"),
      ),
    )
    .limit(1);
  if (!document || document.version === null) return "not_mirrored";

  // A quarantined document has had its work row cleared. Marking first both
  // recreates it and leaves the document due for a pass the moment the lease
  // is released.
  await markBindingWork(db, {
    projectId,
    bindingId: existing.binding.id,
    workKind: "reconcile",
    targetVersion: document.version,
  });
  const token = ulid();
  const work = await claimBindingWork(db, {
    token,
    bindingId: existing.binding.id,
    workKind: "reconcile",
  });
  if (!work) return "busy";
  const pass: MirrorPass = {
    db,
    projectId,
    binding: existing.binding,
    fence: { workId: work.id, token, releasedExternalBlock: false },
    work,
    deps,
  };
  try {
    // Retention abandonment wins permanently. It can land after the reads
    // above, but the claim returns the work row as it is under our lease.
    if (work.abandon) return "not_mirrored";
    const state = await loadMirrorState(pass);

    let retire = false;
    if (state.canvasId) {
      const integration = existing.binding.projectIntegrationId
        ? await loadLiveBindingRuntime(db, existing.binding.projectIntegrationId, projectId)
        : null;
      // No integration, or a disabled one, must not block the restart: the
      // binding retires and its cleanup work deletes the canvas once the
      // integration is back, or the cleanup inventory reports it.
      if (integration) {
        const client = (deps.clientFactory ?? defaultSlackClientFactory)(integration);
        await deleteCanvasOp(pass, state, client, slackWriter(pass, null));
      } else if (state.editableConversion) {
        return "unavailable";
      } else {
        retire = true;
      }
    }

    // The next binding keeps this credential, or moves to a reinstall in the
    // same scope when this one is no longer live.
    const next = await resolveBindingIntegration(db, existing.binding);
    await handOffToNextBinding(pass, documentId, {
      carry: carriedState(state, "restart"),
      source: next ? integrationSource(existing.binding, next) : ownSource(existing.binding),
      targetVersion: document.version,
      ...(retire ? { retire: { failureCode: "remirror_integration_unavailable" } } : {}),
      ...(state.canvasId || retire
        ? {}
        : {
            endBinding: async (tx: DbTx) => {
              await supersedeOpenContentOps(tx, pass, state);
              const ids = { projectId, bindingId: existing.binding.id };
              if (!(await deleteUnstartedBinding(tx, ids))) await removeBinding(tx, ids);
              return undefined;
            },
          }),
    });
    console.warn("[slack-canvas] re-mirror requested", {
      documentId,
      fromStatus: state.status,
      fromReason: state.reason,
      fromGeneration: state.generation,
    });
    return "restarted";
  } finally {
    await releaseBindingWork(db, pass.fence);
  }
}

/** Remove the transient mirror fence if a destructive local delete aborts. */
export async function clearProjectCanvasDeletionFence(db: AppDb, projectId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ startedAt: projects.canvasDeletionStartedAt })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
      .for("no key update");
    if (!project || project.startedAt === null) return;
    const surviving = await tx
      .select({ bindingId: documentBindings.id, version: documents.version })
      .from(documentBindings)
      .innerJoin(
        documents,
        and(
          eq(documents.id, documentBindings.documentId),
          eq(documents.projectId, documentBindings.projectId),
        ),
      )
      .where(
        and(
          eq(documentBindings.projectId, projectId),
          inArray(documentBindings.state, ["provisioning", "live"]),
          eq(documents.state, "live"),
          canvasMirrorBindingSql(),
        ),
      );
    for (const row of surviving) {
      if (row.version === null) continue;
      await markBindingWork(tx, {
        projectId,
        bindingId: row.bindingId,
        workKind: "reconcile",
        targetVersion: row.version,
      });
    }
    await tx
      .update(projects)
      .set({ canvasDeletionStartedAt: null })
      .where(eq(projects.id, projectId));
  });
}

export interface CanvasAbandonment {
  canvasId: string;
  integrationId: string;
  externalWorkspaceId: string | null;
  /**
   * Every principal still granted when cleanup gave the Canvas up: the ledger's
   * grants minus the revokes cleanup confirmed first. The receipts that
   * recorded them are deleted with the project, so this is their last trace.
   */
  grantedPrincipals: CanvasAccessPrincipal[];
  reason: string;
}

export class CanvasCleanupError extends Error {
  readonly disposition: "permanent" | "transient";

  constructor(disposition: "permanent" | "transient", message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CanvasCleanupError";
    this.disposition = disposition;
  }
}

/**
 * Exported: reused verbatim by deletion teardown's token revoke
 * (`revokeSlackBindingToken`, `terminal.ts`) rather than duplicating the
 * classification. There the asymmetry with canvas cleanup is the whole
 * point — one of these codes means the token is ALREADY dead, which for a
 * revoke IS the goal state, not a failure to abandon past.
 */
export const PERMANENT_CLEANUP_CODES = new Set([
  "invalid_auth",
  "token_revoked",
  "tokens_revoked",
  "app_uninstalled",
  "account_inactive",
]);

export function cleanupErrorCode(error: Error): string {
  return error instanceof SlackApiError ? error.code : error.name;
}

export function isPermanentCleanupFailure(error: Error): boolean {
  return error instanceof SlackApiError && PERMANENT_CLEANUP_CODES.has(error.code);
}

/**
 * Run one ledger transaction of deletion cleanup. A lost deletion fence or a
 * step another holder moved surfaces as a transient cleanup failure, so the
 * caller retries the deletion.
 */
async function cleanupLedger<T>(db: AppDb, run: (tx: DbTx) => Promise<T>): Promise<T> {
  try {
    return await db.transaction(run);
  } catch (error) {
    throw new CanvasCleanupError(
      "transient",
      "Slack canvas cleanup temporarily failed; retry deletion",
      { cause: error },
    );
  }
}

/** Historical cleanup uses the same physical discovery/prefix without admitting a new grant. */
async function cleanupAccessLedger<T>(
  db: AppDb,
  binding: DocumentBindingRow,
  canvasId: string,
  run: (tx: DbTx, inventory: Awaited<ReturnType<typeof readCanvasAccessInventory>>) => Promise<T>,
): Promise<T> {
  try {
    return await withCanvasAccessState(
      db,
      binding,
      canvasId,
      (tx, current) => run(tx, current.inventory),
      {
        additionalAuthorityFences: [
          {
            identity: {
              authorityKind: SLACK_AUTHORITY,
              lockOwner: binding.accountIntegrationId ?? "",
              projectId: binding.projectId,
            },
            async acquire(tx) {
              if (binding.accountIntegrationId)
                await tx
                  .select({ id: accountIntegrations.id })
                  .from(accountIntegrations)
                  .where(eq(accountIntegrations.id, binding.accountIntegrationId))
                  .for("share");
              if (binding.projectIntegrationId)
                await tx
                  .select({ id: projectIntegrations.id })
                  .from(projectIntegrations)
                  .where(eq(projectIntegrations.id, binding.projectIntegrationId))
                  .for("share");
              await tx
                .select({ id: projects.id })
                .from(projects)
                .where(eq(projects.id, binding.projectId))
                .for("share");
            },
          },
        ],
      },
    );
  } catch (error) {
    if (error instanceof AccessCallSkipped) await wakePhysicalAccessOwners(db, error.operations);
    throw new CanvasCleanupError(
      "transient",
      "Slack canvas cleanup temporarily failed; retry deletion",
      { cause: error },
    );
  }
}

function accessOpTarget(op: SystemOp): SystemOpTarget {
  const r = op.receipt;
  if (
    !r.documentBindingId ||
    r.accessGeneration === null ||
    !r.accountIntegrationId ||
    !r.projectIntegrationId ||
    !r.providerScopeId
  )
    throw new Error("canvas access receipt has no dispatch authority");
  return {
    accountId: r.accountId,
    projectId: r.projectId,
    bindingId: r.documentBindingId,
    generation: r.accessGeneration,
    accountIntegrationId: r.accountIntegrationId,
    projectIntegrationId: r.projectIntegrationId,
    providerScopeId: r.providerScopeId,
    integrationEntityId: r.integrationEntityId,
    target: r.target,
    targetKind: r.targetKind,
    lifecycleRevision: r.lifecycleRevision,
    accessRevision: r.accessRevision,
    projectBindingRevision: r.projectBindingRevision,
    documentBindingRevision: r.documentBindingRevision,
  };
}

/** Commit `dispatch_unknown` for a `ready` cleanup step before its Slack call. */
async function dispatchCleanupOp(
  db: AppDb,
  fence: ProjectDeletionFence,
  op: SystemOp,
  canvasId: string,
): Promise<SystemOp> {
  if (op.receipt.accessKey) {
    const [binding] = await db
      .select()
      .from(documentBindings)
      .where(eq(documentBindings.id, op.receipt.documentBindingId ?? ""));
    if (!binding) throw new CanvasCleanupError("transient", "Canvas access owner is unavailable");
    return cleanupAccessLedger(db, binding, canvasId, async (tx, inventory) => {
      let current = await joinSystemOp(tx, fence, op);
      const unknown = inventory.operations
        .filter(
          (other) =>
            sameCanvasPhysicalPrincipal(current, other) && other.status === "dispatch_unknown",
        )
        .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id));
      if (current.status === "dispatch_unknown") {
        if (
          unknown[0]?.receipt.id !== current.receipt.id ||
          (await hasActiveOtherAccessClaim(tx, current, unknown))
        )
          throw new AccessCallSkipped(unknown);
        return leaseSystemOpRecovery(tx, fence, current, SLACK_PROVIDER_CALL_MAX_MS);
      }
      if (current.status !== "ready") throw new AccessCallSkipped();
      if (unknown.length) throw new AccessCallSkipped(unknown);
      if (!canvasAccessWitnessMatches(current, inventory.operations)) {
        const r = current.receipt;
        if (
          !r.principalKind ||
          !r.principalId ||
          !r.accessIntent ||
          !(await supersedeSystemOp(tx, fence, current))
        )
          throw new AccessCallSkipped();
        const allocated = await allocateAccessOp(tx, fence, {
          target: accessOpTarget(current),
          principal: { kind: r.principalKind, id: r.principalId },
          intent: r.accessIntent,
          providerOperation: r.providerOperation,
          payload: r.preparedPayload ?? null,
          settledOppositeEffect: canvasAccessOppositeWitness(current, inventory.operations),
        });
        if (allocated.joined) throw new AccessCallSkipped();
        current = allocated.op;
      }
      const dispatched = await dispatchSystemOp(tx, fence, {
        op: current,
        providerTargetId: canvasId,
        providerPayload: current.receipt.preparedPayload ?? null,
        maxCallMs: SLACK_PROVIDER_CALL_MAX_MS,
      });
      if (!dispatched.ownsDispatch) throw new AccessCallSkipped();
      return dispatched.op;
    });
  }
  const [binding] = await db
    .select()
    .from(documentBindings)
    .where(eq(documentBindings.id, op.receipt.documentBindingId ?? ""));
  if (!binding) throw new CanvasCleanupError("transient", "Canvas cleanup owner is unavailable");
  return cleanupAccessLedger(db, binding, canvasId, async (tx) => {
    const current = await joinSystemOp(tx, fence, op);
    if (current.status === "dispatch_unknown")
      return leaseSystemOpRecovery(tx, fence, current, SLACK_PROVIDER_CALL_MAX_MS);
    const dispatched = await dispatchSystemOp(tx, fence, {
      op: current,
      providerTargetId: canvasId,
      providerPayload: current.receipt.preparedPayload ?? null,
      maxCallMs: SLACK_PROVIDER_CALL_MAX_MS,
    });
    if (!dispatched.ownsDispatch) throw new Error("canvas cleanup step already dispatched");
    return dispatched.op;
  });
}

async function cleanupProviderAttempt(
  db: AppDb,
  binding: DocumentBindingRow,
  canvasId: string,
  op: SystemOp,
) {
  if (!op.dispatchLease)
    throw new CanvasCleanupError("transient", "Canvas cleanup attempt is unavailable");
  return canvasProviderAttempt(db, binding, canvasId, op.dispatchLease);
}

async function confirmCleanupOp(
  db: AppDb,
  fence: ProjectDeletionFence,
  op: SystemOp,
  canvasId: string,
  binding: DocumentBindingRow,
): Promise<void> {
  const confirm = (tx: DbTx) =>
    confirmSystemOp(tx, fence, { op, confirmedProviderIdentity: canvasId });
  if (op.receipt.accessKey) await cleanupAccessLedger(db, binding, canvasId, confirm);
  else await cleanupLedger(db, confirm);
}

/**
 * Remote hygiene before destructive tenant deletion. Transient Slack failures
 * preserve the local inventory and make deletion retryable. Permanent auth
 * failures can only be bypassed by an explicit owner-confirmed force request;
 * callers must audit every returned abandonment after local deletion commits.
 * The transient fence is cleared/re-armed if either cleanup or local deletion
 * aborts.
 */
export async function cleanupProjectCanvasMirrors(
  db: AppDb,
  projectId: string,
  deps: Pick<CanvasMirrorDeps, "clientFactory"> & { forceAbandon?: boolean } = {},
): Promise<{ deleted: number; abandoned: CanvasAbandonment[] }> {
  const [project] = await db
    .update(projects)
    .set({
      canvasDeletionStartedAt: sql`COALESCE(${projects.canvasDeletionStartedAt}, date_trunc('milliseconds', now()))`,
    })
    .where(eq(projects.id, projectId))
    .returning();
  if (!project) return { deleted: 0, abandoned: [] };
  const openCreates = await readOpenCreateOps(db, projectId);
  if (openCreates.some((op) => op.status === "dispatch_unknown")) {
    throw new CanvasCleanupError(
      "transient",
      "Slack canvas creation is still being reconciled; retry project deletion shortly",
    );
  }
  // Every Canvas mirror binding that may still name a canvas: attached or
  // detached, active, abandoned, retiring or waiting for its integration.
  // Other provider document bindings own no Canvas and are never deleted here.
  const inventory = await db
    .select({
      binding: documentBindings,
      bindingId: documentBindings.id,
      projectIntegrationId: documentBindings.projectIntegrationId,
      externalId: integrationEntities.externalId,
      orphanCanvasId: slackCanvasBindingState.orphanCanvasId,
      generation: slackCanvasBindingState.generation,
    })
    .from(documentBindings)
    .leftJoin(
      integrationEntities,
      and(
        eq(integrationEntities.id, documentBindings.integrationEntityId),
        eq(integrationEntities.providerScopeId, documentBindings.providerScopeId),
      ),
    )
    .innerJoin(
      slackCanvasBindingState,
      and(
        eq(slackCanvasBindingState.bindingId, documentBindings.id),
        eq(slackCanvasBindingState.projectId, documentBindings.projectId),
      ),
    )
    .where(
      and(
        eq(documentBindings.projectId, projectId),
        ne(documentBindings.state, "removed"),
        canvasMirrorBindingSql(),
        sql`(${documentBindings.integrationEntityId} IS NOT NULL OR ${slackCanvasBindingState.orphanCanvasId} IS NOT NULL)`,
      ),
    )
    .orderBy(asc(documentBindings.id));
  const canvases = inventory.flatMap((row) => {
    const canvasId = row.externalId ?? row.orphanCanvasId;
    return canvasId ? [{ ...row, canvasId }] : [];
  });
  if (canvases.length === 0) return { deleted: 0, abandoned: [] };
  const recoveryOps = await readSystemOpsForBindings(
    db,
    canvases.map((row) => row.bindingId),
    "access",
  );
  const recoveryOrder = (bindingId: string) =>
    (recoveryOps.get(bindingId) ?? [])
      .filter((op) => op.status === "dispatch_unknown")
      .map((op) => op.receipt.id)
      .sort()[0] ?? "~";
  canvases.sort(
    (a, b) =>
      recoveryOrder(a.bindingId).localeCompare(recoveryOrder(b.bindingId)) ||
      a.bindingId.localeCompare(b.bindingId),
  );
  const operationOps = await readSystemOpsForBindings(
    db,
    canvases.map((row) => row.bindingId),
    "operation",
  );
  if (project.canvasDeletionStartedAt === null) throw new Error("canvas deletion fence missing");
  const fence: ProjectDeletionFence = {
    kind: "project_deletion",
    projectId,
    startedAt: project.canvasDeletionStartedAt,
    token: ulid(),
  };
  // Deliberately unfiltered, unlike `loadLiveBindingRuntime` above: cleanup has
  // to SEE a disabled binding to decide between abandonment and refusal. The
  // project row comes from the UPDATE ... RETURNING at the top of this
  // function, so the context needs no third join.
  const bindings = await db
    .select({
      binding: projectIntegrations,
      settings: slackProjectBindingSettings,
      integration: accountIntegrations,
      secrets: slackInstallationSecrets,
    })
    .from(projectIntegrations)
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.accountId, projectIntegrations.accountId),
        eq(accountIntegrations.id, projectIntegrations.accountIntegrationId),
      ),
    )
    .innerJoin(
      slackInstallationSecrets,
      eq(slackInstallationSecrets.accountIntegrationId, accountIntegrations.id),
    )
    .innerJoin(
      slackProjectBindingSettings,
      eq(slackProjectBindingSettings.projectIntegrationId, projectIntegrations.id),
    )
    .where(eq(projectIntegrations.projectId, projectId));
  const byId = new Map(
    bindings.map((row) => [
      row.binding.id,
      {
        integration: mergeSlackInstallation(row.integration, row.secrets),
        binding: mergeSlackBinding(row.binding, row.settings),
      },
    ]),
  );
  let deleted = 0;
  const abandoned: CanvasAbandonment[] = [];
  for (const canvas of canvases) {
    const physicalAccess = await readCanvasAccessInventory(db, canvas.binding, canvas.canvasId);
    const grants = physicalAccess.outstanding
      .filter((entry) => entry.bindingId === canvas.bindingId)
      .sort(
        (a, b) =>
          Number(b.state === "unknown") - Number(a.state === "unknown") ||
          a.kind.localeCompare(b.kind) ||
          a.id.localeCompare(b.id),
      );
    // Grants not yet revoked. A confirmed revoke removes its grant.
    let remaining = [...grants];
    const stillGranted = () => remaining.map((grant) => principalOf(grant.kind, grant.id));
    const integrationId = canvas.projectIntegrationId ?? "";
    const row = canvas.projectIntegrationId ? byId.get(canvas.projectIntegrationId) : undefined;
    // The effective disabled state, matching what `flattenSlackBindingContext`
    // hands the client factory. Gating on the binding alone would let an
    // installation-level disable reach `assertSlackBindingEnabled`, whose raw
    // throw escapes this function's CanvasCleanupError contract.
    const b = canvas.binding;
    if (
      row === undefined ||
      (row.integration.disabledAt ?? row.binding.disabledAt) !== null ||
      b.accountIntegrationId === null ||
      b.projectIntegrationId === null ||
      b.providerScopeId === null
    ) {
      const reason = row
        ? (row.binding.disabledReason ?? row.integration.disabledReason ?? "integration_disabled")
        : "integration_missing";
      if (deps.forceAbandon === true) {
        abandoned.push({
          canvasId: canvas.canvasId,
          integrationId,
          externalWorkspaceId: row?.integration.externalWorkspaceId ?? null,
          grantedPrincipals: stillGranted(),
          reason,
        });
        continue;
      }
      throw new CanvasCleanupError(
        "permanent",
        "Slack canvas cleanup is permanently unavailable because the integration is disabled or missing",
      );
    }
    const integration = flattenSlackBindingContext({ ...row, project });
    const client = (deps.clientFactory ?? defaultSlackClientFactory)(integration);
    const handleCleanupFailure = (error: Error): boolean => {
      if (isPermanentCleanupFailure(error) && deps.forceAbandon === true) {
        abandoned.push({
          canvasId: canvas.canvasId,
          integrationId,
          externalWorkspaceId: integration.externalWorkspaceId,
          grantedPrincipals: stillGranted(),
          reason: cleanupErrorCode(error),
        });
        return true;
      }
      if (isPermanentCleanupFailure(error)) {
        throw new CanvasCleanupError("permanent", "Slack permanently rejected canvas cleanup", {
          cause: error,
        });
      }
      throw new CanvasCleanupError(
        "transient",
        "Slack canvas cleanup temporarily failed; retry deletion",
        { cause: error },
      );
    };
    const external = b.integrationEntityId !== null;
    const credential = {
      accountIntegrationId: b.accountIntegrationId,
      projectIntegrationId: b.projectIntegrationId,
      providerScopeId: b.providerScopeId,
    };
    const target = (generation: number): SystemOpTarget => ({
      accountId: b.accountId,
      projectId,
      bindingId: b.id,
      generation,
      ...credential,
      integrationEntityId: b.integrationEntityId,
      target: external ? canvas.canvasId : b.id,
      targetKind: external ? "external" : "binding",
      lifecycleRevision: b.lifecycleRevision,
      projectBindingRevision: b.projectBindingRevision,
    });
    let skipped = false;
    for (const grant of grants) {
      if (!remaining.includes(grant)) continue;
      const principal = principalOf(grant.kind, grant.id);
      const request = principalRequest(principal);
      const allocateRevoke = () =>
        cleanupAccessLedger(db, b, canvas.canvasId, async (tx, inventory) => {
          const accessTarget = {
            ...target(grant.generation),
            target: canvas.canvasId,
            targetKind: "external" as const,
          };
          const ownUnknown = inventory.operations.find(
            (entry) =>
              entry.status === "dispatch_unknown" &&
              entry.receipt.documentBindingId === b.id &&
              entry.receipt.accessGeneration === grant.generation &&
              entry.receipt.principalKind === principal.kind &&
              entry.receipt.principalId === principal.id,
          );
          if (!ownUnknown) {
            const unknown = inventory.operations.filter(
              (entry) =>
                entry.status === "dispatch_unknown" &&
                sameCanvasPhysicalPrincipal(
                  {
                    receipt: {
                      ...accessTarget,
                      principalKind: principal.kind,
                      principalId: principal.id,
                      accessIntent: "revoke",
                    },
                  },
                  entry,
                ),
            );
            if (unknown.length) throw new AccessCallSkipped(unknown);
          }
          if (ownUnknown) {
            const unknown = inventory.operations
              .filter(
                (entry) =>
                  entry.status === "dispatch_unknown" &&
                  sameCanvasPhysicalPrincipal(ownUnknown, entry),
              )
              .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id));
            if (
              unknown[0]?.receipt.id !== ownUnknown.receipt.id ||
              (await hasActiveOtherAccessClaim(tx, ownUnknown, unknown))
            )
              throw new AccessCallSkipped(unknown);
          }
          const allocate = () =>
            allocateAccessOp(tx, fence, {
              target: accessTarget,
              settledOppositeEffect: canvasAccessOppositeWitness(
                {
                  receipt: {
                    ...accessTarget,
                    principalKind: principal.kind,
                    principalId: principal.id,
                    accessIntent: "revoke",
                  },
                },
                inventory.operations,
              ),
              principal,
              intent: "revoke",
              providerOperation: "canvases.access.delete",
              payload: { canvas_id: canvas.canvasId, ...request },
            });
          const first = await allocate();
          if (!first.joined || first.op.receipt.accessIntent === "revoke") return first.op;
          // A grant that may have been sent settles first, below.
          if (first.op.status === "dispatch_unknown") return first.op;
          // A `ready` grant sent nothing and gives way to the revoke.
          if (!(await supersedeSystemOp(tx, fence, first.op)))
            throw new Error("canvas cleanup step changed");
          return (await allocate()).op;
        });
      let allocated = await allocateRevoke();
      if (allocated.receipt.accessIntent === "grant") {
        // Send the grant again on its own step, so it cannot land after the
        // revoke. A definitive refusal supersedes it, and the revoke follows
        // only when an earlier confirmed grant remains.
        let unknownGrant = allocated;
        let granted = true;
        try {
          unknownGrant = await dispatchCleanupOp(db, fence, unknownGrant, canvas.canvasId);
          await client.canvasesAccessSet(
            {
              canvas_id: canvas.canvasId,
              access_level: "write",
              ...request,
            },
            await cleanupProviderAttempt(db, b, canvas.canvasId, unknownGrant),
          );
          await confirmCleanupOp(db, fence, unknownGrant, canvas.canvasId, b);
        } catch (error) {
          if (!(error instanceof Error)) {
            throw new CanvasCleanupError(
              "transient",
              "Slack canvas cleanup temporarily failed; retry deletion",
              { cause: error },
            );
          }
          if (error instanceof CanvasCleanupError) throw error;
          if (!grantRefused(error)) {
            if (handleCleanupFailure(error)) {
              skipped = true;
              break;
            }
          }
          await cleanupLedger(db, async (tx) => {
            if (!(await supersedeSystemOp(tx, fence, unknownGrant)))
              throw new Error("canvas cleanup step changed");
          });
          const remainingAccess = await readCanvasAccessInventory(db, b, canvas.canvasId);
          granted = remainingAccess.outstanding.some((entry) => samePrincipal(entry, principal));
        }
        if (!granted) {
          remaining = remaining.filter((entry) => entry !== grant);
          continue;
        }
        allocated = await allocateRevoke();
      }
      const op = await dispatchCleanupOp(db, fence, allocated, canvas.canvasId);
      try {
        await client.canvasesAccessDelete(
          { canvas_id: canvas.canvasId, ...request },
          await cleanupProviderAttempt(db, b, canvas.canvasId, op),
        );
      } catch (error) {
        if (!(error instanceof Error)) {
          throw new CanvasCleanupError(
            "transient",
            "Slack canvas cleanup temporarily failed; retry deletion",
            { cause: error },
          );
        }
        // Any failure but a gone Canvas leaves the step `dispatch_unknown`.
        if (!isCanvasGone(error) && handleCleanupFailure(error)) {
          skipped = true;
          break;
        }
      }
      await confirmCleanupOp(db, fence, op, canvas.canvasId, b);
      const currentAccess = await readCanvasAccessInventory(db, b, canvas.canvasId);
      if (!currentAccess.outstanding.some((entry) => samePrincipal(entry, principal)))
        remaining = remaining.filter((entry) => !samePrincipal(entry, principal));
    }
    if (skipped) continue;
    // A retried deletion does not delete a Canvas twice.
    if (
      (operationOps.get(canvas.bindingId) ?? []).some(
        (op) =>
          op.receipt.operation === "delete" &&
          op.status === "confirmed" &&
          op.receipt.confirmedProviderIdentity === canvas.canvasId,
      )
    ) {
      deleted += 1;
      continue;
    }
    const allocated = await cleanupLedger(db, async (tx) => {
      const allocate = () =>
        allocateSystemOp(tx, fence, {
          target: target(canvas.generation),
          operation: "delete",
          providerOperation: PROVIDER_OPERATION.delete,
          payload: { canvas_id: canvas.canvasId },
        });
      const first = await allocate();
      if (!first.joined || first.op.receipt.operation === "delete") return first.op;
      // Content work on a Canvas being deleted has nothing left to do.
      if (!(await supersedeSystemOp(tx, fence, first.op)))
        throw new Error("canvas cleanup step changed");
      const next = await allocate();
      if (next.joined) throw new Error("canvas cleanup step changed");
      return next.op;
    });
    const op = await dispatchCleanupOp(db, fence, allocated, canvas.canvasId);
    try {
      await client.canvasesDelete(
        { canvas_id: canvas.canvasId },
        await cleanupProviderAttempt(db, b, canvas.canvasId, op),
      );
    } catch (error) {
      if (!(error instanceof Error)) {
        throw new CanvasCleanupError(
          "transient",
          "Slack canvas cleanup temporarily failed; retry deletion",
          { cause: error },
        );
      }
      if (!isCanvasGone(error) && handleCleanupFailure(error)) continue;
    }
    await confirmCleanupOp(db, fence, op, canvas.canvasId, b);
    deleted += 1;
  }
  return { deleted, abandoned };
}

/**
 * Read the canvas back as one document.
 *
 * The HTML round trip contains every block, while Slack documents no
 * pagination or completeness contract for a broad `contains_text` lookup, so the
 * bounded full picture comes from the download. `canvases.sections.lookup` is
 * used only for the containers the export leaves anonymous. Slack's injected
 * title block is excluded by the exact first-`h1`-equals-title rule: a looser
 * rule would swallow a human's heading pasted at the top and serve their prose
 * as part of the mirrored document forever.
 */
async function remoteSnapshot(client: SlackClient, canvasId: string): Promise<RemoteSnapshot> {
  const download = await client.canvasesDownloadHtml({
    canvas_id: canvasId,
    maxBytes: DEFAULT_HTML_LIMIT,
  });
  const containers = await resolveContainerSections(client, canvasId, download.html);
  const observation = parseCanvasObservation(download.html, download.title, { containers });
  return {
    title: download.title,
    observation,
    bodyHash: canvasSemanticHash(observation.markdown),
    blocks: observation.blocks.slice(0, MAX_DIAGNOSTIC_BLOCKS).map((block) => ({
      id: block.id,
      tag: block.tag,
      preview: block.markdown.slice(0, MAX_DIAGNOSTIC_PREVIEW),
    })),
  };
}

/**
 * Fetch the section ids of the containers the HTML export leaves anonymous.
 *
 * `<table>`, `<blockquote>` and `<hr>` are real canvas sections that simply
 * carry no `id` in the download, so their ids come from
 * `canvases.sections.lookup` under `section_types`. The HTML is pre-scanned so a
 * document without any of them costs no extra call at all — this runs on every
 * pass, and `canvases.sections.lookup` is rate-limited at Tier 3.
 */
export async function resolveContainerSections(
  client: SlackClient,
  canvasId: string,
  html: string,
  attempt?: SlackAttemptOptions,
): Promise<CanvasContainerSections | undefined> {
  const present: CanvasContainerKind[] = [];
  if (/<table\b/i.test(html)) present.push("table");
  if (/<blockquote\b/i.test(html)) present.push("blockquote");
  if (/<hr\b/i.test(html)) present.push("horizontal_line");
  if (present.length === 0) return undefined;
  const resolved: CanvasContainerSections = {
    table: [],
    blockquote: [],
    horizontal_line: [],
  };
  await Promise.all(
    present.map(async (kind) => {
      const lookup = await client.canvasesSectionsLookup(
        { canvas_id: canvasId, criteria: { section_types: [kind] } },
        attempt,
      );
      resolved[kind] = lookup.sections;
    }),
  );
  return resolved;
}

type CanvasPostReason =
  | "canvas"
  | "capability"
  | "missing_scope"
  | "overflow"
  | "ambiguous"
  | "quarantined";

export function canvasMirrorPostIdempotencyKey(args: {
  documentId: string;
  generation: number;
  refId: string;
  reason: CanvasPostReason;
}): string {
  const prefix = `canvas-mirror:${args.documentId}:${String(args.generation)}:${args.refId}`;
  return args.reason === "canvas" ? `${prefix}:link` : `${prefix}:${args.reason}:notice`;
}

/** Current notice-obligation completion, not historical remote delivery or absence. */
function safePostLink(
  db: AppDb,
  ctx: MirrorContext,
  state: CanvasMirrorState,
  reason: CanvasPostReason,
  deps: CanvasMirrorDeps,
  /**
   * The state-level `reason` (`unreconciled_canvas_elements`, …), when it says
   * more than the post reason does. Without it the quarantine notice read
   * "Canvas mirroring is unavailable for Document #3 (quarantined)". That names the
   * outcome and withholds the only fact a reader could act on.
   */
  detail?: string,
): Promise<boolean> {
  void deps;
  void detail;
  return enqueueCanvasNotices(db, {
    bindingId: ctx.binding.id,
    generation: state.generation,
    canvasId: state.canvasId ?? null,
    reason,
  });
}

async function setDegraded(
  pass: MirrorPass,
  ctx: MirrorContext,
  state: CanvasMirrorState,
  status: "capability_unavailable" | "overflow" | "ambiguous_create" | "quarantined",
  reason: string,
  /**
   * What the parser saw, on the quarantine path only. Quarantine is the one
   * degradation whose cause is not in its own name: every other status says why
   * (no capability, too big, ambiguous create), while "unreconciled canvas
   * elements" is a claim about HTML nobody kept.
   */
  snapshot?: RemoteSnapshot,
): Promise<CanvasMirrorState> {
  // Every degradation is logged, whether or not its notice posts, so a
  // document that quarantines always leaves the evidence in the logs.
  console.warn("[slack-canvas] degraded", {
    documentId: ctx.document.id,
    status,
    reason,
    generation: state.generation,
    ...(snapshot
      ? {
          unresolvedContainers: snapshot.observation.unresolvedContainers,
          losses: snapshot.observation.losses,
          blockCount: snapshot.observation.blocks.length,
          blocks: snapshot.blocks,
        }
      : {}),
  });
  // A degraded document stops its content work: open create, replace and
  // rename steps are superseded. Access and delete steps keep draining.
  await pass.db.transaction(async (tx) => {
    if (!(await lockBindingWorkLease(tx, pass.fence))) throw leaseLost();
    await supersedeOpenContentOps(tx, pass, state);
  });
  let next: CanvasMirrorState = {
    ...state,
    status,
    reason,
    linkPending: true,
    ...(status === "capability_unavailable" ? { nextProbeAt: reprobeAt(pass) } : {}),
  };
  if (!(await writeMirrorState(pass, next))) throw leaseLost();
  const noticeComplete = await safePostLink(
    pass.db,
    ctx,
    next,
    status === "overflow"
      ? "overflow"
      : status === "ambiguous_create"
        ? "ambiguous"
        : status === "quarantined"
          ? "quarantined"
          : reason === "missing_scope"
            ? "missing_scope"
            : "capability",
    pass.deps,
    reason,
  ).catch((error) => {
    console.warn("[slack-canvas] degradation link pending", {
      documentId: ctx.document.id,
      error: error instanceof Error ? error.name : "unknown",
    });
    return false;
  });
  if (noticeComplete) {
    next = { ...next, linkPending: false };
    if (!(await writeMirrorState(pass, next))) throw leaseLost();
  }
  return next;
}

/**
 * Revoke every granted principal, for a degrade. With a source, a revoke that
 * finds the Canvas gone rethrows the Slack error after confirming, so the pass
 * takes its lost-canvas branch.
 */
async function revokeIfNeeded(
  pass: MirrorPass,
  client: SlackClient,
  ctx: MirrorContext | null,
  state: CanvasMirrorState,
): Promise<{ state: CanvasMirrorState; changed: boolean }> {
  if (!state.canvasId || state.grantedPrincipals.length === 0) return { state, changed: false };
  const write = slackWriter(pass, ctx);
  let next = state;
  for (const principal of state.grantedPrincipals) {
    const result = await runAccessOp(pass, next, principal, "revoke", client, write);
    next = {
      ...next,
      grantedPrincipals: next.grantedPrincipals.filter((p) => !samePrincipal(p, principal)),
    };
    if (result.gone && ctx) throw result.gone;
  }
  return { state: next, changed: true };
}

/** An access call whose fence no longer holds. Nothing was sent. */
class AccessCallSkipped extends Error {
  constructor(readonly operations: readonly SystemOp[] = []) {
    super("canvas access call skipped");
    this.name = "AccessCallSkipped";
  }
}

function sourceChanged(): Error {
  return new CanvasMirrorSourceChangedError();
}

/**
 * The fence of one access call, in a transaction of its own. It takes the
 * sorted Canvas locks of the document's owner and of the candidate tasks read
 * just before, then the document FOR SHARE, then derives the context again.
 * Ref writers hold a task's Canvas lock and human attachment writers hold the
 * document FOR UPDATE, so neither changes the desired set under it. A candidate
 * that appeared without its lock throws: a Canvas lock is never taken late.
 * The call goes ahead only when its purpose still holds: a granted principal
 * is still desired; a revoked one is not, including the final withdrawn reason.
 */
async function assertAccessFence(
  pass: MirrorPass,
  ctx: AccessContext,
  principal: CanvasAccessPrincipal,
  intent: "grant" | "revoke",
  dispatch?: (tx?: DbTx, canvasTaskIds?: readonly string[]) => Promise<void>,
): Promise<void> {
  const [state] = await pass.db
    .select({ canvasId: integrationEntities.externalId })
    .from(documentBindings)
    .leftJoin(integrationEntities, eq(integrationEntities.id, documentBindings.integrationEntityId))
    .where(eq(documentBindings.id, ctx.binding.id));
  await withCanvasAccessState(
    pass.db,
    ctx.binding,
    state?.canvasId ?? null,
    async (tx, current) => {
      if (
        current.inventory.bindings.find((owner) => owner.id === pass.binding.id)
          ?.integrationEntityId !== pass.binding.integrationEntityId
      )
        throw new AccessCallSkipped();
      const desired = current.entitlements.desired;
      const restrictive =
        current.inventory.outstanding.some((entry) => !hasPrincipal(desired, entry)) ||
        current.inventory.readyGrants.some(
          (op) =>
            op.receipt.principalKind &&
            op.receipt.principalId &&
            !hasPrincipal(desired, principalOf(op.receipt.principalKind, op.receipt.principalId)),
        );
      const holds =
        intent === "grant"
          ? hasPrincipal(desired, principal) && !restrictive
          : !hasPrincipal(desired, principal);
      if (!holds) throw new AccessCallSkipped();
      if (dispatch) await dispatch(tx, current.entitlements.taskIds);
    },
    { workFence: pass.fence, allocationFence: true },
  );
}

/**
 * Calls for one principal's access change: the lease, then the access fence.
 * A grant that first settles an open revoke of the same principal runs that
 * revoke under the grant's fence.
 */
function accessWriter(
  pass: MirrorPass,
  ctx: AccessContext,
  principal: CanvasAccessPrincipal,
  intent: "grant" | "revoke",
  opts: Readonly<{ sourceFence?: MirrorContext }> = {},
): SlackWrite {
  return async <T>(
    call: () => Promise<T>,
    dispatch?: (tx?: DbTx, canvasTaskIds?: readonly string[]) => Promise<void>,
  ): Promise<T> => {
    if (
      !(await renewDueRowLease(
        pass.db,
        canvasBindingWorkLeaseColumns,
        pass.work.id,
        pass.fence.token,
        CANVAS_JOB_LEASE_MS,
      ))
    )
      throw leaseLost();
    // A conversion grant also needs the content fence: conversion must not
    // finish on a document version the pass did not load.
    if (opts.sourceFence) await withSourceFence(pass.db, opts.sourceFence);
    await assertAccessFence(pass, ctx, principal, intent, dispatch);
    return call();
  };
}

/**
 * Revoke half of the access phase, before any content write: revoke every
 * granted principal the context no longer desires, by kind then id. An open
 * revoke is sent again through its own receipt, including an empty desired set.
 * Definitely unsent undesired grants are superseded before restrictive work.
 */
async function revokeUndesired(
  pass: MirrorPass,
  client: SlackClient,
  ctx: AccessContext,
  state: CanvasMirrorState,
): Promise<{ state: CanvasMirrorState; changed: boolean }> {
  if (!state.canvasId) return { state, changed: false };
  const inventory = await readCanvasAccessInventory(pass.db, pass.binding, state.canvasId);
  let changed = false;
  const siblingOwners = [
    ...inventory.outstanding.filter((principal) => !hasPrincipal(ctx.desiredAccess, principal)),
    ...inventory.readyGrants.flatMap(({ receipt }) =>
      receipt.documentBindingId &&
      receipt.principalKind &&
      receipt.principalId &&
      !hasPrincipal(ctx.desiredAccess, principalOf(receipt.principalKind, receipt.principalId))
        ? [{ projectId: receipt.projectId, bindingId: receipt.documentBindingId }]
        : [],
    ),
  ];
  const owners = new Map<string, Set<string>>();
  for (const { bindingId, projectId } of siblingOwners) {
    if (bindingId === pass.binding.id) continue;
    const group = owners.get(projectId) ?? new Set<string>();
    group.add(bindingId);
    owners.set(projectId, group);
  }
  for (const [projectId, ids] of owners) {
    // Each original binding's existing receipt/work lease remains its only settlement authority.
    await wakeBindingWork(pass.db, { projectId, bindingIds: [...ids].sort(), workKind: "cleanup" });
    await wakeBindingWork(pass.db, {
      projectId,
      bindingIds: [...ids].sort(),
      workKind: "reconcile",
    });
    changed = true;
  }
  for (const op of inventory.readyGrants) {
    const kind = op.receipt.principalKind;
    const id = op.receipt.principalId;
    if (
      !kind ||
      !id ||
      op.receipt.documentBindingId !== pass.binding.id ||
      hasPrincipal(ctx.desiredAccess, principalOf(kind, id))
    )
      continue;
    await pass.db.transaction(async (tx) => {
      const current = await joinSystemOp(tx, pass.fence, op);
      if (current.status === "ready") await supersedeSystemOp(tx, pass.fence, current);
    });
    changed = true;
  }
  let next = state;
  for (const principal of inventory.outstanding) {
    if (principal.bindingId !== pass.binding.id || hasPrincipal(ctx.desiredAccess, principal))
      continue;
    const currentAccess = await readCanvasAccessInventory(pass.db, pass.binding, state.canvasId);
    if (!currentAccess.outstanding.some((entry) => samePrincipal(entry, principal))) continue;
    const result = await runAccessOp(
      pass,
      { ...next, generation: principal.generation },
      principal,
      "revoke",
      client,
      accessWriter(pass, ctx, principal, "revoke"),
    );
    if (result.gone) throw result.gone;
    if (result.skipped) continue;
    changed = true;
  }
  if (changed) {
    const remaining = await readCanvasAccessInventory(pass.db, pass.binding, state.canvasId);
    next = {
      ...next,
      grantedPrincipals: sortedPrincipals(
        remaining.outstanding
          .filter((row) => row.bindingId === pass.binding.id)
          .map((row) => principalOf(row.kind, row.id)),
      ),
    };
  }
  return { state: next, changed };
}

/** Discover conversion owners before the physical prefix; the final guard takes no locks. */
async function conversionAccessGuard(
  pass: MirrorPass,
  ctx: MirrorContext,
  state: CanvasMirrorState,
): Promise<CanvasProviderAttemptGuard> {
  const taskIds = contextCanvasTasks(ctx);
  const taskProjects = await pass.db
    .select({ id: tasks.id, projectId: tasks.projectId })
    .from(tasks)
    .where(inArray(tasks.id, taskIds));
  return {
    workFence: pass.fence,
    additionalTaskIds: taskIds,
    additionalProjectIds: [
      ...new Set([pass.projectId, ...taskProjects.map((row) => row.projectId)]),
    ],
    async assert(tx, current) {
      await assertSourceFence(tx, ctx);
      const [conversion] = await tx
        .select({
          generation: slackCanvasBindingState.generation,
          phase: slackCanvasBindingState.conversionPhase,
          observationId: slackCanvasBindingState.conversionObservationId,
        })
        .from(slackCanvasBindingState)
        .where(
          and(
            eq(slackCanvasBindingState.bindingId, pass.binding.id),
            eq(slackCanvasBindingState.projectId, pass.projectId),
          ),
        );
      const binding = current.inventory.bindings.find((owner) => owner.id === pass.binding.id);
      if (
        conversion?.generation !== state.generation ||
        conversion.phase !== "grant_unknown" ||
        conversion.observationId !== (state.editableConversion?.observationId ?? null) ||
        binding?.documentId !== ctx.document.id ||
        binding.integrationEntityId !== pass.binding.integrationEntityId ||
        binding.documentBindingRevision !== pass.binding.documentBindingRevision
      )
        throw sourceChanged();
      const currentProjects = await tx
        .select({ id: tasks.id, projectId: tasks.projectId })
        .from(tasks)
        .where(inArray(tasks.id, taskIds));
      if (
        currentProjects.length !== taskProjects.length ||
        currentProjects.some(
          (row) =>
            !taskProjects.some(
              (before) => before.id === row.id && before.projectId === row.projectId,
            ),
        )
      )
        throw sourceChanged();
    },
  };
}

/**
 * Grant every desired principal after content converges. Conversion first commits
 * grant_unknown and requires an actual source-fenced grant in this invocation.
 * A recovered grant can satisfy that requirement only through its own confirmed
 * receipt and step, with current physical access and causal witness revalidated.
 */
async function grantDesired(
  pass: MirrorPass,
  client: SlackClient,
  ctx: MirrorContext,
  state: CanvasMirrorState,
): Promise<{ state: CanvasMirrorState; changed: boolean }> {
  const conversionNeedsWrite =
    state.editableConversion?.phase === "grant_pending" ||
    state.editableConversion?.phase === "grant_unknown";
  if (!state.canvasId) return { state, changed: false };
  const canvasId = state.canvasId;
  let next = state;
  if (conversionNeedsWrite && next.editableConversion) {
    next = { ...next, editableConversion: { ...next.editableConversion, phase: "grant_unknown" } };
    if (!(await writeMirrorState(pass, next))) throw leaseLost();
  }
  const conversionGuard = conversionNeedsWrite
    ? await conversionAccessGuard(pass, ctx, next)
    : undefined;
  // This proof cannot survive a crash or qualify a grant confirmed by another invocation.
  const freshGrants = new Map<string, SystemOp>();
  const proofKey = (principal: CanvasAccessPrincipal) =>
    JSON.stringify([
      pass.binding.id,
      next.generation,
      pass.binding.accountId,
      pass.projectId,
      pass.binding.accountIntegrationId,
      pass.binding.projectIntegrationId,
      pass.binding.providerScopeId,
      pass.binding.integrationEntityId,
      canvasId,
      principal.kind,
      principal.id,
    ]);
  const rememberGrant = (result: AccessOpResult, principal: CanvasAccessPrincipal): boolean => {
    const proof = result.confirmedWrite;
    if (
      !proof?.step ||
      proof.status !== "confirmed" ||
      proof.receipt.state !== "confirmed" ||
      proof.step.state !== "confirmed" ||
      proof.receipt.documentBindingId !== pass.binding.id ||
      proof.receipt.accessGeneration !== next.generation ||
      proof.receipt.accountId !== pass.binding.accountId ||
      proof.receipt.projectId !== pass.projectId ||
      proof.receipt.accountIntegrationId !== pass.binding.accountIntegrationId ||
      proof.receipt.projectIntegrationId !== pass.binding.projectIntegrationId ||
      proof.receipt.providerScopeId !== pass.binding.providerScopeId ||
      proof.receipt.integrationEntityId !== pass.binding.integrationEntityId ||
      proof.receipt.targetKind !== "external" ||
      proof.receipt.target !== canvasId ||
      proof.step.providerTargetId !== canvasId ||
      proof.receipt.accessIntent !== "grant" ||
      proof.receipt.providerOperation !== "canvases.access.set" ||
      proof.receipt.principalKind !== principal.kind ||
      proof.receipt.principalId !== principal.id
    )
      return false;
    freshGrants.set(proofKey(principal), proof);
    return true;
  };
  const validatedConversionGrants = (guard: CanvasProviderAttemptGuard) =>
    withCanvasAccessState(
      pass.db,
      pass.binding,
      canvasId,
      async (tx, current) => {
        await guard.assert(tx, current);
        return new Set(
          ctx.desiredAccess
            .filter((principal) => {
              const proof = freshGrants.get(proofKey(principal));
              if (!proof?.step || !hasPrincipal(current.entitlements.desired, principal))
                return false;
              const stored = current.inventory.operations.find(
                (op) => op.receipt.id === proof.receipt.id && op.step?.id === proof.step?.id,
              );
              return (
                stored?.status === "confirmed" &&
                stored.receipt.state === "confirmed" &&
                stored.step?.state === "confirmed" &&
                canvasAccessWitnessMatches(stored, current.inventory.operations) &&
                current.inventory.effectiveAccess.some(
                  (entry) =>
                    entry.confirmed &&
                    !entry.unresolved &&
                    entry.target === canvasId &&
                    entry.accountId === pass.binding.accountId &&
                    entry.accountIntegrationId === pass.binding.accountIntegrationId &&
                    entry.providerScopeId === pass.binding.providerScopeId &&
                    samePrincipal(entry.principal, principal),
                )
              );
            })
            .map(proofKey),
        );
      },
      {
        workFence: pass.fence,
        additionalTaskIds: guard.additionalTaskIds,
        additionalProjectIds: guard.additionalProjectIds,
      },
    );
  let inventory = await readCanvasAccessInventory(pass.db, pass.binding, canvasId);
  let recovered = false;
  for (const op of inventory.operations
    .filter(
      (entry) =>
        entry.status === "dispatch_unknown" &&
        entry.receipt.documentBindingId === pass.binding.id &&
        entry.receipt.principalKind &&
        entry.receipt.principalId &&
        hasPrincipal(
          ctx.desiredAccess,
          principalOf(entry.receipt.principalKind, entry.receipt.principalId),
        ),
    )
    .sort((a, b) => a.receipt.id.localeCompare(b.receipt.id))) {
    const r = op.receipt;
    if (!r.principalKind || !r.principalId || r.accessGeneration === null || !r.accessIntent)
      continue;
    const principal = principalOf(r.principalKind, r.principalId);
    const result = await runAccessOp(
      pass,
      { ...next, generation: r.accessGeneration },
      principal,
      r.accessIntent,
      client,
      accessWriter(pass, ctx, principal, "grant", conversionNeedsWrite ? { sourceFence: ctx } : {}),
      conversionGuard,
    );
    if (result.gone) throw result.gone;
    if (result.skipped) {
      if (conversionNeedsWrite) throw sourceChanged();
      return { state: next, changed: recovered };
    }
    if (conversionNeedsWrite && r.accessIntent === "grant" && !result.confirmedWrite)
      throw sourceChanged();
    if (
      conversionNeedsWrite &&
      r.accessIntent === "grant" &&
      result.confirmedWrite?.receipt.id === r.id &&
      result.confirmedWrite.step?.id === op.step?.id
    )
      rememberGrant(result, principal);
    recovered = true;
  }
  if (recovered) inventory = await readCanvasAccessInventory(pass.db, pass.binding, canvasId);
  const qualified = conversionGuard ? await validatedConversionGrants(conversionGuard) : null;
  const pending = ctx.desiredAccess.filter((principal) => {
    if (qualified) return !qualified.has(proofKey(principal));
    return !inventory.effectiveAccess.some(
      (entry) =>
        entry.confirmed &&
        entry.target === canvasId &&
        entry.accountId === pass.binding.accountId &&
        entry.accountIntegrationId === pass.binding.accountIntegrationId &&
        entry.providerScopeId === pass.binding.providerScopeId &&
        samePrincipal(entry.principal, principal),
    );
  });
  if (pending.length === 0) return { state: next, changed: recovered };
  for (const principal of pending) {
    const result = await runAccessOp(
      pass,
      next,
      principal,
      "grant",
      client,
      accessWriter(pass, ctx, principal, "grant", conversionNeedsWrite ? { sourceFence: ctx } : {}),
      conversionGuard,
    );
    if (result.gone) throw result.gone;
    if (result.skipped) {
      if (conversionNeedsWrite) throw sourceChanged();
      continue;
    }
    if (conversionNeedsWrite && !rememberGrant(result, principal)) throw sourceChanged();
    if (!hasPrincipal(next.grantedPrincipals, principal))
      next = { ...next, grantedPrincipals: [...next.grantedPrincipals, principal] };
  }
  if (conversionGuard) {
    const confirmed = await validatedConversionGrants(conversionGuard);
    if (ctx.desiredAccess.some((principal) => !confirmed.has(proofKey(principal))))
      throw sourceChanged();
  }
  return { state: next, changed: true };
}

/**
 * Start editable conversion on the mirror's own binding: record the
 * conversion observation and write `grant_pending` in one transaction under
 * the work lease, the transaction that makes the binding pin its document.
 */
const CANVAS_CONVERSION_PROVENANCE = "slack_canvas_mirror_conversion";

async function prepareEditableConversion(
  pass: MirrorPass,
  client: SlackClient,
  ctx: MirrorContext,
  state: CanvasMirrorState,
): Promise<CanvasMirrorState> {
  if (!state.canvasId || state.editableConversion?.phase !== "import_required") return state;
  const { projectId } = pass;
  const binding = pass.binding;
  const entityId = binding.integrationEntityId;
  if (!entityId) throw new Error("canvas provider entity missing");
  const documentId = ctx.document.id;
  const downloaded = await client.canvasesDownloadHtml({ canvas_id: state.canvasId });
  const observation = parseCanvasObservation(downloaded.html, downloaded.title);
  const matchesCurrentDocument =
    observation.title === canvasTitleText(ctx.document.title) &&
    canvasSemanticHash(observation.markdown) ===
      canvasSemanticHash(renderCanvasDocument(ctx.document.body));
  const newObservationId = matchesCurrentDocument ? `document_observation_${ulid()}` : undefined;
  // The Canvas locks of owner and destination, sorted, precede the task row the
  // boundary locks and the lease's binding. The boundary publishes to the
  // destination task, which every context has, so a Library document converts
  // the same way as a task-owned one.
  const conversionBoundary = productionTaskEntityMutationBoundary(pass.db);
  const observationId = await conversionBoundary.settle(
    withCanvasDocumentLocks(
      pass.db,
      ctx.document,
      contextCanvasTasks(ctx),
      async (tx, ownerTaskId) => {
        try {
          await lockBindingAllocationDeletionFence(tx, pass.binding);
        } catch (error) {
          if (error instanceof ProjectDeletionFenceLostError) throw sourceChanged();
          throw error;
        }
        const [owner] = await tx
          .select({ taskId: documents.taskId })
          .from(documents)
          .where(eq(documents.id, documentId))
          .limit(1);
        if (owner?.taskId !== ownerTaskId) throw new CanvasDocumentOwnerChangedError();
        await assertSourceFence(tx, ctx);
        return conversionBoundary.mutateInTransaction(tx, ctx.destinationTaskId, async (tx) => {
          if (
            !(await lockBindingWorkLease(tx, pass.fence, {
              canvasTaskIds: [
                ...contextCanvasTasks(ctx),
                ...(ownerTaskId === null ? [] : [ownerTaskId]),
              ],
            }))
          )
            throw leaseLost();
          const [lockedOwner] = await tx
            .select({ taskId: documents.taskId })
            .from(documents)
            .where(eq(documents.id, documentId))
            .limit(1);
          if (lockedOwner?.taskId !== ownerTaskId) throw new CanvasDocumentOwnerChangedError();
          await tx
            .update(integrationEntities)
            .set({
              availability: "available",
              removedAt: null,
              cachedDisplayName: observation.title,
              updatedAt: new Date(),
            })
            .where(eq(integrationEntities.id, entityId));
          const [current] = await tx
            .select({ currentObservationId: documentBindings.currentObservationId })
            .from(documentBindings)
            .where(
              and(
                eq(documentBindings.id, binding.id),
                eq(documentBindings.projectId, projectId),
                eq(documentBindings.documentId, documentId),
              ),
            )
            .limit(1)
            .for("update");
          if (!current) throw new Error("canvas provider binding missing");
          // The mirror created this binding one-way; from here on it records the
          // editable conversion, the provenance the document's provider backing shows.
          await tx
            .update(documentBindings)
            .set({ creationProvenance: CANVAS_CONVERSION_PROVENANCE })
            .where(
              and(eq(documentBindings.id, binding.id), eq(documentBindings.projectId, projectId)),
            );
          const writePhase = async (value: string | null) => {
            if (
              !(await writeCanvasBindingState(
                tx,
                pass.fence,
                { projectId, bindingId: binding.id },
                {
                  conversionPhase: "grant_pending",
                  conversionObservationId: value,
                },
              ))
            )
              throw leaseLost();
          };
          if (current.currentObservationId) {
            await writePhase(current.currentObservationId);
            return { value: current.currentObservationId, sources: [] };
          }
          if (newObservationId) {
            const observationNumber = await allocateProjectOwnedSerial(
              tx,
              projectId,
              "observation",
            );
            await tx.insert(documentObservations).values({
              id: newObservationId,
              projectId,
              number: observationNumber,
              bindingId: binding.id,
              documentId,
              documentRevisionId: ctx.document.currentRevisionId,
              providerRevisionToken: observation.exactFingerprint,
              providerContentHash: observation.semanticFingerprint,
              providerMetadata: {
                exactFingerprint: observation.exactFingerprint,
                semanticFingerprint: observation.semanticFingerprint,
                blocks: observation.blocks.map((block) => ({ ...block })),
                losses: observation.losses.map((loss) => ({ ...loss })),
                unresolvedContainers: observation.unresolvedContainers,
              },
              cause: "canvas_conversion",
              providerActorExternalId: ctx.integration.botUserId,
              mappedUserId: null,
              observedAt: new Date(),
              verifiedCurrentAt: new Date(),
              availability: "available",
            });
          }
          await tx
            .update(documentBindings)
            .set({ currentObservationId: newObservationId ?? null })
            .where(
              and(eq(documentBindings.id, binding.id), eq(documentBindings.projectId, projectId)),
            );
          // The pointer was null above, so only a recorded observation changes it.
          if (newObservationId) {
            await armObservationInvalidationIntent(tx, {
              projectId,
              documentId,
              bindingId: binding.id,
              change: { kind: "advance", observationId: newObservationId },
            });
          }
          await writePhase(newObservationId ?? null);
          return {
            value: newObservationId ?? null,
            sources: newObservationId === undefined ? [] : ["document_observations"],
          };
        });
      },
    ),
    [ctx.destinationTaskId],
  );
  return {
    ...state,
    editableConversion: {
      phase: "grant_pending",
      ...(observationId ? { observationId } : {}),
    },
  };
}

/**
 * How long to wait before re-running a content operation that just repeated.
 *
 * The ordinary release schedules the next pass a second out, which is right for
 * a document making progress. A repeat is not progress: each one costs a
 * `canvases.edit` plus a full download, so they back off toward a minute while
 * the budget above decides whether to give up entirely.
 */
function contentRetryRelease(
  state: CanvasMirrorState,
  deps: CanvasMirrorDeps,
): { nextAttemptAt?: Date } {
  const count = state.contentAttempts?.count ?? 0;
  if (count <= 1) return {};
  const delay = Math.min(CONTENT_ATTEMPT_MAX_BACKOFF_MS, 1_000 * 2 ** (count - 1));
  return { nextAttemptAt: new Date((deps.now?.() ?? new Date()).getTime() + delay) };
}

async function applyOneContentOperation(
  pass: MirrorPass,
  client: SlackClient,
  ctx: MirrorContext,
  state: CanvasMirrorState,
  remote: RemoteSnapshot,
): Promise<{ state: CanvasMirrorState; changed: boolean }> {
  if (!state.canvasId) return { state, changed: false };
  const documentId = ctx.document.id;
  // Bound once: `state` is reassigned as the attempt budget is spent, which
  // otherwise re-widens `canvasId` back to `string | undefined` below.
  const canvasId = state.canvasId;
  const write = slackWriter(pass, ctx);
  const projectedTitle = canvasTitleText(ctx.document.title);
  const rendered = renderCanvasDocument(ctx.body);
  const desired = canvasSemanticHash(rendered);
  /**
   * Spend one unit of the repeat budget before running a content operation.
   *
   * Returns the quarantined state instead when the same operation has already
   * run `MAX_CONTENT_ATTEMPTS` times without moving the read-back, so a document
   * that cannot converge degrades loudly — with a notice naming it — rather than
   * looping and blocking the grant that publishes the canvas.
   */
  const spendAttempt = async (
    key: string,
  ): Promise<{ state: CanvasMirrorState; exhausted: boolean }> => {
    const previous = state.contentAttempts;
    const count = previous?.key === key ? previous.count + 1 : 1;
    if (count > MAX_CONTENT_ATTEMPTS) {
      console.warn("[slack-canvas] content operation never converged, quarantining", {
        documentId,
        key,
        attempts: previous?.count ?? 0,
        limit: MAX_CONTENT_ATTEMPTS,
      });
      let next = (await revokeIfNeeded(pass, client, ctx, state)).state;
      next = await setDegraded(
        pass,
        ctx,
        next,
        "quarantined",
        `unconverged_content_operation:${key}`,
        remote,
      );
      return { state: next, exhausted: true };
    }
    const next: CanvasMirrorState = { ...state, contentAttempts: { key, count } };
    if (!(await writeMirrorState(pass, next))) throw leaseLost();
    return { state: next, exhausted: false };
  };
  /** Converged: hand the budget back so the next real edit starts fresh. */
  const settled = async (): Promise<{ state: CanvasMirrorState; changed: boolean }> => {
    if (!state.contentAttempts) return { state, changed: false };
    const next: CanvasMirrorState = { ...state, contentAttempts: undefined };
    if (!(await writeMirrorState(pass, next))) throw leaseLost();
    return { state: next, changed: false };
  };
  // The canvas differs from the projection: a human edit, a stale write, or a
  // construct Slack renders differently from how it was sent. Whatever the
  // cause, the whole projection is resent, so no remote-only prose survives
  // and no block has to be addressed by id. A replace without a `section_id`
  // needs no container id either, which is why an unresolved table or quote
  // never blocks the mirror.
  if (remote.bodyHash !== desired) {
    const attempt = await spendAttempt(`replace:${desired}`);
    if (attempt.exhausted) return { state: attempt.state, changed: true };
    state = attempt.state;
    const allocated = await allocateContentOp(pass, state, "replace", { desiredHash: desired });
    const { op } = await writeContentOp(pass, ctx, write, allocated, canvasId, (attempt) =>
      client.canvasesEdit(
        {
          canvas_id: canvasId,
          changes: [
            { operation: "replace", document_content: { type: "markdown", markdown: rendered } },
          ],
        },
        attempt,
      ),
    );
    const after = await remoteSnapshot(client, canvasId);
    if (after.bodyHash === desired) await confirmOp(pass, op, canvasId);
    else await supersedeOp(pass, op);
    let next = state;
    if (after.bodyHash !== desired) {
      // One non-converging read-back is not proof the document is unmirrorable,
      // and quarantine is terminal. Spend a budget instead: the pass returns
      // `changed`, the document stays dirty, and the sweeper re-runs it.
      //
      // The retries are close together — the ordinary lease release schedules
      // the next pass a second out — and each costs a full-document
      // `canvasesEdit` plus a download. That is deliberate at this budget size:
      // three attempts inside a few seconds converge on a transient disagreement
      // while a genuinely unmirrorable document still reaches quarantine
      // promptly, rather than staying broken and silent for an hour first.
      const attempts = (next.unreconciledAttempts ?? 0) + 1;
      if (attempts < MAX_UNRECONCILED_ATTEMPTS) {
        next = { ...next, unreconciledAttempts: attempts };
        console.warn("[slack-canvas] reconcile did not converge, retrying", {
          documentId,
          attempts,
          limit: MAX_UNRECONCILED_ATTEMPTS,
          unresolvedContainers: after.observation.unresolvedContainers,
          losses: after.observation.losses,
          blocks: after.observation.blocks.length,
        });
        if (!(await writeMirrorState(pass, next))) throw leaseLost();
        return { state: next, changed: true };
      }
      next = (await revokeIfNeeded(pass, client, ctx, next)).state;
      next = await setDegraded(
        pass,
        ctx,
        next,
        "quarantined",
        "unreconciled_canvas_elements",
        after,
      );
      return { state: next, changed: true };
    }
    // Converged. Spend the budget back, and write 0 rather than deleting the
    // key so the reset is a value the next read can see.
    next = { ...next, unreconciledAttempts: 0 };
    if (!(await writeMirrorState(pass, next))) throw leaseLost();
    return { state: next, changed: true };
  }

  if (remote.title !== projectedTitle) {
    const attempt = await spendAttempt(`rename:${projectedTitle}`);
    if (attempt.exhausted) return { state: attempt.state, changed: true };
    state = attempt.state;
    const allocated = await allocateContentOp(pass, state, "rename", { title: projectedTitle });
    const { op } = await writeContentOp(pass, ctx, write, allocated, canvasId, (attempt) =>
      client.canvasesEdit(
        {
          canvas_id: canvasId,
          changes: [
            {
              operation: "rename",
              title_content: {
                type: "markdown",
                markdown: canvasTitleMarkdown(ctx.document.title),
              },
            },
          ],
        },
        attempt,
      ),
    );
    await confirmOp(pass, op, canvasId);
    const next: CanvasMirrorState = { ...state, title: projectedTitle };
    if (!(await writeMirrorState(pass, next))) throw leaseLost();
    return { state: next, changed: true };
  }
  return settled();
}

/**
 * The binding's Canvas belongs to a project integration the task no longer
 * uses. The binding retires, and its cleanup work revokes and deletes through
 * its own credential. The document's next binding, at the next lineage
 * generation, holds its create until that cleanup is done.
 */
async function rotateBinding(
  pass: MirrorPass,
  ctx: MirrorContext,
  state: CanvasMirrorState,
): Promise<void> {
  await handOffToNextBinding(pass, ctx.document.id, {
    carry: carriedState(state, "restart"),
    source: integrationSource(pass.binding, ctx.integration),
    targetVersion: pass.work.targetVersion ?? ctx.document.version,
    retire: { failureCode: "project_integration_changed" },
  });
}

/**
 * A binding that never got a Canvas moves to the task's integration by
 * replacement at the same generation: deleted and recreated when no receipt
 * names it, else removed and replaced under a suffixed id.
 */
async function replaceUnstartedBinding(
  pass: MirrorPass,
  ctx: MirrorContext,
  state: CanvasMirrorState,
): Promise<void> {
  const ids = { projectId: pass.projectId, bindingId: pass.binding.id };
  await handOffToNextBinding(pass, ctx.document.id, {
    carry: carriedState(state, "restart"),
    source: integrationSource(pass.binding, ctx.integration),
    targetVersion: pass.work.targetVersion ?? ctx.document.version,
    endBinding: async (tx) => {
      await supersedeOpenContentOps(tx, pass, state);
      if (await deleteUnstartedBinding(tx, ids)) return undefined;
      await removeBinding(tx, ids);
      return state.generation;
    },
  });
}

/**
 * The Canvas is gone: its binding and entity become `removed` and the
 * document continues on a new binding at the next lineage generation, which
 * re-arms the link and notice posts.
 */
async function replaceLostCanvas(
  pass: MirrorPass,
  ctx: MirrorContext,
  state: CanvasMirrorState,
): Promise<void> {
  await handOffToNextBinding(pass, ctx.document.id, {
    carry: carriedState(state, "lost"),
    source: integrationSource(pass.binding, ctx.integration),
    targetVersion: pass.work.targetVersion ?? ctx.document.version,
    ...(state.canvasId ? { canvasId: state.canvasId } : {}),
  });
}

async function processClaimedMirror(pass: MirrorPass): Promise<void> {
  const { db, deps } = pass;
  const derived = await deriveContext(db, pass.binding);
  let state = await loadMirrorState(pass);
  if (typeof derived === "string") {
    await processWithoutContext(pass, state, derived);
    return;
  }
  if (!derived.mirror) {
    await processWithoutContext(pass, state, "destination", derived.access);
    return;
  }
  const ctx = derived.mirror;
  const documentId = ctx.document.id;
  const client = (deps.clientFactory ?? defaultSlackClientFactory)(ctx.integration);
  const refChanged = state.refId !== ctx.ref.id;
  state = { ...state, refId: ctx.ref.id };
  // Restrictive work precedes every degraded/content/grant fast path.
  if (
    state.canvasId &&
    pass.binding.accountIntegrationId === ctx.integration.accountIntegrationId &&
    pass.binding.projectIntegrationId === ctx.integration.id
  ) {
    const revoked = await revokeUndesired(pass, client, ctx, state);
    state = revoked.state;
    if (revoked.changed) {
      await releasePass(pass);
      return;
    }
  }

  // A Canvas stays owned by the integration that created it. `loadContext`
  // resolves another one only when the binding's own is missing or disabled
  // and the document's project has a live reinstall in the same scope.
  if (
    pass.binding.projectIntegrationId !== ctx.integration.id ||
    pass.binding.accountIntegrationId !== ctx.integration.accountIntegrationId
  ) {
    if (state.canvasId) {
      await rotateBinding(pass, ctx, state);
      return;
    }
    // An ambiguous create stays ambiguous across an integration switch.
    if (state.status !== "ambiguous_create" && !(await hasUnknownCreate(pass, state))) {
      await replaceUnstartedBinding(pass, ctx, state);
      return;
    }
  }

  // A delete in flight is an interrupted re-mirror: finish it, then continue
  // on the next generation.
  if (
    state.canvasId &&
    (await openContentOps(db, pass, state)).some((op) => op.receipt.operation === "delete")
  ) {
    await deleteCanvasOp(pass, state, client, slackWriter(pass, null));
    await handOffToNextBinding(pass, documentId, {
      carry: carriedState(state, "restart"),
      source: integrationSource(pass.binding, ctx.integration),
      targetVersion: pass.work.targetVersion ?? ctx.document.version,
    });
    return;
  }

  if (state.status === "ambiguous_create" || state.status === "quarantined") {
    if (refChanged && !(await writeMirrorState(pass, state))) throw leaseLost();
    let noticeComplete = state.linkPending !== true;
    if (!noticeComplete) {
      noticeComplete = await safePostLink(
        db,
        ctx,
        state,
        state.status === "ambiguous_create" ? "ambiguous" : "quarantined",
        deps,
      ).catch(() => false);
      if (noticeComplete) {
        state = { ...state, linkPending: false };
        if (!(await writeMirrorState(pass, state))) throw leaseLost();
      }
    }
    await releasePass(
      pass,
      noticeComplete
        ? { clearVersion: ctx.document.version }
        : { nextAttemptAt: outboundRepairAt(deps) },
    );
    return;
  }
  if (
    state.status === "capability_unavailable" &&
    state.linkPending !== true &&
    state.nextProbeAt &&
    state.nextProbeAt.getTime() > passNow(pass).getTime()
  ) {
    await releasePass(pass, { nextAttemptAt: state.nextProbeAt });
    return;
  }

  const markdown = renderCanvasDocument(ctx.body);
  // The literal text Slack will store — see `canvasTitleText`. The create
  // request spells it with `canvasCreateTitle`.
  const projectedTitle = canvasTitleText(ctx.document.title);
  if (
    Array.from(markdown).length > CANVAS_CHANGE_LIMIT ||
    new TextEncoder().encode(markdown).byteLength > CANVAS_CHANGE_LIMIT
  ) {
    if (state.canvasId && state.grantedPrincipals.length > 0) {
      state = (await revokeIfNeeded(pass, client, ctx, state)).state;
    }
    state = await setDegraded(pass, ctx, state, "overflow", "document_too_large");
    await releasePass(
      pass,
      state.linkPending
        ? { nextAttemptAt: outboundRepairAt(deps) }
        : { clearVersion: ctx.document.version },
    );
    return;
  }

  // A create step left `dispatch_unknown` means a previous worker may have sent
  // the non-idempotent request. Quarantine; never guess and create again.
  // Accepted Slack-platform limit: if that request actually landed, its full
  // document body remains as an unshared bot-owned canvas that we cannot
  // discover or delete because Slack exposes neither create idempotency nor an
  // API for finding the unknown returned id.
  if (!state.canvasId && (await hasUnknownCreate(pass, state))) {
    state = await setDegraded(pass, ctx, state, "ambiguous_create", "create_outcome_unknown");
    await releasePass(
      pass,
      state.linkPending
        ? { nextAttemptAt: outboundRepairAt(deps) }
        : { clearVersion: ctx.document.version },
    );
    return;
  }

  if (!state.canvasId) {
    // One Canvas per document at a time: the replacement waits for the
    // previous binding's cleanup, which wakes this work when it finishes.
    const draining = await drainingSibling(pass, documentId);
    if (draining) {
      await releasePass(pass, {
        nextAttemptAt:
          draining === "retiring"
            ? new Date(passNow(pass).getTime() + CANVAS_ROTATION_RETRY_MS)
            : reprobeAt(pass),
      });
      return;
    }
    const allocated = await allocateContentOp(pass, state, "create", { title: projectedTitle });
    try {
      const { op, result: created } = await writeContentOp(
        pass,
        ctx,
        slackWriter(pass, ctx),
        allocated,
        null,
        (attempt) =>
          client.canvasesCreate(
            {
              title: canvasCreateTitle(ctx.document.title),
              document_content: { type: "markdown", markdown },
            },
            attempt,
          ),
        { deletionFence: true },
      );
      state = await attachCreatedCanvas(pass, state, op, created.canvasId, projectedTitle);
    } catch (error) {
      if (!(error instanceof Error)) throw new Error("non-error canvas create failure");
      if (isCapability(error)) {
        state = await setDegraded(pass, ctx, state, "capability_unavailable", error.code);
      } else if (isAmbiguous(error)) {
        state = await setDegraded(pass, ctx, state, "ambiguous_create", error.code);
      } else if (error instanceof SlackApiError && error.code === "canvas_too_large") {
        state = await setDegraded(pass, ctx, state, "overflow", error.code);
      } else {
        // Definitive rejection: the step is superseded so corrected code or
        // config can retry. Generic invalid_arguments is deliberately NOT a
        // plan gate.
        throw error;
      }
      await releasePass(
        pass,
        state.linkPending
          ? { nextAttemptAt: outboundRepairAt(deps) }
          : isCapability(error)
            ? { nextAttemptAt: reprobeAt(pass) }
            : { clearVersion: ctx.document.version },
      );
      return;
    }
  }

  if (!state.canvasId) throw new Error("canvas id missing after creation");
  const canvasId = state.canvasId;
  try {
    if (
      !(await renewDueRowLease(
        db,
        canvasBindingWorkLeaseColumns,
        pass.work.id,
        pass.fence.token,
        CANVAS_JOB_LEASE_MS,
      ))
    )
      throw leaseLost();
    const remote = await remoteSnapshot(client, canvasId);
    await settleUnknownContentOps(pass, state, remote);
    if (!(await writeMirrorState(pass, state))) throw leaseLost();

    const revoked = await revokeUndesired(pass, client, ctx, state);
    state = revoked.state;
    if (revoked.changed) {
      await releasePass(pass);
      return;
    }

    if (!state.editableConversion) {
      // Captured before the call so an edit Slack refused outright can hand the
      // convergence budget back; see `isEditingLocked`.
      const attemptsBeforeContent = state.contentAttempts;
      let changed: { state: CanvasMirrorState; changed: boolean };
      try {
        changed = await applyOneContentOperation(pass, client, ctx, state, remote);
      } catch (error) {
        if (!(error instanceof Error) || !isEditingLocked(error)) throw error;
        const refunded: CanvasMirrorState = { ...state, contentAttempts: attemptsBeforeContent };
        if (!(await writeMirrorState(pass, refunded))) throw leaseLost();
        await releasePass(pass, {
          nextAttemptAt: new Date(passNow(pass).getTime() + CANVAS_EDIT_LOCK_RETRY_MS),
        });
        return;
      }
      state = changed.state;
      if (changed.changed) {
        await releasePass(pass, contentRetryRelease(state, deps));
        return;
      }

      state = { ...state, editableConversion: { phase: "import_required" } };
      if (!(await writeMirrorState(pass, state))) throw leaseLost();
    }

    // One pass asks for each grant at most once. A fence-skipped grant is
    // superseded, and a second call would allocate and supersede another.
    let grantedInConversion = false;
    if (state.editableConversion) {
      state = await prepareEditableConversion(pass, client, ctx, state);
      const granted = await grantDesired(pass, client, ctx, state);
      grantedInConversion = true;
      state = granted.state;
      const currentConversion = state.editableConversion;
      if (!currentConversion) throw new Error("canvas conversion state missing");
      if (currentConversion.phase !== "editable") {
        await promoteBindingLive(db, { projectId: pass.projectId, bindingId: pass.binding.id });
        const pull = await pullEditableSlackCanvas(
          db,
          { projectId: pass.projectId, documentId, force: true, actor: { kind: "system" } },
          {
            readDocument: ({ scope, entity }, attempt) =>
              readSlackCanvasDownloadWithClient(
                client,
                ctx.integration.botUserId,
                scope,
                entity,
                attempt,
              ),
          },
        );
        if (pull.kind === "busy" || pull.kind === "not_provider_backed") {
          throw new Error("canvas conversion final read unavailable");
        }
        state = { ...state, editableConversion: { ...currentConversion, phase: "editable" } };
        if (!(await writeMirrorState(pass, state))) throw leaseLost();
        if (pull.kind === "content_changed") {
          await releasePass(pass);
          return;
        }
      }
    }

    if (!grantedInConversion) {
      const granted = await grantDesired(pass, client, ctx, state);
      state = granted.state;
      if (granted.changed) {
        await releasePass(pass);
        return;
      }
    }

    await remoteSnapshot(client, canvasId);
    state = {
      ...state,
      status: "active",
      mirroredRevisionId: ctx.document.currentRevisionId,
      title: projectedTitle,
      linkPending: true,
      reason: undefined,
      nextProbeAt: undefined,
    };
    if (!(await writeMirrorState(pass, state))) throw leaseLost();
    const noticeComplete = await safePostLink(db, ctx, state, "canvas", deps).catch((error) => {
      console.warn("[slack-canvas] link delivery pending", {
        documentId,
        error: error instanceof Error ? error.name : "unknown",
      });
      return false;
    });
    if (noticeComplete) {
      state = { ...state, linkPending: false };
      if (!(await writeMirrorState(pass, state))) throw leaseLost();
    }
    await releasePass(
      pass,
      noticeComplete
        ? { clearVersion: ctx.document.version }
        : { nextAttemptAt: outboundRepairAt(deps) },
    );
  } catch (error) {
    if (!(error instanceof Error)) throw new Error("non-error canvas mirror failure");
    if (isCanvasGone(error)) {
      // A lookup/read can report canvas_not_found spuriously. Never forget a
      // known grant without first issuing the restrictive revoke. If the
      // canvas is truly gone Slack may repeat the same idempotent gone code;
      // otherwise this removes the access before we replace the projection.
      const granted = await readGrantedPrincipals(db, {
        projectId: pass.projectId,
        bindingId: pass.binding.id,
        generation: state.generation,
      });
      const write = slackWriter(pass, null);
      for (const principal of granted) {
        await runAccessOp(
          pass,
          state,
          principalOf(principal.kind, principal.id),
          "revoke",
          client,
          write,
        );
      }
      await replaceLostCanvas(pass, ctx, state);
      return;
    }
    if (isCapability(error)) {
      if (state.canvasId && state.grantedPrincipals.length > 0) {
        try {
          state = (await revokeIfNeeded(pass, client, ctx, state)).state;
        } catch (revokeError) {
          console.warn(
            "[slack-canvas] capability failure left restrictive access inventory for a later revoke",
            {
              documentId,
              error: revokeError instanceof Error ? revokeError.name : "unknown",
            },
          );
        }
      }
      state = await setDegraded(pass, ctx, state, "capability_unavailable", error.code);
      await releasePass(pass, {
        nextAttemptAt: state.linkPending ? outboundRepairAt(deps) : reprobeAt(pass),
      });
      return;
    }
    if (error instanceof SlackApiError && error.code === "canvas_too_large") {
      if (state.canvasId && state.grantedPrincipals.length > 0) {
        state = (await revokeIfNeeded(pass, client, ctx, state)).state;
      }
      state = await setDegraded(pass, ctx, state, "overflow", error.code);
      await releasePass(
        pass,
        state.linkPending
          ? { nextAttemptAt: outboundRepairAt(deps) }
          : { clearVersion: ctx.document.version },
      );
      return;
    }
    throw error;
  }
}

/**
 * Record a created Canvas in one transaction: its entity, the confirmed
 * create step, the binding pointing at the entity, and the title.
 */
async function attachCreatedCanvas(
  pass: MirrorPass,
  state: CanvasMirrorState,
  op: SystemOp,
  canvasId: string,
  title: string,
): Promise<CanvasMirrorState> {
  const binding = pass.binding;
  const providerScopeId = binding.providerScopeId;
  const accountIntegrationId = binding.accountIntegrationId;
  if (!providerScopeId || !accountIntegrationId)
    throw new Error("canvas binding has no provider scope");
  const entityId = await pass.db.transaction(async (tx) => {
    // The lease takes the Canvas lock and the binding before the entity row.
    if (!(await lockBindingWorkLease(tx, pass.fence))) throw leaseLost();
    const [entity] = await tx
      .insert(integrationEntities)
      .values({
        id: `integration_entity_${ulid()}`,
        accountId: binding.accountId,
        providerScopeId,
        accountIntegrationId,
        entityKind: "document",
        externalId: canvasId,
        availability: "available",
        cachedDisplayName: title,
      })
      .onConflictDoUpdate({
        target: [
          integrationEntities.providerScopeId,
          integrationEntities.entityKind,
          integrationEntities.externalId,
        ],
        set: { availability: "available", removedAt: null, cachedDisplayName: title },
      })
      .returning();
    if (!entity) throw new Error("canvas provider entity missing");
    await confirmSystemOp(tx, pass.fence, { op, confirmedProviderIdentity: canvasId });
    const ids = { projectId: pass.projectId, bindingId: binding.id };
    if (
      !(await attachBindingEntity(tx, {
        ...ids,
        providerScopeId,
        integrationEntityId: entity.id,
      }))
    )
      throw new Error("canvas binding changed during create");
    if (
      !(await writeCanvasBindingState(tx, pass.fence, ids, {
        title,
        mirrorStatus: "provisioning",
      }))
    )
      throw leaseLost();
    return entity.id;
  });
  pass.binding = { ...binding, integrationEntityId: entityId };
  return { ...state, canvasId, status: "provisioning", title };
}

/**
 * Cleanup work of a retiring binding: one revoke per pass while any
 * principal is granted, then the delete. Without a live integration the
 * binding waits as `cleanup_unavailable` for the capability reprobe. Done,
 * it wakes the reconcile work of the document's other bindings.
 */
async function processCleanupWork(pass: MirrorPass): Promise<void> {
  const { db, projectId, binding } = pass;
  const ids = { projectId, bindingId: binding.id };
  if (binding.state !== "retiring" && binding.state !== "cleanup_unavailable") {
    await deleteBindingWork(db, pass.fence);
    return;
  }
  const integration = binding.projectIntegrationId
    ? await loadLiveBindingRuntime(db, binding.projectIntegrationId, projectId)
    : null;
  if (!integration) {
    await db.transaction(async (tx) => {
      if (!(await lockBindingWorkLease(tx, pass.fence))) throw leaseLost();
      if (
        await markBindingCleanupUnavailable(tx, {
          ...ids,
          failureCode: "previous_integration_disabled_or_missing",
        })
      )
        await bumpBindingDocumentCards(tx, pass);
    });
    await releasePass(pass, { nextAttemptAt: reprobeAt(pass) });
    return;
  }
  if (binding.state === "cleanup_unavailable") {
    await db.transaction(async (tx) => {
      if (!(await lockBindingWorkLease(tx, pass.fence))) throw leaseLost();
      if (await retireBinding(tx, { ...ids, failureCode: null }))
        await bumpBindingDocumentCards(tx, pass);
    });
  }
  const state = await loadMirrorState(pass);
  if (state.canvasId) {
    const client = (pass.deps.clientFactory ?? defaultSlackClientFactory)(integration);
    const write = slackWriter(pass, null);
    const inventory = await readCanvasAccessInventory(db, binding, state.canvasId);
    for (const op of inventory.readyGrants)
      if (op.receipt.documentBindingId === binding.id) await supersedeOp(pass, op);
    const [principal] = inventory.outstanding.filter((row) => row.bindingId === binding.id);
    if (principal) {
      await runAccessOp(
        pass,
        { ...state, generation: principal.generation },
        principal,
        "revoke",
        client,
        write,
      );
      await releasePass(pass);
      return;
    }
    await deleteCanvasOp(pass, state, client, write);
  }
  await db.transaction(async (tx) => {
    if (!(await lockBindingWorkLease(tx, pass.fence))) throw leaseLost();
    await removeBinding(tx, ids);
    await deleteBindingWork(tx, pass.fence);
    if (binding.documentId === null) return;
    const siblings = await tx
      .select({ id: documentBindings.id })
      .from(documentBindings)
      .where(
        and(
          eq(documentBindings.projectId, projectId),
          eq(documentBindings.documentId, binding.documentId),
          ne(documentBindings.state, "removed"),
          canvasMirrorBindingSql(),
        ),
      );
    await wakeBindingWork(tx, {
      projectId,
      bindingIds: siblings.map((row) => row.id),
      workKind: "reconcile",
    });
    await bumpPublishedResultCardsForDocument(tx, binding.documentId);
  });
}

async function processClaimedWork(
  db: AppDb,
  work: BindingWorkRow,
  deps: CanvasMirrorDeps,
  fence: CanvasWorkFence,
): Promise<void> {
  await reconcileCanvasNoticeWithdrawals(db, work.bindingId);
  const [row] = await db
    .select({
      binding: documentBindings,
      mirror: canvasMirrorBindingSql().mapWith(Boolean),
      taskId: documents.taskId,
    })
    .from(documentBindings)
    .leftJoin(
      documents,
      and(
        eq(documents.id, documentBindings.documentId),
        eq(documents.projectId, documentBindings.projectId),
      ),
    )
    .where(
      and(eq(documentBindings.id, work.bindingId), eq(documentBindings.projectId, work.projectId)),
    )
    .limit(1);
  const binding = row?.binding;
  // Work on a binding that is not a Canvas mirror has nothing to reconcile
  // here. A mirror binding whose state row was never written (a crash between
  // its insert and the state insert) still counts through its provenance.
  const mirror =
    row?.mirror === true ||
    (binding?.origin === "owned" &&
      (binding.creationProvenance === CANVAS_MIRROR_CREATION_PROVENANCE ||
        binding.creationProvenance === CANVAS_CONVERSION_PROVENANCE));
  if (!binding || binding.state === "removed" || !mirror) {
    await deleteBindingWork(db, fence);
    return;
  }
  // Retention can mark a queued claim abandoned before its handler starts.
  const [currentWork] = await db
    .select({ abandon: documentBindingWork.abandon })
    .from(documentBindingWork)
    .where(
      and(
        eq(documentBindingWork.id, work.id),
        eq(documentBindingWork.leaseToken, fence.token),
        sql`${documentBindingWork.leaseExpiresAt} > CURRENT_TIMESTAMP`,
      ),
    )
    .limit(1);
  if (!currentWork) return;
  work = { ...work, abandon: currentWork.abandon };
  const beforeAttempt = canvasLeaseAttempt(db, canvasBindingWorkLeaseColumns, work.id, fence.token);
  const clientFactory = deps.clientFactory ?? defaultSlackClientFactory;
  const fencedDeps = {
    ...deps,
    clientFactory: (integration: IntegrationRow) =>
      withCanvasLeaseClient(
        withSlackExternalClient(
          db,
          { ...integration, id: integration.accountIntegrationId },
          "slack_canvas_sync",
          clientFactory(integration),
          {
            workKind: "document_binding_work",
            workId: work.id,
            projectId: work.projectId,
            taskId: row.taskId,
            leaseToken: fence.token,
            firstFailedAt: work.firstFailedAt,
            now: deps.now?.(),
          },
        ),
        beforeAttempt,
        async () => {
          const [entity] = binding.integrationEntityId
            ? await db
                .select({ externalId: integrationEntities.externalId })
                .from(integrationEntities)
                .where(eq(integrationEntities.id, binding.integrationEntityId))
            : [];
          const canvasId = entity?.externalId ?? null;
          const lease = await beginCanvasProviderDispatch(
            db,
            binding,
            canvasId,
            {
              kind: "canvas_work",
              id: work.id,
              bindingId: binding.id,
              leaseToken: fence.token,
            },
            {
              accountIntegrationId: integration.accountIntegrationId,
              projectIntegrationId: integration.id,
              lifecycleRevision: integration.lifecycleRevision,
              accessRevision: integration.accessRevision,
              bindingRevision: integration.bindingRevision,
            },
          );
          return canvasProviderAttempt(db, binding, canvasId, lease);
        },
      ),
  };
  const pass: MirrorPass = {
    db,
    projectId: work.projectId,
    binding,
    fence,
    work,
    deps: fencedDeps,
  };
  if (work.workKind === "cleanup") {
    await processCleanupWork(pass);
    return;
  }
  // A draining binding is its cleanup work's alone.
  if (binding.state === "retiring" || binding.state === "cleanup_unavailable") {
    await deleteBindingWork(db, fence);
    return;
  }
  await processClaimedMirror(pass);
}

export const canvasBindingWorkLeaseColumns = {
  table: documentBindingWork,
  idColumn: documentBindingWork.id,
  dueColumn: documentBindingWork.nextAttemptAt,
  claimTokenColumn: documentBindingWork.leaseToken,
  rowLock: "update" as const,
  claimUntilColumn: documentBindingWork.leaseExpiresAt,
};

function canvasBindingWorkClaimInput(
  now: Date,
  excludeWorkIds: string[],
  excludeDocumentIds: string[],
) {
  return {
    token: ulid(),
    workKinds: ["reconcile", "cleanup"] as const,
    now,
    debounceMs: CANVAS_MIRROR_DEBOUNCE_MS,
    maxWaitMs: CANVAS_MIRROR_MAX_WAIT_MS,
    leaseMs: CANVAS_JOB_LEASE_MS,
    excludeWorkIds,
    excludeDocumentIds,
  };
}

export function canvasBindingWorkCandidatesQuery(
  db: AppDb,
  now: Date,
  excludeWorkIds: string[],
  excludeDocumentIds: string[],
  lock = true,
) {
  return bindingWorkCandidatesQuery(
    db,
    canvasBindingWorkClaimInput(now, excludeWorkIds, excludeDocumentIds),
    lock,
  );
}

export function leaseCanvasBindingWorkCandidateQuery(db: AppDb, id: string) {
  return leaseBindingWorkCandidateQuery(db, canvasBindingWorkClaimInput(new Date(), [], []), id);
}

export async function claimCanvasBindingWork(
  db: AppDb,
  options: DueWorkClaimOptions,
  signal?: AbortSignal,
): Promise<BindingWorkRow[]> {
  const rows: BindingWorkRow[] = [];
  const handledDocuments: string[] = [];
  try {
    while (rows.length < options.limit) {
      signal?.throwIfAborted();
      const claim = await claimDueBindingWorkWithDocument(
        db,
        canvasBindingWorkClaimInput(
          options.now ?? new Date(),
          rows.map((row) => row.id),
          handledDocuments,
        ),
        signal,
      );
      if (!claim) break;
      rows.push(claim.work);
      if (claim.documentId) handledDocuments.push(claim.documentId);
    }
  } catch (error) {
    if (rows.length === 0) throw error;
    const failure = asError(error);
    if (options.onPartialError) options.onPartialError(failure);
    else console.error("[due-work] slack-canvas-binding-work:", failure);
  }
  return rows;
}

/** Preserve dirty/version-aware release and backoff inside the existing work lease protocol. */
export async function runClaimedCanvasBindingWork(
  db: AppDb,
  work: BindingWorkRow,
  deps: CanvasMirrorDeps = {},
): Promise<void> {
  const fence: CanvasWorkFence = {
    workId: work.id,
    token: work.leaseToken ?? "",
    releasedExternalBlock: false,
  };
  try {
    await processClaimedWork(db, work, deps, fence);
  } catch (error) {
    if (error instanceof CanvasLeaseLostError) return;
    if (error instanceof SlackExternalAdmissionSuperseded || isCanvasAccessCleanupPending(error)) {
      await releaseBindingWork(db, fence, {
        preserveFailure: error instanceof SlackExternalAdmissionSuperseded,
      }).catch(() => undefined);
      return;
    }
    if (
      error instanceof CanvasMirrorSourceChangedError ||
      error instanceof CanvasAccessDiscoveryChanged ||
      error instanceof CanvasDocumentOwnerChangedError
    ) {
      await releaseBindingWork(db, fence).catch(() => undefined);
      return;
    }
    const code =
      error instanceof SlackApiError ? error.code : error instanceof Error ? error.name : "unknown";
    console.warn("[slack-canvas] mirror pass failed", {
      bindingId: work.bindingId,
      workKind: work.workKind,
      error: code,
    });
    await releaseFailedBindingWork(db, fence, {
      firstFailedAt:
        (error instanceof Error
          ? externalFailureFromError(error)?.admission.firstFailedAt
          : null) ?? work.firstFailedAt,
      terminalCode:
        classifyExternalFailure(error instanceof Error ? error : {}).disposition === "unit"
          ? "external_unit_failed"
          : "external_cause_blocked",
      terminal:
        ["access", "unit"].includes(
          classifyExternalFailure(error instanceof Error ? error : {}).disposition,
        ) ||
        (error instanceof Error && error.name === "ExternalCauseBlockedError"),
      failureCount: work.failureCount,
      claimedWrittenAt: work.writtenAt,
      now: deps.now?.() ?? new Date(),
      errorCode: code,
    }).catch(() => undefined);
  } finally {
    if (fence.releasedExternalBlock) await settleReleasedSlackBlock(db, work.id);
  }
}
