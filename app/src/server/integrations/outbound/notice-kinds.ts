import type { AppDb } from "@/server/db/client";
import type { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { Tx } from "@/server/task-state/tx";
import type { OutboxResultSnapshot } from "@/server/db/json-types";
import type { OutboxRow } from "../routing/registry";
import { OutboxError } from "./errors";
import { ensureRoutingProviders } from "../routing/providers";

export interface NoticeRef {
  kind: string;
  data: JsonValue;
}
export interface NoticePresentation {
  text: string;
  result?: OutboxResultSnapshot;
  providerData?: JsonValue;
}
export interface NoticeContext {
  op: OutboxRow;
  data: JsonValue;
  prepared?: object;
}
/** Provider-confirmed evidence only; an unknown outcome never reaches this callback. */
export interface NoticeConfirmedOutcome {
  settlement: "dispatch" | "reconcile";
  providerMessageId: string | null;
  receipt: OutboxRow["receipt"];
}
export type NoticeRenderer = (tx: Tx, input: NoticeContext) => Promise<NoticePresentation>;
export interface OutboundNoticeKind {
  kind: string;
  payloadSchema: z.ZodType<JsonValue>;
  disclosure: "content_free" | "result";
  /** Optional provider evidence, prepared outside the send transaction; never persisted. */
  prepare?(db: AppDb, input: NoticeContext): Promise<object | undefined>;
  /** Registered root owns its complete advisory/account prefix before generic authority. No I/O. */
  rootPrelock?(tx: Tx, input: NoticeContext): Promise<void>;
  /** Authority resources precede task/channel/outbox locks. No provider I/O. */
  prelock?(tx: Tx, input: NoticeContext): Promise<void>;
  /** Rechecked under the provider send-authority fence. */
  authorize(tx: Tx, input: NoticeContext): Promise<boolean>;
  render: NoticeRenderer;
  /**
   * Called atomically with confirmed settlement, including a late success after
   * authority withdrawal. Persist cleanup identity only; no authorization or I/O.
   */
  recordOutcome?(tx: Tx, input: NoticeContext & { outcome: NoticeConfirmedOutcome }): Promise<void>;
  /** Keep this exact receipt/DTO only while its registered remote cleanup is unsettled. */
  retainForCleanup?(tx: Tx, input: NoticeContext): Promise<boolean>;
  /** Reuse the registered exact-post withdrawal for grant-backed cleanup too. */
  enqueueCleanup?(tx: Tx, input: NoticeContext): Promise<OutboxRow>;
  /** A delete-only kind names its original registered notice kind. */
  cleanupOf?: string;
  /** Read-only durable provenance check; permits withdrawal/read reconciliation, never a new post. */
  authorizeHistoricalOutcome?: (
    tx: Tx,
    input: NoticeContext & { purpose: "delete" | "reconcile" },
  ) => Promise<boolean>;
}
const kinds = new Map<string, OutboundNoticeKind>();
const renderers = new Map<string, NoticeRenderer>();
export function registerOutboundNoticeKind(kind: OutboundNoticeKind): void {
  if (kind.cleanupOf && (kind.disclosure !== "content_free" || !kind.authorizeHistoricalOutcome))
    throw new Error("Registered notice cleanup requires content-free historical provenance");
  if (kinds.has(kind.kind)) throw new Error("duplicate outbound notice kind");
  kinds.set(kind.kind, kind);
}
export function registerOutboundNoticeRenderer(
  kind: string,
  provider: string,
  render: NoticeRenderer,
): void {
  const key = `${kind}:${provider}`;
  if (renderers.has(key)) throw new Error("duplicate outbound notice renderer");
  renderers.set(key, render);
}
export function readOutboundNotice(op: Pick<OutboxRow, "payload">) {
  ensureRoutingProviders();
  const notice = op.payload.notice;
  if (!notice) return null;
  const kind = kinds.get(notice.kind);
  const parsed = kind?.payloadSchema.safeParse(notice.data);
  if (!kind || !parsed?.success) throw new OutboxError("invalid_payload");
  return { kind, data: parsed.data };
}
export async function prepareOutboundNoticeEvidence(
  db: AppDb,
  op: OutboxRow,
): Promise<object | undefined> {
  const notice = readOutboundNotice(op);
  return notice?.kind.prepare?.(db, { op, data: notice.data });
}
/** A registered root must establish actual account lock evidence, not a caller-controlled bypass. */
export async function prelockOutboundNoticeRoot(
  tx: Tx,
  op: OutboxRow,
  prepared?: object,
): Promise<boolean> {
  const notice = readOutboundNotice(op);
  if (!notice?.kind.rootPrelock) return false;
  await notice.kind.rootPrelock(tx, { op, data: notice.data, prepared });
  return true;
}
export async function prelockOutboundNotice(
  tx: Tx,
  op: OutboxRow,
  prepared?: object,
): Promise<void> {
  const notice = readOutboundNotice(op);
  if (notice) await notice.kind.prelock?.(tx, { op, data: notice.data, prepared });
}
export async function prepareOutboundNotice(
  tx: Tx,
  op: OutboxRow,
  prepared?: object,
): Promise<NoticePresentation | undefined> {
  const notice = readOutboundNotice(op);
  if (!notice) return;
  const context = { op, data: notice.data, prepared };
  if (!(await notice.kind.authorize(tx, context)))
    throw new OutboxError("destination_unauthorized");
  return (
    renderers.get(`${notice.kind.kind}:${op.destination.connection.provider}`) ?? notice.kind.render
  )(tx, context);
}

/** The existing outbox receipt is the sole send/reconcile ledger. */
export async function recordOutboundNoticeOutcome(
  tx: Tx,
  op: OutboxRow,
  outcome: NoticeConfirmedOutcome,
): Promise<void> {
  const notice = readOutboundNotice(op);
  if (notice) await notice.kind.recordOutcome?.(tx, { op, data: notice.data, outcome });
}

/** Registered sensitive notices retain their existing ledger row until remote cleanup confirms. */
export async function retainOutboundNoticeForCleanup(tx: Tx, op: OutboxRow): Promise<boolean> {
  const notice = readOutboundNotice(op);
  return notice?.kind.retainForCleanup?.(tx, { op, data: notice.data }) ?? false;
}

/** Declaration only; the durable proof is checked before any historical provider operation. */
export function isRegisteredNoticeCleanup(op: Pick<OutboxRow, "op" | "payload">): boolean {
  return op.op === "delete" && Boolean(readOutboundNotice(op)?.kind.cleanupOf);
}

/** No provider I/O or locks: callers acquire their normal provider/task/channel prefix. */
export async function authorizeOutboundNoticeHistoricalOutcome(
  tx: Tx,
  op: OutboxRow,
  purpose: "delete" | "reconcile",
): Promise<boolean> {
  const notice = readOutboundNotice(op);
  if (!notice || (purpose === "delete" && !isRegisteredNoticeCleanup(op))) return false;
  return notice.kind.authorizeHistoricalOutcome?.(tx, { op, data: notice.data, purpose }) ?? false;
}

/** Retry the entire root preparation, never acquire newly discovered earlier locks late. */
export class OutboundNoticeDiscoveryChanged extends Error {}
