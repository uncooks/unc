import { z } from "zod";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";
import { maintenanceMode, requireMaintenanceSend } from "./maintenance";
import { PINNED_PUBLICATION_CAPABILITY } from "./protocol";
import {
  pinnedSocketPolicy,
  executeDispatchPolicy,
  validateDispatchPolicy,
} from "./dispatch-policy";
import { safeGitPatVerificationAck } from "./git-pat-ack";
import {
  verifyTrusteeAdmission,
  sameTrusteeIdentity,
  type TrusteeIdentity,
} from "@/server/kbs/trustee-verifier";
import { sharedSourceAdmission } from "./source-admission";
import { RuntimeAlreadyConnectedError, StaleAdmissionError } from "@/server/kbs/admission-errors";
import { finalizeRuntimeCompletion } from "./completion-finalizer";
import { restoreRuntimeRelayError } from "@/server/replica/runtime";
import { drainTaskTelemetryPublications } from "@/server/engine/task-telemetry-publication";
import { advanceRuntimeSignalPrefix } from "./state-stream-order";
import {
  RuntimeSignalLanes,
  RuntimeSignalPrefix,
  RUNTIME_SIGNAL_BARRIER,
  type OrderedFrame,
  type RuntimeSignalCoalescing,
} from "./signal-lanes";
import type { RuntimeSignalAck, RuntimeSignalOutcome } from "./signal-execution";
import { runtimeReplicaPort, type RuntimePresence } from "@/server/replica/runtime-port";
import { noteRuntimeCommandFrame } from "@/server/replica/publication-gate";
import type { BeforeRuntimeDispatch, RuntimeDispatchFence } from "./dispatch-policy";
import {
  CommandAckLostError,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
  CommandAckTimeoutError,
  RuntimeDrainingError,
  RuntimeSocketOnAnotherReplicaError,
} from "./command-errors";
export {
  CommandAckLostError,
  CommandNotDispatchedError,
  CommandPayloadTooLargeError,
  CommandAckTimeoutError,
  RuntimeSocketOnAnotherReplicaError,
} from "./command-errors";
import { assertRuntimeIoOutsideTransaction } from "@/server/db/transaction-scope";
import type { IncomingMessage, Server } from "node:http";
import type { BlockList } from "node:net";
import type { Duplex } from "node:stream";
import { WebSocket, WebSocketServer } from "ws";
import { createWsHeartbeatSweep, startWsHeartbeat } from "@/server/ws-heartbeat";
import type {
  AdmissionProofMessage,
  HandshakeAckMessage,
  CommandAckMessage,
  ControlPlaneToRuntimeMessage,
  RuntimeSignal,
} from "@/server/runtime/protocol";
import {
  MAX_SERIALIZED_RUNTIME_COMMAND_BYTES,
  hasOrderedProjectionStateIdentity,
  isOrderedProjectionStateSignal,
  isEphemeralRuntimeTelemetrySignal,
  describeInvalidRuntimeFrame,
  parseInboundFromRuntime,
  pinnedPushCapability,
  providerOperationCapability,
  BRANCH_RULE_CREDENTIALS_CAPABILITY,
  RUNTIME_PROTOCOL_VERSION,
  serializeControlPlaneMessage,
  serializeHandshakeAck,
  tokenRefreshAckSchema,
  serializeSignalAck,
  serializeSignalReject,
  SIGNAL_REJECT_MAX_REASON_CHARS,
  type SignalRejectMessage,
} from "@/server/runtime/protocol";
import { isJsonObject, type JsonValue } from "@/lib/json-value";
import { tracer, recordError, recordSpanError } from "@/server/tracing";
import { SpanStatusCode, type Span } from "@opentelemetry/api";
import { eq } from "drizzle-orm";
import { getAdmissionDb, getDb } from "@/server/db/client";
import { isRuntimeConnectedDb } from "@/server/runtime/presence";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { dbCauseSuffix, dbErrorLogText } from "@/server/db/error";
import { agents, tasks, type AgentState, type TaskKind } from "@/server/db/schema";
import { activeAgentsSnapshotDigest } from "@/server/runtime/snapshot-digest";
import { logStateDecision } from "@/server/logging/state-decisions";
import {
  sessionAuthority,
  SessionSupersededError,
  type SessionAuthority,
} from "@/server/runtime/session-authority";
import { serverEnv } from "@/env/server";
import { KbsUnavailableError } from "@/server/kbs/master-key";
import {
  DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
  guardUpgradeSocket,
  refuseRuntimeUpgrade,
  resolveRuntimeSource,
  RUNTIME_WS_MAX_PAYLOAD_BYTES,
  RuntimeEarlyAckBudget,
  RuntimePreAuthGate,
  RuntimeSocketFlow,
  RuntimeWsAdmission,
  RuntimeWsReservation,
  type PreAuthFrameKind,
  type RuntimeWsAdmissionLimits,
} from "@/server/runtime/ws-admission";

/** Admission logs contain error diagnostics without query parameters or attestation material. */
export function logAdmissionError(
  error: Error,
  secrets: readonly string[] = [],
  phase = "Admission",
): void {
  let message = error.message.split("\nparams:")[0] ?? "Admission failed";
  if (!(error instanceof KbsUnavailableError)) {
    for (const secret of [...secrets, process.env.LOCAL_KBS_MASTER_KEY ?? ""]) {
      if (secret) message = message.replaceAll(secret, "[redacted]");
    }
  }
  console.warn(`[runtime-ws] ${phase} failed: ${error.name}: ${message}`);
}

// eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Observers can omit a receipt outcome; transport never acknowledges those calls.
type RuntimeSignalHandlerOutcome = RuntimeSignalOutcome | void;

export interface RuntimeWsDeps {
  /** Observes socket work ownership for injected test harnesses. */
  observeSocketWork?: (ws: WebSocket, drain: () => Promise<void>) => void;
  observePtyBackpressure?: () => void;
  onSignal: (
    signal: RuntimeSignal,
    ctx: RuntimeSignalContext,
  ) => RuntimeSignalHandlerOutcome | Promise<RuntimeSignalHandlerOutcome>;
  /**
   * Classify a durable signal handler failure. A refusal that can never change
   * for this envelope is durably recorded (with the envelope) and returned;
   * the transport then sends `signalReject` instead of closing the socket.
   * Returns null for every other failure, or when the record lost authority.
   */
  rejectSignal?: (input: RuntimeSignalRejectionInput) => Promise<RuntimeSignalRejection | null>;
  /**
   * Durably record a known durable envelope that failed schema validation, so
   * the transport can release it with `signalReject`. Returns null when the
   * record lost authority.
   */
  rejectInvalidSignal?: (
    input: RuntimeInvalidSignalRejectionInput,
  ) => Promise<RuntimeSignalRejection | null>;
  onAdmissionProof?: (
    proof: AdmissionProofMessage,
    pending: PendingAdmission,
    ctx: RuntimeSignalContext,
  ) => void | Promise<void>;
  onRuntimeSocketClosed: (
    runtimeId: string,
    authority?: SessionAuthority,
    activeConnectionSeq?: number,
  ) => void | Promise<void>;
  /**
   * Called for each runtime WS ping on an authenticated, valid socket. The
   * production dep checks the admitted key set and refreshes the connection
   * lease that keeps another process from taking this runtime id on any replica.
   */
  onRuntimePing?: (
    runtimeId: string,
    connectionId: string,
    activeConnectionSeq: number,
    payload: Buffer,
  ) => void | Promise<void>;
}

export interface RuntimeSignalRejectionInput {
  runtimeId: string;
  signalId: string;
  signal: RuntimeSignal;
  /** The frame exactly as received. */
  envelope: string;
  outboxOrdinal: number | undefined;
  error: Error;
  authority: SessionAuthority;
}

export interface RuntimeInvalidSignalRejectionInput {
  runtimeId: string;
  signalId: string;
  signalType: RuntimeSignal["type"];
  agentId: string | null;
  /** Schema issue paths and codes. */
  issues: string[];
  /** The frame exactly as received. */
  envelope: string;
  outboxOrdinal: number | undefined;
  authority: SessionAuthority;
}

export interface RuntimeSignalRejection {
  code: SignalRejectMessage["code"];
  detail: string;
  /** Durable repair dispatch, attempted only after rejection releases. */
  afterRelease?: () => Promise<void>;
}

interface PendingAdmissionBase {
  readonly handshake: Extract<RuntimeSignal, { type: "Handshake" }>;
  readonly admissionOrdinal: number;
  readonly accountId: string;
  readonly fingerprint: string;
  readonly admissionToken: string;
  readonly pop: Uint8Array<ArrayBuffer>;
}

export type PendingAdmission = PendingAdmissionBase &
  (
    | { readonly mode: "local"; readonly apiKeyHash: string }
    | { readonly mode: "trustee"; readonly identity: TrusteeIdentity }
  );
export type SessionCredential = { mode: "local" } | TrusteeIdentity;

export interface RuntimeSignalContext {
  /** Absolute monotonic deadline shared by Handshake and Proof. */
  admissionDeadline?: number;
  /** Immutable socket-local discovery; owner rows are revalidated in each attempt. */
  /** Parent fields only ever clear, so a cached owner never hides a linked-child input. */
  ownerTask?: {
    taskId: string;
    projectId: string;
    kind: TaskKind;
    parentTaskId: string | null;
    goalTaskId: string | null;
    agentState?: AgentState;
  };
  /** The socket owns prefix advancement and runs returned postcommit effects. */
  deferReceiptEffects?: boolean;
  onReceiptCommitted?: (ack: RuntimeSignalAck) => void;
  /**
   * Queued same-identity frames this latest-value frame absorbed, oldest
   * first. Their receipts complete in this frame's receipt transaction.
   */
  supersededSignals?: readonly { signalId: string; signal: RuntimeSignal }[];
  scheduleBackground?: (work: () => Promise<void>) => void;
  ws: WebSocket;
  signalId: string;
  /** Original authenticated envelope, retained only when durable rejection evidence is needed. */
  envelope?: string;
  /** Set after successful AdmissionProof; null during admission. */
  runtimeId: string | null;
  /** This connection's session id; the value fenced against durably. Null pre-handshake. */
  connectionId: string | null;
  /** Exact immutable authority accepted for this socket. Null pre-handshake. */
  sessionAuthority: SessionAuthority | null;
  /** Cheap early-out only — NOT the atomicity guarantee. */
  isSessionAuthoritative: () => boolean;
  /** Present on live connection contexts; direct signal-handler tests may omit it. */
  isSocketValid?: () => boolean;
  /**
   * The Handshake named an unknown runtime id or carried a wrong key. Charges
   * the source's admission failure budget. Absent in direct handler tests.
   */
  rejectCredentials?: () => void;
  /** Stage an ack without granting command routing or session authority. */
  stageAdmission?: (pending: PendingAdmission, ack: HandshakeAckMessage) => boolean;
  /** Returns false if the socket is closed/invalidated or a newer session is already installed. */
  acceptHandshake: (
    runtimeId: string,
    connectionId: string,
    activeConnectionSeq: number,
    capabilities?: readonly string[],
    fingerprint?: string,
    credential?: SessionCredential,
  ) => boolean;
}

// Connection state. In production it must survive Next.js dev-mode HMR
// module re-evaluation, so we cache on globalThis. In Vitest, `isolate: true`
// gives each test file its own module registry but workers share globalThis
// — which would let parallel files clobber each other's connection maps and
// the WebSocketServer. So in test mode we use module-local state instead;
// each isolated file gets its own maps + wss.
export interface LocalReadySession {
  readonly runtimeId: string;
  readonly connectionId: string;
  readonly activeConnectionSeq: number;
}

/** One socket's process stream position. */
interface SocketStateStream {
  epoch: string;
  /** Advanced by the settled arrived prefix and by accepted snapshots. */
  highWater: number;
  /** High-water of the last accepted ActiveAgents snapshot. */
  snapshotHighWater: number;
}

interface RuntimeWsGlobals {
  heldSessions?: Map<string, LocalReadySession>;
  readySessions?: Map<string, LocalReadySession>;
  socketsByRuntimeId: Map<string, WebSocket>;
  runtimeIdBySocket: Map<WebSocket, string>;
  connectionIdBySocket: Map<WebSocket, string>;
  /** Authenticated identity outlives routing invalidation until close cleanup completes. */
  authorityBySocket?: Map<WebSocket, SocketAuthorityRecord>;
  /** Prevent error + close (or duplicate close) from starting cleanup twice. */
  cleanupStartedSockets?: WeakSet<WebSocket>;
  /** Local installed-sequence high-water mark; retained across socket close. Optional for HMR upgrade. */
  activeSeqByRuntimeId?: Map<string, number>;
  invalidatedSockets: WeakSet<WebSocket>;
  /** Sessions whose runtime began terminal shutdown; never ready, never dispatched to. Optional for HMR upgrade. */
  drainingSockets?: WeakSet<WebSocket>;
  capabilitiesByRuntimeId: Map<string, ReadonlySet<string>>;
  capabilitiesBySocket: Map<WebSocket, ReadonlySet<string>>;
  /** ActiveAgents-installed process stream barrier for each authenticated socket. */
  stateStreamBySocket?: Map<WebSocket, SocketStateStream>;
  pendingByCommandId: Map<string, Pending>;
  boundedRepoFetches?: Map<string, Promise<CommandAckMessage>>;
  pendingAdmissionBySocket?: Map<WebSocket, PendingAdmission>;
  credentialsBySocket?: Map<WebSocket, SessionCredential>;
  credentialTimers?: Map<WebSocket, ReturnType<typeof setTimeout>>;
  /** Sockets whose initial ActiveAgents frame arrived. Optional for HMR upgrade. */
  activeAgentsReceived?: WeakSet<WebSocket>;
  wss: WebSocketServer;
}

interface SocketAuthorityRecord {
  readonly runtimeId: string;
  readonly connectionId: string;
  readonly activeConnectionSeq: number;
  readonly authority: SessionAuthority;
  readonly fingerprint?: string;
}

interface Pending {
  runtimeId: string;
  ws: WebSocket;
  connectionId: string | undefined;
  activeConnectionSeq: number | undefined;
  resolve: (ack: CommandAckMessage) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | undefined;
  commandType: string;
  dispatchedAt: Date;
}

function makeRuntimeWsGlobals(): RuntimeWsGlobals {
  return {
    readySessions: new Map(),
    socketsByRuntimeId: new Map(),
    runtimeIdBySocket: new Map(),
    connectionIdBySocket: new Map(),
    authorityBySocket: new Map(),
    cleanupStartedSockets: new WeakSet(),
    activeSeqByRuntimeId: new Map(),
    invalidatedSockets: new WeakSet(),
    drainingSockets: new WeakSet(),
    capabilitiesByRuntimeId: new Map(),
    capabilitiesBySocket: new Map(),
    stateStreamBySocket: new Map(),
    pendingByCommandId: new Map(),
    pendingAdmissionBySocket: new Map(),
    wss: new WebSocketServer({ noServer: true, maxPayload: RUNTIME_WS_MAX_PAYLOAD_BYTES }),
  };
}

const g = globalThis as { __runtimeWs?: RuntimeWsGlobals };
// Vitest sets `process.env.VITEST=true` before any test or setupFile code
// runs, so it's reliable at module-evaluation time (E2E_DB is set later by
// our setup.ts and would not be visible here).
const isVitest = process.env.VITEST === "true";
const runtimeWsState: RuntimeWsGlobals = isVitest
  ? makeRuntimeWsGlobals()
  : (g.__runtimeWs ??= makeRuntimeWsGlobals());

const {
  socketsByRuntimeId,
  runtimeIdBySocket,
  connectionIdBySocket,
  capabilitiesByRuntimeId,
  capabilitiesBySocket,
  pendingByCommandId,
  wss,
} = runtimeWsState;
const boundedRepoFetches = (runtimeWsState.boundedRepoFetches ??= new Map<
  string,
  Promise<CommandAckMessage>
>());
const activeSeqByRuntimeId = (runtimeWsState.activeSeqByRuntimeId ??= new Map<string, number>());
const heldSessions = (runtimeWsState.heldSessions ??= new Map<string, LocalReadySession>());
const readySessions = (runtimeWsState.readySessions ??= new Map<string, LocalReadySession>());
const authorityBySocket = (runtimeWsState.authorityBySocket ??= new Map<
  WebSocket,
  SocketAuthorityRecord
>());
const stateStreamBySocket = (runtimeWsState.stateStreamBySocket ??= new Map<
  WebSocket,
  SocketStateStream
>());

const activeAgentsReceived = (runtimeWsState.activeAgentsReceived ??= new WeakSet<WebSocket>());

const pendingAdmissionBySocket = (runtimeWsState.pendingAdmissionBySocket ??= new Map<
  WebSocket,
  PendingAdmission
>());

const credentialsBySocket = (runtimeWsState.credentialsBySocket ??= new Map<
  WebSocket,
  SessionCredential
>());
const credentialTimers = (runtimeWsState.credentialTimers ??= new Map<
  WebSocket,
  ReturnType<typeof setTimeout>
>());

function clearSessionCredential(ws: WebSocket): void {
  clearTimeout(credentialTimers.get(ws));
  credentialTimers.delete(ws);
  credentialsBySocket.delete(ws);
}
function armCredentialExpiry(ws: WebSocket): void {
  clearTimeout(credentialTimers.get(ws));
  credentialTimers.delete(ws);
  const credential = credentialsBySocket.get(ws);
  if (credential?.mode !== "trustee") return;
  const exp = credential.exp;
  const timer = setTimeout(
    () => {
      const current = credentialsBySocket.get(ws);
      if (current?.mode !== "trustee" || current.exp !== exp || isSocketInvalidated(ws)) return;
      if (Date.now() < exp * 1000) {
        armCredentialExpiry(ws);
        return;
      }
      invalidateSocket(ws, "readmit", 4001);
    },
    Math.max(0, Math.min(2_147_483_647, exp * 1000 - Date.now())),
  );
  timer.unref();
  credentialTimers.set(ws, timer);
}
/** Trustee expiry belongs to one exact installed session; local credentials have no timer. */
export function runtimeAdmissionExpired(
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
): boolean {
  const ws = socketsByRuntimeId.get(runtimeId);
  if (!ws) return false;
  const record = authorityBySocket.get(ws);
  if (record?.connectionId !== connectionId || record.activeConnectionSeq !== activeConnectionSeq)
    return false;
  const credential = credentialsBySocket.get(ws);
  return credential?.mode === "trustee" && Date.now() >= credential.exp * 1000;
}

function clearPendingAdmission(ws: WebSocket): void {
  pendingAdmissionBySocket.get(ws)?.pop.fill(0);
  pendingAdmissionBySocket.delete(ws);
}

/** The fingerprint belongs to one exact installed authority. */
export function runtimeAdmissionFingerprint(
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
): string | undefined {
  const ws = socketsByRuntimeId.get(runtimeId);
  if (!ws || isSocketInvalidated(ws)) return undefined;
  const record = authorityBySocket.get(ws);
  return record?.connectionId === connectionId && record.activeConnectionSeq === activeConnectionSeq
    ? record.fingerprint
    : undefined;
}

function cleanupStartedSockets(): WeakSet<WebSocket> {
  return (runtimeWsState.cleanupStartedSockets ??= new WeakSet<WebSocket>());
}

function isSocketInvalidated(ws: WebSocket): boolean {
  return runtimeWsState.invalidatedSockets.has(ws);
}

function drainingSockets(): WeakSet<WebSocket> {
  return (runtimeWsState.drainingSockets ??= new WeakSet<WebSocket>());
}

/** The installed socket for `runtimeId` when it still carries `connectionId`. */
function installedSocketForConnection(
  runtimeId: string,
  connectionId: string,
): WebSocket | undefined {
  const ws = socketsByRuntimeId.get(runtimeId);
  return ws && connectionIdBySocket.get(ws) === connectionId ? ws : undefined;
}

function isSocketOpen(ws: WebSocket): boolean {
  return ws.readyState === WebSocket.OPEN;
}

const invalidateSocketWork = new WeakMap<WebSocket, () => void>();
const drainSocketWork = new WeakMap<WebSocket, () => Promise<void>>();

function invalidateSocket(ws: WebSocket, reason: string, closeCode?: number): void {
  clearSessionCredential(ws);
  clearPendingAdmission(ws);
  if (isSocketInvalidated(ws)) return;

  const session = authorityBySocket.get(ws);
  if (session)
    markRuntimeUnready(session.runtimeId, session.connectionId, session.activeConnectionSeq);
  runtimeWsState.invalidatedSockets.add(ws);
  invalidateSocketWork.get(ws)?.();
  rejectPendingCommandsForSocket(
    ws,
    new SessionSupersededError(`Runtime socket invalidated: ${reason}`),
  );
  console.warn(`[runtime-ws] Invalidating socket: ${reason}`);
  runtimeIdBySocket.delete(ws);
  connectionIdBySocket.delete(ws);
  capabilitiesBySocket.delete(ws);
  stateStreamBySocket.delete(ws);

  // Runtime-keyed state and pending commands belong to the close handler. It
  // compares the closing socket with the current runtime socket before cleanup;
  // touching those maps here could let an invalidated superseded socket tear
  // down the replacement session.
  if (!session && ws.readyState !== WebSocket.CLOSED) {
    // Unproved peers can leave a partial frame open or ignore the Close frame.
    // Give honest peers time to receive the code, then release the transport.
    const terminateTimer = setTimeout(() => {
      ws.terminate();
    }, 200);
    terminateTimer.unref();
    ws.once("close", () => {
      clearTimeout(terminateTimer);
    });
  }
  try {
    ws.close(closeCode, closeCode === undefined ? undefined : reason);
  } catch (err) {
    console.error("[runtime-ws] Error closing invalidated socket:", err);
  }
}

/**
 * Interval of the control plane's own Ping to each runtime socket. A runtime
 * killed without a TCP FIN/RST (OOM, pod deletion behind a proxy) leaves its
 * socket half-open here; without a probe only the connection lease TTL frees
 * the runtime id for its replacement. A socket that sent no frame within an
 * interval of its first unanswered Ping is terminated, so detection takes 15–30 s.
 */
export const RUNTIME_HEARTBEAT_INTERVAL_MS = 15_000;

/**
 * One heartbeat pass over this replica's runtime sockets: the shared
 * `createWsHeartbeatSweep` (`server/ws-heartbeat.ts`) without the app-level
 * keepalive frame, which a runtime would reject. A socket is probed only once its authority is
 * installed and its initial ActiveAgents frame has arrived: until then the
 * runtime is computing that snapshot and does not read the socket, and the
 * connection lease covers it. Termination runs the ordinary close cleanup,
 * which releases the durable session.
 */
export const sweepRuntimeHeartbeats: () => void = createWsHeartbeatSweep(wss, {
  keepaliveFrame: null,
  eligible: (ws) =>
    authorityBySocket.has(ws) && activeAgentsReceived.has(ws) && !isSocketInvalidated(ws),
  // A runtime answers the first probe like any other; and its session can
  // spend longer than a tick flushing frames before it reads the Ping.
  firstProbeGrace: false,
  anyFrameIsLive: true,
  onReap: (ws) => {
    console.warn(
      `[runtime-ws] Runtime ${authorityBySocket.get(ws)?.runtimeId ?? "unknown"} missed its heartbeat for ${String(RUNTIME_HEARTBEAT_INTERVAL_MS)}ms; terminating socket`,
    );
  },
});

/** Run `sweep` every `intervalMs` until `server` closes. */
export function startRuntimeHeartbeat(
  server: { once(event: "close", listener: () => void): void },
  intervalMs: number,
  sweep: () => void = sweepRuntimeHeartbeats,
): void {
  server.once("close", startWsHeartbeat(wss, intervalMs, sweep));
}

/**
 * Invalidate only the socket whose durable authority was revoked. A fresh
 * handshake may win after the revocation transaction commits; it must not be
 * closed by delayed post-commit cleanup for the old session.
 */
export function invalidateRuntimeSocketAuthority(
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
  reason: string,
  closeCode?: number,
): void {
  for (const [ws, authority] of authorityBySocket) {
    if (
      authority.runtimeId === runtimeId &&
      authority.connectionId === connectionId &&
      authority.activeConnectionSeq === activeConnectionSeq
    ) {
      invalidateSocket(ws, reason, closeCode);
    }
  }
}

function cleanupRuntimeSocket(ws: WebSocket, runtimeId: string): void {
  clearSessionCredential(ws);
  invalidateSocketWork.get(ws)?.();
  invalidateSocketWork.delete(ws);
  drainSocketWork.delete(ws);
  // Only remove the runtimeId mapping if it still points to this socket
  // (a new socket for the same runtime may have already replaced it).
  if (socketsByRuntimeId.get(runtimeId) === ws) {
    socketsByRuntimeId.delete(runtimeId);
    capabilitiesByRuntimeId.delete(runtimeId);
    runtimeReplicaPort()?.changed();
  }
  runtimeIdBySocket.delete(ws);
  connectionIdBySocket.delete(ws);
  capabilitiesBySocket.delete(ws);
  stateStreamBySocket.delete(ws);
  drainingSockets().delete(ws);
}

/**
 * Converges transport close and socket-error cleanup on one idempotent path.
 * The immutable authority record is deliberately retained through every await:
 * routing invalidation must not erase the identity needed to fence durable cleanup.
 */
function closeAuthenticatedRuntimeSocket(ws: WebSocket, deps: RuntimeWsDeps, reason: string): void {
  const record = authorityBySocket.get(ws);
  if (record && cleanupStartedSockets().has(ws)) return;
  if (record) cleanupStartedSockets().add(ws);

  if (record) markRuntimeUnready(record.runtimeId, record.connectionId, record.activeConnectionSeq);
  invalidateSocket(ws, reason);
  if (!record) return;

  void (async () => {
    try {
      await drainSocketWork.get(ws)?.();
      const { runtimeId, connectionId, activeConnectionSeq } = record;
      const replaced = socketsByRuntimeId.get(runtimeId) !== ws;
      if (replaced) {
        // Useful synchronous fast-path when replacement already won. Durable
        // fencing remains the correctness guarantee for cleanup that has
        // already crossed an await before the replacement is installed.
        cleanupRuntimeSocket(ws, runtimeId);
        return;
      }

      console.log(`[runtime-ws] Runtime ${runtimeId} disconnected`);
      rejectPendingCommandsForRuntime(runtimeId);
      cleanupRuntimeSocket(ws, runtimeId);
      await deps.onRuntimeSocketClosed(
        runtimeId,
        sessionAuthority(runtimeId, connectionId, activeConnectionSeq),
        activeConnectionSeq,
      );
    } catch (err) {
      console.error(`[runtime-ws] Error in onRuntimeSocketClosed for ${record.runtimeId}:`, err);
    } finally {
      // Do not erase authenticated identity until all fenced cleanup resolves.
      authorityBySocket.delete(ws);
    }
  })();
}

export interface RuntimeWebSocketOptions {
  /** Reject requests to the runtime endpoint on hosts disabled by the HTTP server. */
  rejectRuntimeHost?: (host: string) => boolean;
  /** Admission overrides; production uses the defaults and `UNC_TRUSTED_PROXY_CIDRS`. */
  admission?: {
    limits?: Partial<RuntimeWsAdmissionLimits>;
    /** Trusted reverse proxies; `null` trusts none. Defaults to `serverEnv()`. */
    trustedProxies?: BlockList | null;
    now?: () => number;
    /** Receives the endpoint's admission state, for tests. */
    onCreated?: (admission: RuntimeWsAdmission) => void;
    /** Runs when the pre-auth gate closes an unauthenticated socket, for tests. */
    onPreAuthClosed?: (event: { source: string; reason: string }) => void;
  };
  /** Heartbeat sweep interval; `null` disables the timer (tests drive `sweepRuntimeHeartbeats`). */
  heartbeatIntervalMs?: number | null;
}

/** Pre-auth gate of each socket that has not authenticated yet. */
const gateBySocket = new WeakMap<WebSocket, RuntimePreAuthGate>();

export function attachRuntimeWebSocket(
  server: Server,
  deps: RuntimeWsDeps,
  nextUpgradeHandler?: (req: IncomingMessage, socket: Duplex, head: Buffer) => void | Promise<void>,
  options?: RuntimeWebSocketOptions,
): void {
  const limits: Readonly<RuntimeWsAdmissionLimits> = {
    ...DEFAULT_RUNTIME_WS_ADMISSION_LIMITS,
    ...options?.admission?.limits,
  };
  const admission = options?.admission
    ? new RuntimeWsAdmission(limits, options.admission.now)
    : sharedSourceAdmission();
  options?.admission?.onCreated?.(admission);
  const trustedProxies =
    options?.admission?.trustedProxies !== undefined
      ? options.admission.trustedProxies
      : serverEnv().UNC_TRUSTED_PROXY_CIDRS;
  const heartbeatIntervalMs =
    options?.heartbeatIntervalMs === undefined
      ? RUNTIME_HEARTBEAT_INTERVAL_MS
      : options.heartbeatIntervalMs;
  if (heartbeatIntervalMs !== null) startRuntimeHeartbeat(server, heartbeatIntervalMs);

  server.on("upgrade", (req, socket, head) => {
    // Every route below may write a refusal before (or instead of) ws.
    guardUpgradeSocket(socket);
    if (maintenanceMode() && (req.method !== "GET" || req.url !== "/ws/runtime")) {
      socket.destroy();
      return;
    }
    const host = req.headers.host ?? "localhost";
    const url = new URL(req.url ?? "/", `http://${host}`);
    if (url.pathname === "/ws/runtime") {
      if (options?.rejectRuntimeHost?.(host)) {
        socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
        socket.destroy();
        return;
      }
      admitRuntimeUpgrade(
        req,
        socket,
        head,
        deps,
        admission,
        limits,
        trustedProxies,
        options?.admission?.onPreAuthClosed,
      );
      return;
    }
    if (nextUpgradeHandler) {
      void Promise.resolve(nextUpgradeHandler(req, socket, head)).catch((err: Error) => {
        console.error("[runtime-ws] Error in next upgrade handler:", err);
        socket.destroy();
      });
      return;
    }
    socket.destroy();
  });
}

function admitRuntimeUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  head: Buffer,
  deps: RuntimeWsDeps,
  admission: RuntimeWsAdmission,
  limits: Readonly<RuntimeWsAdmissionLimits>,
  trustedProxies: BlockList | null,
  onPreAuthClosed?: (event: { source: string; reason: string }) => void,
): void {
  const source = resolveRuntimeSource(req, trustedProxies);
  const reservation = admission.tryReserve(source);
  if (!(reservation instanceof RuntimeWsReservation)) {
    refuseRuntimeUpgrade(socket, reservation);
    return;
  }
  // [ws-liveness-debug] Record that an admitted upgrade request reached us.
  // If the runtime logs a 408 with no matching line here, the request never
  // arrived (runtime slow to send it / network) or admission refused it with
  // 429/503. Refusals are not logged, so a flood cannot flood the log.
  console.log(
    `[ws-liveness-debug] /ws/runtime upgrade received from ${source} at ${new Date().toISOString()}`,
  );

  let ws: WebSocket | null = null;
  const flow = new RuntimeSocketFlow({
    pause: () => ws?.pause(),
    resume: () => ws?.resume(),
  });
  const gate = new RuntimePreAuthGate(reservation, limits, {
    terminate: (reason) => {
      console.warn(`[runtime-ws] Closing unauthenticated socket from ${source}: ${reason}`);
      onPreAuthClosed?.({ source, reason });
      if (ws) {
        // An in-flight Handshake rechecks this fence after its slow verify.
        flow.resume("authenticating");
        invalidateSocket(ws, "admission_failed", 1008);
      } else {
        socket.destroy();
      }
    },
    pause: () => {
      flow.pause("authenticating");
    },
    resume: () => {
      flow.resume("authenticating");
    },
  });

  // The raw transport owns the reservation's transport hold. ws can reject an
  // upgrade (bad Sec-WebSocket-Key, version, method) without calling back, so
  // nothing on the WebSocket side may be responsible for releasing it.
  const onTransportClosed = () => {
    gate.dispose();
    reservation.endTransport();
  };
  if (socket.destroyed) {
    onTransportClosed();
    return;
  }
  socket.once("close", onTransportClosed);
  // Runs before ws's own `data` listener, so a pre-auth flood is cut off
  // within one transport read of the budget. A no-op once admitted.
  socket.prependListener("data", (chunk: Buffer) => {
    gate.onTransportBytes(chunk.length);
  });
  // An oversize head destroys the socket here; ws then refuses to complete.
  gate.onTransportBytes(head.length);

  try {
    wss.handleUpgrade(req, socket, head, (upgraded) => {
      ws = upgraded;
      gateBySocket.set(upgraded, gate);
      wireRuntimeClient(upgraded, deps, limits, flow);
    });
  } catch (err) {
    console.error("[runtime-ws] Upgrade failed:", err);
    reservation.chargeFailure();
    socket.destroy();
  }
}

function classifyPreAuthFrame(msg: ReturnType<typeof parseInboundFromRuntime>): PreAuthFrameKind {
  if (msg.kind === "commandAck" || msg.kind === "tokenRefresh") return "other";
  if (msg.kind === "admissionProof") return "proof";
  if (msg.signal.type === "Handshake") return "handshake";
  if (msg.signal.type === "PtyOutput") return "pty";
  return "other";
}

interface RejectedSignalFrame {
  signalId: string;
  signalType: string;
  agentId: string | null;
  ordinal: number | undefined;
}

/** Record the refusal before any prefix settlement or signalReject send. */
async function recordRejectedSignal(
  ws: WebSocket,
  frame: RejectedSignalFrame,
  record:
    | ((runtimeId: string, authority: SessionAuthority) => Promise<RuntimeSignalRejection | null>)
    | undefined,
): Promise<RuntimeSignalRejection | null> {
  const runtimeId = runtimeIdBySocket.get(ws);
  const authority = authorityBySocket.get(ws)?.authority;
  if (!record || !runtimeId || !authority || isSocketInvalidated(ws)) return null;
  const rejection = await record(runtimeId, authority);
  if (!rejection) return null;
  console.error(
    `[runtime-ws] Permanently rejected ${frame.signalType} signal ${frame.signalId} from runtime ${runtimeId}` +
      (frame.agentId !== null ? ` (agent ${frame.agentId})` : "") +
      (frame.ordinal !== undefined ? ` at outbox ordinal ${String(frame.ordinal)}` : "") +
      `: ${rejection.code}: ${rejection.detail}`,
  );
  return rejection;
}

async function sendRecordedSignalRejection(
  ws: WebSocket,
  signalId: string,
  rejection: RuntimeSignalRejection,
): Promise<void> {
  if (isSocketInvalidated(ws) || !isSocketOpen(ws)) return;
  await new Promise<void>((resolve, reject) => {
    ws.send(
      serializeSignalReject({
        v: RUNTIME_PROTOCOL_VERSION,
        kind: "signalReject",
        signalId,
        code: rejection.code,
        reason: rejection.detail.slice(0, SIGNAL_REJECT_MAX_REASON_CHARS),
      }),
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

async function dispatchRejectedSignalRepair(rejection: RuntimeSignalRejection): Promise<void> {
  try {
    await rejection.afterRelease?.();
  } catch (error) {
    console.warn("[runtime-ws] rejected signal repair dispatch failed:", error);
  }
}

function wireRuntimeClient(
  ws: WebSocket,
  deps: RuntimeWsDeps,
  limits: Readonly<RuntimeWsAdmissionLimits>,
  flow: RuntimeSocketFlow,
): void {
  // Handshake staging, proof verification and signals share arrival order.
  // ActiveAgents can follow the proof in the same transport read; its handler
  // must wait until proof verification has installed socket authority.
  const lanes = new RuntimeSignalLanes();
  const prefix = new RuntimeSignalPrefix();
  const taskByAgent = new Map<number, NonNullable<RuntimeSignalContext["ownerTask"]>>();
  const background = new Set<Promise<void>>();
  let desiredCursor: { epoch: string; sequence: number } | undefined;
  let cursorFlush: Promise<void> | undefined;
  const scheduleBackground = (run: () => Promise<void>): void => {
    if (isSocketInvalidated(ws)) return;
    const work = Promise.resolve()
      .then(async () => {
        if (!isSocketInvalidated(ws)) await run();
      })
      .catch((error: Error) => {
        console.warn("[runtime-ws] background signal work failed:", error);
      });
    background.add(work);
    void work.finally(() => background.delete(work));
  };
  const advanceCursor = (epoch: string, sequence: number): void => {
    desiredCursor = { epoch, sequence };
    if (cursorFlush) return;
    const flush = async () => {
      while (desiredCursor && !isSocketInvalidated(ws)) {
        const desired = desiredCursor;
        desiredCursor = undefined;
        const authority = authorityBySocket.get(ws)?.authority;
        if (!authority) return;
        await advanceRuntimeSignalPrefix(
          getDb(),
          authority,
          desired.epoch,
          desired.sequence,
          () => !isSocketInvalidated(ws),
        );
      }
    };
    cursorFlush = Promise.resolve()
      .then(flush)
      .catch((error: Error) => {
        console.warn("[runtime-ws] cursor advance failed:", error);
      })
      .finally(() => {
        cursorFlush = undefined;
      });
    const work = cursorFlush;
    background.add(work);
    void work.finally(() => background.delete(work));
  };
  const taskLane = async (signal: RuntimeSignal): Promise<string> => {
    if (signal.type === "ClaudeUsageReport" || signal.type === "CodexUsageReport") {
      const runtimeId = runtimeIdBySocket.get(ws);
      return runtimeId ? `runtime-usage:${runtimeId}` : RUNTIME_SIGNAL_BARRIER;
    }
    if (
      signal.type === "GitPushFinished" ||
      signal.type === "PrePushHookStarted" ||
      signal.type === "GitPushCredentialRenewalRequested" ||
      signal.type === "GitPushSshPermissionRequested"
    )
      return `git-push:${signal.pushId}`;
    if (!TASK_LANE_SIGNALS.has(signal.type) || !("agentId" in signal))
      return RUNTIME_SIGNAL_BARRIER;
    const id = Number(signal.agentId);
    if (!Number.isSafeInteger(id)) return RUNTIME_SIGNAL_BARRIER;
    const cached = taskByAgent.get(id);
    if (cached) return `task:${cached.taskId}`;
    const [owner] = await getDb()
      .select({
        taskId: agents.taskId,
        projectId: tasks.projectId,
        kind: tasks.kind,
        parentTaskId: tasks.parentTaskId,
        goalTaskId: tasks.goalTaskId,
        agentState: agents.state,
      })
      .from(agents)
      .innerJoin(tasks, eq(tasks.id, agents.taskId))
      .where(eq(agents.id, id))
      .limit(1);
    if (!owner || isSocketInvalidated(ws)) return RUNTIME_SIGNAL_BARRIER;
    taskByAgent.set(id, owner);
    return `task:${owner.taskId}`;
  };
  let pendingCatalog: { run: () => Promise<void> } | null = null;
  let catalogDrainScheduled = false;
  invalidateSocketWork.set(ws, () => {
    lanes.invalidate();
    taskByAgent.clear();
    prefix.clear();
    desiredCursor = undefined;
    pendingCatalog = null;
    catalogDrainScheduled = false;
  });
  // `PtyOutput` rides its own lane. It is ephemeral display output with no
  // durable effect, so it must neither queue behind durable work nor put a
  // failure of its own in front of it. One lane, so chunks stay in the order
  // the runtime sent them.
  let ptyChain: Promise<void> = Promise.resolve();
  const drain = async () => {
    await Promise.all([lanes.drain(), ptyChain]);
    while (background.size > 0) await Promise.allSettled([...background]);
  };
  // Disconnect joins only this socket's work, never the process-global
  // best-effort telemetry backlog. Observers also join publication for settle.
  drainSocketWork.set(ws, drain);
  deps.observeSocketWork?.(ws, async () => {
    await drain();
    await drainTaskTelemetryPublications();
  });
  // Durable and best-effort telemetry share arrival order but have separate
  // queue budgets. Durable overflow invalidates the socket; telemetry overflow
  // drops the new frame. The PTY lane applies backpressure: it never awaits a
  // command ACK, so pausing reads cannot starve it.
  const earlyAckBudget = new RuntimeEarlyAckBudget(limits);
  let durableFrames = 0;
  let durableBytes = 0;
  let telemetryFrames = 0;
  let telemetryBytes = 0;
  let lastTelemetryDropWarningAt = Number.NEGATIVE_INFINITY;
  let ptyFrames = 0;
  let ptyBytes = 0;

  let refreshInFlight = false;
  ws.on("message", (data) => {
    const receivedAt = performance.now();
    const receivedAtUnix = Date.now();
    if (isSocketInvalidated(ws)) return;
    // CommandAcks must be handled immediately, outside the serialized chain.
    // Signal handlers may call sendCommandWithAck and await the ACK; if the
    // ACK were queued behind the current handler in messageChain, we'd deadlock.
    const text = rawDataToUtf8(data);
    const gate = gateBySocket.get(ws);
    let msg: ReturnType<typeof parseInboundFromRuntime>;
    try {
      msg = parseInboundFromRuntime(text);
    } catch (parseError) {
      try {
        const frame = JSON.parse(text) as JsonValue;
        if (isJsonObject(frame) && frame.kind === "tokenRefresh") {
          invalidateSocket(ws, "readmit", 4001);
          return;
        }
      } catch {
        /* Invalid JSON takes the normal value-free error path. */
      }
      if (gate && !gate.isAdmitted) {
        gate.onFrame("invalid");
        return;
      }
      // This triage is reachable only because `signalEnvelopeSchema` and
      // `commandAckSchema` declare `v` as z.literal(RUNTIME_PROTOCOL_VERSION)
      // in app/src/server/runtime/protocol.ts. If `v` becomes permissive, move
      // the version check ahead of parsing instead of leaving it in this catch.
      let rawVersion: number | null = null;
      try {
        const rawMessage = JSON.parse(text) as JsonValue;
        if (isJsonObject(rawMessage) && typeof rawMessage.v === "number") {
          rawVersion = rawMessage.v;
        }
      } catch {
        // The normal parse-failure path below handles malformed JSON.
      }
      if (rawVersion !== null && rawVersion !== RUNTIME_PROTOCOL_VERSION) {
        console.error(
          `[runtime-ws] Protocol version mismatch: runtime sent ${String(rawVersion)}, control plane requires ${String(RUNTIME_PROTOCOL_VERSION)}`,
        );
        invalidateSocket(ws, "protocol version mismatch");
        return;
      }
      const runtimeId = runtimeIdBySocket.get(ws);
      if (runtimeId === undefined) {
        // Malformed credentials and admission messages must never reach a log.
        console.error("[runtime-ws] Invalid inbound runtime message");
        return;
      }
      // Issue paths and codes only: field values never reach a log.
      const invalid = describeInvalidRuntimeFrame(
        text,
        parseError instanceof Error ? parseError : null,
      );
      console.error(
        `[runtime-ws] Invalid inbound runtime message ${invalid.signalType ?? "(unknown type)"} from runtime ${runtimeId}: ${invalid.issues.join(", ")}`,
      );
      const releasable = invalid.releasable;
      if (maintenanceMode() || !releasable) return;
      // No resend makes this envelope valid; left unacknowledged it replays on
      // every handshake. Record it and release it like any permanent refusal.
      const frameBytes = rawDataByteLength(data);
      if (
        durableFrames + 1 > limits.maxPendingDurableFrames ||
        durableBytes + frameBytes > limits.maxPendingDurableBytes
      ) {
        console.error(
          `[runtime-ws] Pending signal budget exceeded: ${String(durableFrames)} frames, ${String(durableBytes)} bytes queued`,
        );
        invalidateSocket(ws, "pending signal budget exceeded");
        return;
      }
      durableFrames += 1;
      durableBytes += frameBytes;
      void lanes
        .schedule(RUNTIME_SIGNAL_BARRIER, async () => {
          if (runtimeIdBySocket.get(ws) !== runtimeId) return;
          const rejectInvalid = deps.rejectInvalidSignal;
          const rejection = await recordRejectedSignal(
            ws,
            releasable,
            rejectInvalid &&
              ((admittedRuntimeId, authority) =>
                rejectInvalid({
                  runtimeId: admittedRuntimeId,
                  signalId: releasable.signalId,
                  signalType: releasable.signalType,
                  agentId: releasable.agentId,
                  issues: invalid.issues,
                  envelope: text,
                  outboxOrdinal: releasable.ordinal,
                  authority,
                })),
          );
          if (rejection) {
            await sendRecordedSignalRejection(ws, releasable.signalId, rejection);
            await dispatchRejectedSignalRepair(rejection);
          }
        })
        .catch((err: Error) => {
          console.error("[runtime-ws] Invalid signal rejection failed, closing socket:", err);
          invalidateSocket(ws, "invalid signal rejection failed");
        })
        .finally(() => {
          durableFrames -= 1;
          durableBytes -= frameBytes;
        });
      return;
    }
    if (msg.kind === "tokenRefresh" && !authorityBySocket.has(ws)) {
      invalidateSocket(ws, "readmit", 4001);
      return;
    }
    if (gate && !gate.isAdmitted && gate.onFrame(classifyPreAuthFrame(msg)) !== "process") return;
    if (msg.kind === "commandAck") {
      const p = pendingByCommandId.get(msg.commandId);
      if (p) {
        const receivedRuntimeId = runtimeIdBySocket.get(ws);
        const receivedConnectionId = connectionIdBySocket.get(ws);
        const receivedActiveConnectionSeq = authorityBySocket.get(ws)?.activeConnectionSeq;
        const authoritativeSocket =
          receivedRuntimeId === p.runtimeId &&
          socketsByRuntimeId.get(p.runtimeId) === ws &&
          activeSeqByRuntimeId.get(p.runtimeId) === p.activeConnectionSeq;
        const admitted =
          !isSocketInvalidated(ws) &&
          p.ws === ws &&
          authoritativeSocket &&
          receivedConnectionId === p.connectionId &&
          receivedActiveConnectionSeq === p.activeConnectionSeq;
        if (!admitted) {
          console.warn(
            `[runtime-ws] Ignoring CommandAck ${msg.commandId} from non-owning socket: expected runtime=${p.runtimeId} connection=${p.connectionId ?? "unregistered"} sequence=${String(p.activeConnectionSeq ?? "unregistered")}; received runtime=${receivedRuntimeId ?? "unregistered"} connection=${receivedConnectionId ?? "unregistered"} sequence=${String(receivedActiveConnectionSeq ?? "unregistered")} invalidated=${String(isSocketInvalidated(ws))} authoritative=${String(authoritativeSocket)} owningSocket=${String(p.ws === ws)}`,
          );
          return;
        }
        clearTimeout(p.timer);
        pendingByCommandId.delete(msg.commandId);
        p.resolve(msg);
      }
      return;
    }

    if (isSocketInvalidated(ws)) return;

    if (msg.kind === "tokenRefresh") {
      if (refreshInFlight) {
        invalidateSocket(ws, "concurrent token refresh", 1008);
        return;
      }
      const record = authorityBySocket.get(ws);
      const credential = credentialsBySocket.get(ws);
      if (!record || credential?.mode !== "trustee") {
        invalidateSocket(ws, "readmit", 4001);
        return;
      }
      refreshInFlight = true;
      void lanes
        .schedule(RUNTIME_SIGNAL_BARRIER, async () => {
          if (isSocketInvalidated(ws)) return;
          try {
            const verified = await record.authority.runFenced(getAdmissionDb(), async (tx) => {
              const identity = await verifyTrusteeAdmission(
                tx,
                record.runtimeId,
                msg.admissionToken,
                credential.teePublicKey,
              );
              if (
                !sameTrusteeIdentity(credential, identity) ||
                identity.exp <= credential.exp ||
                Date.now() >= credential.exp * 1000 ||
                isSocketInvalidated(ws) ||
                authorityBySocket.get(ws) !== record ||
                credentialsBySocket.get(ws) !== credential
              )
                throw new Error("refresh_refused");
              return identity;
            });
            if (!verified || isSocketInvalidated(ws) || authorityBySocket.get(ws) !== record)
              throw new Error("refresh_refused");
            credentialsBySocket.set(ws, verified);
            armCredentialExpiry(ws);
            ws.send(
              JSON.stringify(
                tokenRefreshAckSchema.parse({
                  v: RUNTIME_PROTOCOL_VERSION,
                  kind: "tokenRefreshAck",
                  exp: verified.exp,
                }),
              ),
            );
          } catch {
            invalidateSocket(ws, "readmit", 4001);
          }
        })
        .catch(() => {
          invalidateSocket(ws, "readmit", 4001);
        })
        .finally(() => {
          refreshInFlight = false;
        });
      return;
    }

    if (msg.kind === "admissionProof") {
      const handleProof = async () => {
        const pending = pendingAdmissionBySocket.get(ws);
        const secrets = [
          msg.admissionToken,
          msg.pop,
          pending?.handshake.admission.kind === "local"
            ? pending.handshake.admission.runtimePublicKey
            : "",
        ];
        try {
          if (!pending || !deps.onAdmissionProof || isSocketInvalidated(ws)) {
            invalidateSocket(ws, "admission_failed", 1008);
            return;
          }
          await deps.onAdmissionProof(msg, pending, handshakeContext(ws, ""));
          if (!authorityBySocket.has(ws)) invalidateSocket(ws, "admission_failed", 1008);
        } catch (error) {
          if (authorityBySocket.has(ws)) {
            // Installation is complete. Publication and reconciliation failures
            // leave this session available for subsequent runtime signals.
            if (error instanceof Error) {
              logAdmissionError(error, secrets, "Post-admission work");
            } else {
              console.warn("[runtime-ws] Post-admission work failed with a non-Error exception");
            }
          } else {
            if (error instanceof Error) {
              logAdmissionError(error, secrets);
            } else {
              console.warn("[runtime-ws] Admission failed with a non-Error exception");
            }
            invalidateSocket(
              ws,
              error instanceof StaleAdmissionError
                ? "readmit"
                : error instanceof RuntimeAlreadyConnectedError
                  ? "runtime already connected"
                  : "admission_failed",
              error instanceof StaleAdmissionError
                ? 4001
                : error instanceof RuntimeAlreadyConnectedError
                  ? 4409
                  : 1008,
            );
          }
        }
      };
      void lanes
        .schedule(RUNTIME_SIGNAL_BARRIER, handleProof)
        .catch((error: Error) => {
          console.error("[runtime-ws] admission handler failed:", error);
          invalidateSocket(ws, "admission handler failed");
        })
        .finally(() => {
          clearPendingAdmission(ws);
          gate?.onProofSettled();
        });
      return;
    }

    // ActiveAgents can share a read with AdmissionProof, before authority is
    // installed, so arrival is recorded at parse.
    if (msg.signal.type === "ActiveAgents") activeAgentsReceived.add(ws);
    if (
      maintenanceMode() &&
      msg.signal.type !== "Handshake" &&
      msg.signal.type !== "ActiveAgents" &&
      msg.signal.type !== "RuntimeDraining"
    )
      return;

    // Backdate to receipt while creating spans only for work that actually runs;
    // invalidated queued frames therefore leave no open spans.
    const traceSignal = <T>(
      lane: string,
      run: (span: Span, startedAt: number, end: () => void) => Promise<T>,
    ): Promise<T> =>
      tracer.startActiveSpan(
        "ws.runtime.signal",
        {
          startTime: new Date(receivedAtUnix),
          attributes: {
            "signal.type": msg.signal.type,
            "signal.lane": lane,
            "signal.ack": "none",
            ...(runtimeIdBySocket.get(ws) && { "runtime.id": runtimeIdBySocket.get(ws) }),
            ...("agentId" in msg.signal && { "agent.id": msg.signal.agentId }),
            ...(msg.emittedAt !== undefined && { "signal.emitted_at": msg.emittedAt }),
            ...(msg.ordinal !== undefined && { "signal.outbox_ordinal": msg.ordinal }),
            ...(hasOrderedProjectionStateIdentity(msg.signal) && {
              "signal.state_sequence": msg.signal.stateSequence,
            }),
          },
        },
        async (span) => {
          const startedAt = performance.now();
          span.setAttribute("signal.queue_wait_ms", startedAt - receivedAt);
          const state = { ended: false };
          const end = () => {
            if (!state.ended) {
              state.ended = true;
              span.end();
            }
          };
          try {
            return await run(span, startedAt, end);
          } catch (error) {
            if (!state.ended) recordSpanError(span, error instanceof Error ? error : String(error));
            throw error;
          } finally {
            end();
          }
        },
      );

    if (msg.signal.type === "PtyOutput") {
      // A chunk can share a read with AdmissionProof and ActiveAgents. Park
      // the PTY lane behind their queued handlers until authority is installed.
      if (runtimeIdBySocket.get(ws) === undefined) {
        const handshakeGate = lanes.drain();
        ptyChain = ptyChain.then(
          () => handshakeGate,
          () => handshakeGate,
        );
      }
      const frameBytes = rawDataByteLength(data);
      ptyFrames += 1;
      ptyBytes += frameBytes;
      if (ptyFrames >= limits.ptyPauseFrames || ptyBytes >= limits.ptyPauseBytes) {
        flow.pause("pty-backlog");
        deps.observePtyBackpressure?.();
      }
      ptyChain = ptyChain.then(async () => {
        try {
          // Never invalidate from this lane. An unauthenticated socket simply
          // drops its terminal bytes; every other signal type still closes it.
          if (isSocketInvalidated(ws) || runtimeIdBySocket.get(ws) === undefined) return;
          await traceSignal("pty", async () => {
            await handleSignalMessage(ws, msg.signalId, msg.signal, deps);
          });
        } catch (err) {
          console.error("[runtime-ws] Dropping PTY output chunk, handler failed:", err);
        } finally {
          ptyFrames -= 1;
          ptyBytes -= frameBytes;
          if (ptyFrames < limits.ptyResumeFrames && ptyBytes < limits.ptyResumeBytes) {
            flow.resume("pty-backlog");
          }
        }
      });
      return;
    }

    if (msg.signal.type === "AdapterCatalogUpdated") {
      const catalog = msg;
      pendingCatalog = {
        run: () =>
          traceSignal(RUNTIME_SIGNAL_BARRIER, async () => {
            await handleSignalMessage(ws, catalog.signalId, catalog.signal, deps);
          }),
      };
      if (!catalogDrainScheduled) {
        catalogDrainScheduled = true;
        const drainCatalog = async () => {
          try {
            while (pendingCatalog !== null && !isSocketInvalidated(ws)) {
              const next = pendingCatalog;
              pendingCatalog = null;
              await next.run();
            }
          } finally {
            pendingCatalog = null;
            catalogDrainScheduled = false;
          }
        };
        void lanes.schedule(RUNTIME_SIGNAL_BARRIER, drainCatalog).catch((err: Error) => {
          console.error("[runtime-ws] Catalog update failed, closing socket:", err);
          invalidateSocket(ws, "catalog handler failed");
        });
      }
      return;
    }

    const frameBytes = rawDataByteLength(data);
    const isTelemetry = isEphemeralRuntimeTelemetrySignal(msg.signal);
    if (isTelemetry) {
      if (
        telemetryFrames + 1 > limits.maxPendingTelemetryFrames ||
        telemetryBytes + frameBytes > limits.maxPendingTelemetryBytes
      ) {
        const now = Date.now();
        if (now - lastTelemetryDropWarningAt >= 10_000) {
          lastTelemetryDropWarningAt = now;
          console.warn(
            `[runtime-ws] Dropping telemetry frame, pending telemetry budget exceeded: ${String(telemetryFrames)} frames, ${String(telemetryBytes)} bytes queued`,
          );
        }
        return;
      }
      telemetryFrames += 1;
      telemetryBytes += frameBytes;
    } else {
      if (
        durableFrames + 1 > limits.maxPendingDurableFrames ||
        durableBytes + frameBytes > limits.maxPendingDurableBytes
      ) {
        console.error(
          `[runtime-ws] Pending signal budget exceeded: ${String(durableFrames)} frames, ${String(durableBytes)} bytes queued`,
        );
        invalidateSocket(ws, "pending signal budget exceeded");
        return;
      }
      durableFrames += 1;
      durableBytes += frameBytes;
    }

    let releaseEarlyAck: (() => void) | undefined;
    const orderedFrame = hasOrderedProjectionStateIdentity(msg.signal)
      ? prefix.register(msg.signal.streamEpoch, msg.signal.stateSequence)
      : undefined;
    // Frames this one absorbed while queued, oldest first. Each is ACKed only
    // after this frame commits, and before its own ACK.
    const superseded: SupersededFrame[] = [];
    const durableIdentity = orderedFrame ? latestValueDurableIdentity(msg.signal) : undefined;
    const durableCoalescing: RuntimeSignalCoalescing | undefined =
      durableIdentity && orderedFrame
        ? {
            identity: durableIdentity,
            durable: true,
            hasResourceSample:
              msg.signal.type === "AgentStateChanged" && msg.signal.rssBytes !== undefined,
            absorb: (previous) => {
              const chain = supersessionChains.get(previous);
              if (chain) superseded.unshift(...chain.superseded, chain.self);
            },
          }
        : undefined;
    if (durableCoalescing && orderedFrame)
      supersessionChains.set(durableCoalescing, {
        superseded,
        self: {
          signalId: msg.signalId,
          signal: msg.signal,
          envelope: text,
          ordinal: msg.ordinal,
          orderedFrame,
        },
      });
    const handleAndAcknowledge = async (span: Span, startedAt: number, end: () => void) => {
      if (msg.signal.type === "Handshake") {
        await handleSignalMessage(ws, msg.signalId, msg.signal, deps);
        return;
      }
      const receiptCommitted = (ack: RuntimeSignalAck) => {
        if (!orderedFrame || ack === "none") return;
        // Superseded slots settle first: they are lower sequences committed by
        // this frame's transaction, so the cursor never jumps their hole.
        for (const frame of [...superseded.map((entry) => entry.orderedFrame), orderedFrame]) {
          const sequence = prefix.settle(frame);
          if (sequence !== undefined) {
            const installed = stateStreamBySocket.get(ws);
            stateStreamBySocket.set(ws, {
              epoch: frame.epoch,
              highWater: sequence,
              snapshotHighWater: installed?.epoch === frame.epoch ? installed.snapshotHighWater : 0,
            });
            advanceCursor(frame.epoch, sequence);
          }
        }
      };
      const rejectSignal = deps.rejectSignal;
      const recordRejectedFrame = (frame: Omit<SupersededFrame, "orderedFrame">, error: Error) =>
        recordRejectedSignal(
          ws,
          {
            signalId: frame.signalId,
            signalType: frame.signal.type,
            agentId: "agentId" in frame.signal ? frame.signal.agentId : null,
            ordinal: frame.ordinal,
          },
          rejectSignal &&
            ((runtimeId, authority) =>
              rejectSignal({
                runtimeId,
                signalId: frame.signalId,
                signal: frame.signal,
                envelope: frame.envelope,
                outboxOrdinal: frame.ordinal,
                error,
                authority,
              })),
        );
      const rejectPermanently = async (error: Error): Promise<boolean> => {
        const current = await recordRejectedFrame(
          { signalId: msg.signalId, signal: msg.signal, envelope: text, ordinal: msg.ordinal },
          error,
        );
        if (!current) return false;
        const recorded: { signalId: string; rejection: RuntimeSignalRejection }[] = [];
        // Do not settle or release any frame until every absorbed refusal is
        // durable. An unrecorded absorbed frame still owns its prefix slot.
        for (const frame of superseded) {
          const rejection = await recordRejectedFrame(frame, error);
          if (!rejection) return false;
          recorded.push({ signalId: frame.signalId, rejection });
        }
        recorded.push({ signalId: msg.signalId, rejection: current });
        span.setAttribute("signal.ack", "rejected");
        span.setAttribute("signal.reject_code", current.code);
        receiptCommitted("completed");
        for (const frame of recorded)
          await sendRecordedSignalRejection(ws, frame.signalId, frame.rejection);
        for (const frame of recorded) await dispatchRejectedSignalRepair(frame.rejection);
        return true;
      };
      let outcome: RuntimeSignalMessageOutcome | undefined;
      try {
        outcome = await handleSignalMessage(
          ws,
          msg.signalId,
          msg.signal,
          deps,
          scheduleBackground,
          receiptCommitted,
          "agentId" in msg.signal ? taskByAgent.get(Number(msg.signal.agentId)) : undefined,
          superseded.map(({ signalId, signal }) => ({ signalId, signal })),
          text,
        );
      } catch (error) {
        if (error instanceof Error && (await rejectPermanently(error))) return;
        throw error;
      }
      const snapshot = outcome?.snapshotAdmission;
      if (!isSocketInvalidated(ws) && snapshot?.accepted) {
        // Install both socket trackers only from the handler's admitted barrier.
        stateStreamBySocket.set(ws, {
          epoch: snapshot.epoch,
          highWater: snapshot.highWater,
          snapshotHighWater: snapshot.highWater,
        });
        prefix.install(snapshot.epoch, snapshot.highWater);
        // Snapshot repair can change owner states independently of their wire report.
        for (const owner of taskByAgent.values()) delete owner.agentState;
      }
      if (outcome) receiptCommitted(outcome.ack);
      if (
        outcome?.ack !== "none" &&
        outcome &&
        msg.signal.type === "AgentStateChanged" &&
        !msg.signal.resourceRefresh
      ) {
        const cached = taskByAgent.get(Number(msg.signal.agentId));
        const state = msg.signal.state.newState;
        // Advisory only: mutable owner admission must revalidate this hint under lock.
        if (cached)
          cached.agentState =
            state === "starting" ? "working" : state === "memory_update" ? "dreaming" : state;
      }
      if (
        outcome &&
        outcome.ack !== "none" &&
        (msg.signal.type === "AgentSpawned" ||
          msg.signal.type === "AgentExited" ||
          msg.signal.type === "SpawnFailed")
      ) {
        const cached = taskByAgent.get(Number(msg.signal.agentId));
        if (cached) delete cached.agentState;
      }
      span.setAttribute("signal.ack", outcome?.ack ?? "none");
      let deferredEffects = outcome?.effects;
      const runEffects = async () => {
        const effects = deferredEffects;
        deferredEffects = undefined;
        await effects?.();
      };
      try {
        const runtimeId = runtimeIdBySocket.get(ws);
        if (
          !runtimeId ||
          msg.signal.type === "ActiveAgents" ||
          msg.signal.type === "PtyOutput" ||
          isEphemeralRuntimeTelemetrySignal(msg.signal) ||
          isSocketInvalidated(ws) ||
          !isSocketOpen(ws)
        )
          return;

        if (!outcome || outcome.ack === "none") return;
        if (
          msg.signal.type === "DevServerStarted" ||
          msg.signal.type === "DevServerFailed" ||
          msg.signal.type === "WireframePresented"
        ) {
          const authority = authorityBySocket.get(ws)?.authority;
          if (!authority || isSocketInvalidated(ws) || !isSocketOpen(ws)) return;

          await finalizeRuntimeCompletion(getDb(), runtimeId, msg.signal, authority);
        }
        if (deferredEffects) {
          releaseEarlyAck = earlyAckBudget.reserve(frameBytes);
          // Without refill headroom, finish this lane's effects before ACK.
          // Command ACKs remain independent, so effect dispatch can progress.
          if (!releaseEarlyAck) await runEffects();
        }
        if (isSocketInvalidated(ws) || !isSocketOpen(ws)) return;
        // FIFO on one socket: absorbed frames are released before this frame.
        for (const frame of superseded) await sendSignalAck(ws, frame.signalId);
        await new Promise<void>((resolve, reject) => {
          ws.send(
            serializeSignalAck({
              v: RUNTIME_PROTOCOL_VERSION,
              kind: "signalAck",
              signalId: msg.signalId,
            }),
            (error) => {
              if (error) {
                reject(error);
                return;
              }
              span.setAttribute("signal.ack_sent_ms", performance.now() - startedAt);
              end();
              resolve();
            },
          );
        });
      } catch (error) {
        recordSpanError(span, error instanceof Error ? error : String(error));
        throw error;
      } finally {
        // The transport span ends at ACK; the lane owns any remaining effects.
        end();
        await runEffects();
      }
    };
    const telemetryCoalescing: RuntimeSignalCoalescing | undefined =
      msg.signal.type === "ContextLength" ||
      msg.signal.type === "TokenUsage" ||
      msg.signal.type === "SpawnProgress" ||
      msg.signal.type === "RepoFetchDue"
        ? {
            identity: JSON.stringify([
              msg.signal.type,
              msg.signal.agentId,
              msg.signal.executionGeneration,
              msg.signal.spawnIncarnationId,
              "turnEpoch" in msg.signal ? msg.signal.turnEpoch : undefined,
            ]),
            positiveWindow: msg.signal.type === "ContextLength" && msg.signal.tokensMax > 0,
          }
        : undefined;
    let lane = RUNTIME_SIGNAL_BARRIER;
    void lanes
      .schedule(
        async () => {
          lane = await taskLane(msg.signal);
          return lane;
        },
        () => traceSignal(lane, handleAndAcknowledge),
        durableCoalescing ?? telemetryCoalescing,
      )
      .catch((err: Error) => {
        if (isTelemetry) {
          // Telemetry has no ACK, receipt or ordered registration, so a failed
          // frame is dropped like an over-budget one. Closing the socket would
          // disconnect every agent on the runtime.
          // Only the pg cause: drizzle's wrapper message carries the frame's parameters.
          const cause = dbCauseSuffix(err) || ` — ${err.name}`;
          console.warn(
            `[runtime-ws] Dropping telemetry frame, handler failed: type=${msg.signal.type} agent=${"agentId" in msg.signal ? msg.signal.agentId : "none"}${cause}`,
          );
          return;
        }
        // A failed statement logs only its pg cause: drizzle's wrapper carries bind values.
        const dbText = dbErrorLogText(err);
        const failure = `[runtime-ws] Error handling message, closing socket: type=${msg.signal.type}`;
        if (dbText === undefined) console.error(failure, err);
        else console.error(`${failure}: ${dbText}`);
        invalidateSocket(ws, "message handler failed");
      })
      .finally(() => {
        // Invalidated queued frames never enter the handler, but still own
        // their authentication reservation until the lane item settles.
        if (msg.signal.type === "Handshake") gate?.onHandshakeSettled();
        if (isTelemetry) {
          telemetryFrames -= 1;
          telemetryBytes -= frameBytes;
        } else {
          durableFrames -= 1;
          durableBytes -= frameBytes;
        }
        releaseEarlyAck?.();
      });
  });

  ws.on("close", () => {
    closeAuthenticatedRuntimeSocket(ws, deps, "socket closed");
  });

  ws.on("error", (err) => {
    console.error("[runtime-ws] Socket error:", err);
    // EventEmitter does not guarantee that an emitted `error` is followed by a
    // `close`. Start the same idempotent cleanup path here; a later close is a
    // no-op for this socket.
    closeAuthenticatedRuntimeSocket(ws, deps, "socket error");
  });

  // [ws-liveness-debug] Observe the runtime's liveness pings and our ability to
  // pong them. ws@8 auto-pongs on receipt, so a logged ping means we saw it and
  // queued a pong. `bufferedAmount` is the key signal: if it is high/growing,
  // the app→runtime write path is backpressured (the runtime is not reading), so
  // even the auto-pong cannot flush — which is what would trip the runtime's
  // liveness timeout. If pings simply stop appearing, they never reached us.
  ws.on("ping", (payload: Buffer) => {
    const rid = runtimeIdBySocket.get(ws) ?? "unknown";
    console.log(
      `[ws-liveness-debug] recv PING runtime=${rid} bufferedAmount=${String(ws.bufferedAmount)} at ${new Date().toISOString()}`,
    );
    const record = authorityBySocket.get(ws);
    if (!record || isSocketInvalidated(ws) || !deps.onRuntimePing) return;
    void Promise.resolve()
      .then(() =>
        deps.onRuntimePing?.(
          record.runtimeId,
          record.connectionId,
          record.activeConnectionSeq,
          payload,
        ),
      )
      .catch((err: Error) => {
        console.error(
          `[runtime-ws] Failed to refresh connection lease for runtime ${record.runtimeId}:`,
          err,
        );
      });
  });
}

const TASK_LANE_SIGNALS: ReadonlySet<RuntimeSignal["type"]> = new Set([
  "AgentSpawned",
  "AgentStateChanged",
  "AgentExited",
  "AgentInactivityObserved",
  "SpawnFailed",
  "WorktreeChanged",
  "CommitDetected",
  "InputSent",
  "InputDeliveryDropped",
  "ExternalMcpCall",
  "McpStdioExited",
  "ContextLength",
  "TokenUsage",
  "AgentResponseDelta",
  "AgentMessage",
  "SubagentMessage",
  "SessionStarted",
  "SessionResumable",
  "FeedbackRequested",
  "AgentArtifact",
  "WireframePresented",
  "DevServerStarted",
  "DevServerStopped",
  "DevServerFailed",
  "PlaywrightSessionsChanged",
  "BranchStatus",
  "McpCredentialsStale",
  "ForkContextCaptured",
  "ForkContextFailed",
  "RepoFetchDue",
  "SpawnProgress",
]);

/** A queued durable frame absorbed by a later same-identity frame. */
interface SupersededFrame {
  signalId: string;
  signal: RuntimeSignal;
  envelope: string;
  ordinal: number | undefined;
  orderedFrame: OrderedFrame;
}

/** Each latest-value frame's absorbed predecessors and its own frame. */
const supersessionChains = new WeakMap<
  RuntimeSignalCoalescing,
  { superseded: SupersededFrame[]; self: SupersededFrame }
>();

/**
 * Latest-value durable frames: a later same-identity frame carries the whole
 * fact, so a queued earlier one may be absorbed. Only frames with ordered
 * stream identity qualify, since their receipts complete in the ordered
 * transaction. Working frames that start a delivery, and every other durable
 * frame, keep their own turn.
 */
function latestValueDurableIdentity(signal: RuntimeSignal): string | undefined {
  if (!hasOrderedProjectionStateIdentity(signal)) return undefined;
  if (signal.type === "WorktreeChanged")
    return JSON.stringify([
      signal.type,
      signal.streamEpoch,
      signal.agentId,
      signal.executionGeneration,
      signal.spawnIncarnationId,
    ]);
  if (
    signal.type === "AgentStateChanged" &&
    !signal.resourceRefresh &&
    signal.state.newState === "working" &&
    signal.startedDeliveryId === undefined
  )
    return JSON.stringify([
      "AgentStateChanged:working",
      signal.streamEpoch,
      signal.agentId,
      signal.executionGeneration,
      signal.spawnIncarnationId,
      signal.turnEpoch,
    ]);
  return undefined;
}

function sendSignalAck(ws: WebSocket, signalId: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    ws.send(
      serializeSignalAck({ v: RUNTIME_PROTOCOL_VERSION, kind: "signalAck", signalId }),
      (error) => {
        if (error) reject(error);
        else resolve();
      },
    );
  });
}

function rawDataByteLength(data: WebSocket.RawData): number {
  if (Array.isArray(data)) return data.reduce((total, chunk) => total + chunk.length, 0);
  return data.byteLength;
}

function rawDataToUtf8(data: WebSocket.RawData): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (Array.isArray(data)) return Buffer.concat(data).toString("utf8");
  return Buffer.from(data).toString("utf8");
}

function handshakeContext(ws: WebSocket, signalId: string): RuntimeSignalContext {
  return {
    admissionDeadline: gateBySocket.get(ws)?.admissionDeadline,
    ws,
    signalId,
    runtimeId: null,
    connectionId: null,
    sessionAuthority: null,
    isSessionAuthoritative: () => !isSocketInvalidated(ws) && runtimeIdBySocket.has(ws),
    isSocketValid: () => !isSocketInvalidated(ws),
    rejectCredentials: () => {
      gateBySocket.get(ws)?.onCredentialsRejected();
    },
    stageAdmission: (pending, ack) => {
      if (
        !isSocketOpen(ws) ||
        isSocketInvalidated(ws) ||
        authorityBySocket.has(ws) ||
        pendingAdmissionBySocket.has(ws)
      )
        return false;
      const gate = gateBySocket.get(ws);
      if (!gate?.onAwaitingProof()) return false;
      pendingAdmissionBySocket.set(ws, pending);
      try {
        ws.send(serializeHandshakeAck(ack), (error) => {
          if (error) invalidateSocket(ws, "admission_failed", 1008);
        });
        return true;
      } catch {
        invalidateSocket(ws, "admission_failed", 1008);
        return false;
      }
    },
    acceptHandshake: (
      id,
      connectionId,
      activeConnectionSeq,
      capabilities = [],
      fingerprint,
      credential = { mode: "local" },
    ) => {
      // Keep the transport-state check, local sequence guard, and install
      // synchronous: a close event cannot interleave within this block.
      if (isSocketInvalidated(ws) || ws.readyState !== WebSocket.OPEN) return false;
      // A socket authenticates exactly once. Accepting another handshake
      // would make its immutable close authority disagree with routing.
      if (authorityBySocket.has(ws)) return false;

      const installedSeq = activeSeqByRuntimeId.get(id);
      if (installedSeq !== undefined && installedSeq > activeConnectionSeq) return false;

      const prev = socketsByRuntimeId.get(id);
      if (prev && prev !== ws) {
        console.log(`[runtime-ws] Runtime ${id} reconnected (replacing previous socket)`);
        invalidateSocket(prev, `superseded by a newer connection for runtime ${id}`);
      } else {
        console.log(`[runtime-ws] Runtime ${id} connected`);
      }
      socketsByRuntimeId.set(id, ws);
      activeSeqByRuntimeId.set(id, activeConnectionSeq);
      runtimeIdBySocket.set(ws, id);
      connectionIdBySocket.set(ws, connectionId);
      authorityBySocket.set(
        ws,
        Object.freeze({
          runtimeId: id,
          connectionId,
          activeConnectionSeq,
          authority: sessionAuthority(id, connectionId, activeConnectionSeq),
          fingerprint,
        }),
      );
      credentialsBySocket.set(ws, credential);
      armCredentialExpiry(ws);
      const capabilitySet = new Set(capabilities);
      capabilitiesByRuntimeId.set(id, capabilitySet);
      capabilitiesBySocket.set(ws, capabilitySet);
      runtimeReplicaPort()?.changed();
      gateBySocket.get(ws)?.onAdmitted();
      gateBySocket.delete(ws);
      clearPendingAdmission(ws);
      return true;
    },
  };
}

type RuntimeSignalMessageOutcome = RuntimeSignalOutcome;

async function handleSignalMessage(
  ws: WebSocket,
  signalId: string,
  signal: RuntimeSignal,
  deps: RuntimeWsDeps,
  scheduleBackground?: (work: () => Promise<void>) => void,
  onReceiptCommitted?: (ack: RuntimeSignalAck) => void,
  ownerTask?: RuntimeSignalContext["ownerTask"],
  supersededSignals?: RuntimeSignalContext["supersededSignals"],
  envelope?: string,
): Promise<RuntimeSignalMessageOutcome | undefined> {
  if (isSocketInvalidated(ws)) return;

  const runtimeId = runtimeIdBySocket.get(ws) ?? null;
  const agentId = "agentId" in signal ? (signal as { agentId?: string }).agentId : undefined;

  return tracer.startActiveSpan(
    "ws.runtime.message",
    {
      attributes: {
        "ws.endpoint": "/ws/runtime",
        "message.kind": signal.type,
        ...(runtimeId && { "runtime.id": runtimeId }),
        ...(typeof agentId === "string" && { "agent.id": agentId }),
      },
    },
    async (span): Promise<RuntimeSignalMessageOutcome | undefined> => {
      try {
        if (signal.type === "Handshake") {
          const ctx = handshakeContext(ws, signalId);
          await deps.onSignal(signal, ctx);
          return;
        }

        if (!runtimeId) {
          recordError(span, new Error("Signal before handshake"));
          invalidateSocket(ws, "signal before handshake");
          return;
        }

        if (signal.type === "ActiveAgents" && !isSocketInvalidated(ws)) {
          if (signal.streamEpoch === undefined || signal.stateSequenceHighWater === undefined) {
            invalidateSocket(ws, "ActiveAgents missing state stream barrier");
            return {
              ack: "none",
              ackAt: "effects",
              snapshotAdmission: { accepted: false, reason: "missing_stream_barrier" },
            };
          }
          const expectedConnectionId = connectionIdBySocket.get(ws);
          if (signal.connectionId !== expectedConnectionId) {
            recordError(
              span,
              new Error(
                `ActiveAgents connectionId mismatch: expected ${String(expectedConnectionId)}, received ${signal.connectionId}`,
              ),
            );
            // This is a session-identity violation: the frame claims a session
            // other than the one authenticated on this socket. Treat it like a
            // signal before handshake and close the untrusted connection.
            invalidateSocket(ws, "ActiveAgents connectionId mismatch");
            return {
              ack: "none",
              ackAt: "effects",
              snapshotAdmission: { accepted: false, reason: "connection_mismatch" },
            };
          }

          const expectedDigest = activeAgentsSnapshotDigest(signal.agents, {
            streamEpoch: signal.streamEpoch,
            stateSequenceHighWater: signal.stateSequenceHighWater,
          });
          if (signal.snapshotDigest !== expectedDigest) {
            recordError(
              span,
              new Error(
                `ActiveAgents snapshotDigest mismatch for ${String(signal.agents.length)} agents: expected ${expectedDigest}, received ${signal.snapshotDigest}`,
              ),
            );
            // Do not close for a digest mismatch. A deterministic producer bug
            // would otherwise reconnect and resend the same invalid snapshot in
            // a hot loop, while dropping this one frame preserves commands and
            // loses only the reconciliation that closing would also have lost.
            return {
              ack: "none",
              ackAt: "effects",
              snapshotAdmission: { accepted: false, reason: "digest_mismatch" },
            };
          }
          const installed = stateStreamBySocket.get(ws);
          if (
            installed?.epoch === signal.streamEpoch &&
            signal.stateSequenceHighWater < installed.highWater
          ) {
            // A delayed snapshot within one process cannot roll the barrier back.
            return {
              ack: "none",
              ackAt: "effects",
              snapshotAdmission: { accepted: false, reason: "stale_snapshot" },
            };
          }
          if (installed && installed.epoch !== signal.streamEpoch) {
            invalidateSocket(ws, "ActiveAgents changed process stream epoch within one connection");
            return {
              ack: "none",
              ackAt: "effects",
              snapshotAdmission: { accepted: false, reason: "epoch_mismatch" },
            };
          }
          if (maintenanceMode()) {
            const session = authorityBySocket.get(ws);
            if (
              !session ||
              !(await session.authority.runFenced(getDb(), () => Promise.resolve(true)))
            )
              return;
            if (
              maintenanceMode() === "activation" &&
              !drainingSockets().has(ws) &&
              !isSocketInvalidated(ws) &&
              socketsByRuntimeId.get(runtimeId) === ws
            ) {
              heldSessions.set(runtimeId, {
                runtimeId,
                connectionId: session.connectionId,
                activeConnectionSeq: session.activeConnectionSeq,
              });
              runtimeReplicaPort()?.changed();
            }
            // No snapshotAdmission: no durable or socket replay barrier.
            return;
          }
        } else if (isOrderedProjectionStateSignal(signal)) {
          const allowsMissingOrder =
            signal.type === "WorktreeChanged" || signal.type === "CommitDetected";
          if (!hasOrderedProjectionStateIdentity(signal)) {
            if (!allowsMissingOrder) {
              invalidateSocket(ws, "ordered state signal missing stream identity");
              return;
            }
          } else {
            const installed = stateStreamBySocket.get(ws);
            if (installed?.epoch !== signal.streamEpoch) {
              invalidateSocket(
                ws,
                "ordered state signal before matching ActiveAgents stream epoch",
              );
              return;
            }
            // Repository facts are not carried by the snapshot, so falling
            // below its high-water does not make them obsolete. Another
            // task's applied frame does not either: tasks overtake each other.
            if (signal.stateSequence <= installed.snapshotHighWater && !allowsMissingOrder) {
              logStateDecision({
                subject: "runtime",
                subjectId: runtimeId,
                decision: "obsolete",
                reason: "sequence_at_or_below_socket_high_water",
                site: "connection.ordered-gate",
                runtimeId,
                signalId,
                signalType: signal.type,
                streamEpoch: signal.streamEpoch,
                stateSequence: signal.stateSequence,
                detail: { socket_high_water: installed.snapshotHighWater },
              });
            }
          }
          // A frame at or below the socket's high-water carries a fact that is
          // already recorded — normally the reconnect case, where the runtime
          // replays the head of its outbox and the ActiveAgents snapshot that
          // preceded it already covered that sequence (the outbox advances its
          // high-water on append, not on ack).
          //
          // Returning here would skip the durable path, leave no receipt, and so
          // send no `signalAck`. The runtime has no retransmit timer, so this
          // frame would occupy its bounded outbox window indefinitely.
          // Fall through instead: the durable path classifies it as
          // `sequence_superseded`, writes the receipt, and the ack releases it.
        }

        const outcome = await deps.onSignal(signal, {
          deferReceiptEffects: true,
          onReceiptCommitted,
          ownerTask,
          ...(supersededSignals?.length ? { supersededSignals } : {}),
          scheduleBackground,
          ws,
          signalId,
          envelope,
          runtimeId,
          connectionId: connectionIdBySocket.get(ws) ?? null,
          sessionAuthority: authorityBySocket.get(ws)?.authority ?? null,
          isSessionAuthoritative: () => {
            const record = authorityBySocket.get(ws);
            return (
              !isSocketInvalidated(ws) &&
              record !== undefined &&
              socketsByRuntimeId.get(runtimeId) === ws &&
              activeSeqByRuntimeId.get(runtimeId) === record.activeConnectionSeq
            );
          },
          isSocketValid: () => !isSocketInvalidated(ws),
          acceptHandshake: () => false,
        });
        if (signal.type === "ActiveAgents" && !isSocketInvalidated(ws)) {
          const admission = outcome?.snapshotAdmission;
          if (!admission)
            throw new Error("ActiveAgents handler did not report its admission outcome");
          if (
            !admission.accepted &&
            [
              "session_superseded",
              "authority_moved",
              "runtime_missing",
              "missing_authority",
            ].includes(admission.reason)
          )
            invalidateSocket(ws, "ActiveAgents session authority lost");
        }
        return outcome || undefined;
      } catch (err) {
        // Re-thrown into the message chain, whose catch logs it once.
        recordSpanError(span, err instanceof Error ? err : String(err));
        throw err;
      } finally {
        span.end();
      }
    },
  );
}

export const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;

export function runtimeHasCapability(runtimeId: string, capability: string): boolean {
  const remote = preferredRemoteRuntime(runtimeId);
  return remote
    ? remote.capabilities.includes(capability)
    : (capabilitiesByRuntimeId.get(runtimeId)?.has(capability) ?? false);
}

export async function sendCommandWithAck(
  runtimeId: string,
  message: ControlPlaneToRuntimeMessage,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  requiredCapabilities?: string | readonly string[],
  authority?: SessionAuthority,
  beforeDispatch?: BeforeRuntimeDispatch,
  dispatchFence?: RuntimeDispatchFence,
): Promise<CommandAckMessage> {
  assertRuntimeIoOutsideTransaction(message.command.type);
  const remote = preferredRemoteRuntime(runtimeId);
  const port = runtimeReplicaPort();
  // Pending input is never relayed: its durable row waits for the owner
  // replica's drain pass.
  if (remote && port && message.command.type === "SendInput" && message.command.deliveryAttemptId)
    throw new RuntimeSocketOnAnotherReplicaError(runtimeId);
  if (remote && port)
    return port
      .send({
        runtimeId,
        message,
        timeoutMs,
        authority,
        beforeDispatch,
        dispatchFence,
        requiredCapabilities:
          typeof requiredCapabilities === "string"
            ? [requiredCapabilities]
            : (requiredCapabilities ?? []),
      })
      .catch((error: Error) => {
        throw restoreRuntimeRelayError(error);
      })
      .finally(() => {
        // The owner replica's dispatch result follows its socket write; the
        // relay hand-off alone releases nothing.
        noteRuntimeCommandFrame(message.command);
      });
  return sendCommandWithAckLocal(
    runtimeId,
    message,
    timeoutMs,
    requiredCapabilities,
    authority,
    beforeDispatch,
    dispatchFence,
  );
}

/** Another replica owns this runtime's current socket. */
export function runtimeSocketOnAnotherReplica(runtimeId: string): boolean {
  return runtimeReplicaPort() !== undefined && preferredRemoteRuntime(runtimeId) !== undefined;
}

function preferredRemoteRuntime(runtimeId: string): RuntimePresence | undefined {
  const remote = runtimeReplicaPort()?.remote(runtimeId);
  if (!remote) return undefined;
  const ws = socketsByRuntimeId.get(runtimeId);
  if (
    !ws ||
    !isSocketOpen(ws) ||
    (authorityBySocket.get(ws)?.activeConnectionSeq ?? -1) < remote.activeConnectionSeq
  )
    return remote;
  return undefined;
}

export function localRuntimePresence(): RuntimePresence[] {
  const sessions: RuntimePresence[] = [];
  for (const [runtimeId, ws] of socketsByRuntimeId) {
    const authority = authorityBySocket.get(ws);
    if (!authority || !isSocketOpen(ws)) continue;
    sessions.push({
      runtimeId,
      connectionId: authority.connectionId,
      activeConnectionSeq: authority.activeConnectionSeq,
      capabilities: [...(capabilitiesBySocket.get(ws) ?? [])],
      ready: readySessions.get(runtimeId)?.connectionId === authority.connectionId,
      ...(heldSessions.get(runtimeId)?.connectionId === authority.connectionId
        ? { maintenanceRun: process.env.UNC_OBSERVER_RUN }
        : {}),
    });
  }
  return sessions;
}

// Logical callers may join a physical fetch only within the same repository
// authority. The dispatch descriptor travels with both local and relayed sends.
const fetchScope = z.object({
  target: z.object({ projectId: z.string() }),
  pinnedAccess: z.object({ remoteId: z.string() }).optional(),
});

function boundedFetchScope(fence?: RuntimeDispatchFence) {
  if (fence?.policy?.kind !== "repo-runtime") return null;
  const { target, pinnedAccess } = fetchScope.parse(fence.policy.args);
  return [target.projectId, pinnedAccess?.remoteId ?? null];
}

export async function sendCommandWithAckLocal(
  runtimeId: string,
  message: ControlPlaneToRuntimeMessage,
  timeoutMs: number = DEFAULT_COMMAND_TIMEOUT_MS,
  requiredCapabilities?: string | readonly string[],
  authority?: SessionAuthority,
  /** Durable outbox marker committed only after a usable socket is selected. */
  beforeDispatch?: () => Promise<void>,
  /** Hold a durable authorization lock through synchronous registry + ws.send. */
  dispatchFence?: RuntimeDispatchFence,
  deadline: number = Date.now() + timeoutMs,
): Promise<CommandAckMessage> {
  assertRuntimeIoOutsideTransaction(message.command.type);
  const ws = socketsByRuntimeId.get(runtimeId);
  if (!ws || isSocketInvalidated(ws) || ws.readyState !== WebSocket.OPEN) {
    throw new CommandNotDispatchedError(`Runtime not connected: ${runtimeId}`, {
      sessionUnavailable: true,
    });
  }
  // A draining runtime drops commands without an ACK; the work waits for the
  // next instance's ready snapshot instead.
  if (drainingSockets().has(ws)) {
    throw new RuntimeDrainingError(runtimeId);
  }
  // Reject an already-stale selection before doing any durable boundary work.
  // When a beforeDispatch hook is present, the identical authority is checked
  // again in the synchronous registration + ws.send region below.
  if (
    authority !== undefined &&
    (authority.runtimeId !== runtimeId || connectionIdBySocket.get(ws) !== authority.connectionId)
  ) {
    return Promise.reject(
      new SessionSupersededError(
        `Runtime ${runtimeId} connection does not match expected session: ${authority.connectionId}`,
      ),
    );
  }
  const socketAuthority = authorityBySocket.get(ws);
  if (
    authority !== undefined &&
    socketAuthority?.activeConnectionSeq !== authority.activeConnectionSeq
  ) {
    return Promise.reject(
      new SessionSupersededError(
        `Runtime ${runtimeId} connection does not match expected sequence: ${String(authority.activeConnectionSeq)}`,
      ),
    );
  }
  const required = new Set(
    typeof requiredCapabilities === "string" ? [requiredCapabilities] : requiredCapabilities,
  );
  const pushCapability = pinnedPushCapability(message.command);
  if (pushCapability) required.add(pushCapability);
  // The socket owner also derives provider requirements from the message; a
  // relay request cannot omit the capability and downgrade the operation.
  if (message.command.type === "ProviderOp") {
    if (message.command.resultFeatures?.includes("branch_rule_credentials"))
      required.add(BRANCH_RULE_CREDENTIALS_CAPABILITY);
    const capability = providerOperationCapability(message.command.op);
    if (capability !== undefined) required.add(capability);
  }
  if (message.command.type === "FetchRepo" && message.command.requestHead) {
    const policy = dispatchFence?.policy;
    if (
      !authority ||
      policy?.kind !== "repo-runtime" ||
      !policy.args ||
      typeof policy.args !== "object" ||
      !("lineageDigest" in policy.args) ||
      policy.args.lineageDigest !== hashTaskStatePayload(message.command)
    )
      throw new CommandNotDispatchedError("Missing request lineage policy");
    required.add("pinned-lineage-v1");
  }
  const pinned = pinnedSocketPolicy(message.command, dispatchFence?.policy, !!beforeDispatch);
  if (pinned) {
    if (!authority) throw new CommandNotDispatchedError("Missing publication session");
    validateDispatchPolicy(pinned);
    required.add(PINNED_PUBLICATION_CAPABILITY);
  }
  const requireSocketCapabilities = () => {
    const capabilities = capabilitiesBySocket.get(ws);
    for (const capability of required) {
      if (!capabilities?.has(capability)) {
        throw new CommandNotDispatchedError(
          `Runtime ${runtimeId} connection does not support required capability: ${capability}`,
          { missingCapabilities: [capability] },
        );
      }
    }
  };
  requireSocketCapabilities();

  const dispatchedMessage = message;
  const { commandId } = dispatchedMessage;
  const commandType = dispatchedMessage.command.type;
  const json = serializeControlPlaneMessage(dispatchedMessage);
  const payloadBytes = Buffer.byteLength(json, "utf8");
  if (payloadBytes > MAX_SERIALIZED_RUNTIME_COMMAND_BYTES) {
    throw new CommandPayloadTooLargeError(payloadBytes, MAX_SERIALIZED_RUNTIME_COMMAND_BYTES);
  }

  // The selected socket and durable command identity are now known. Persist
  // dispatch intent here, not when an effect is merely claimed. The final
  // synchronous authority check below closes replacement races during this
  // database await; a loser is a proven no-send and may safely re-arm.
  await beforeDispatch?.();

  const span = tracer.startSpan("ws.runtime.send", {
    attributes: {
      "runtime.id": runtimeId,
      "command.id": commandId,
      "command.type": commandType,
    },
  });

  const boundedFetchKey =
    dispatchedMessage.command.type === "FetchRepo" &&
    dispatchedMessage.command.deadlineMs !== undefined
      ? JSON.stringify([
          runtimeId,
          dispatchedMessage.command.repoUrl,
          dispatchedMessage.command.verifiedOwner.provider,
          dispatchedMessage.command.verifiedOwner.forgeOrigin,
          dispatchedMessage.command.verifiedOwner.repositoryId,
          dispatchedMessage.command.branch ?? null,
          boundedFetchScope(dispatchFence),
          dispatchedMessage.command.requestHead?.number ?? null,
          dispatchedMessage.command.requestHead?.sha ?? null,
        ])
      : undefined;
  let dispatch!: () => void;
  const progress: { entered: boolean; sentAt?: Date } = { entered: false };
  const result = new Promise<CommandAckMessage>((resolve, reject) => {
    dispatch = () => {
      if (progress.entered) throw new Error("Runtime dispatch policy invoked send twice");
      progress.entered = true;
      if (Date.now() >= deadline)
        throw new CommandNotDispatchedError("Runtime command deadline elapsed before dispatch");
      // Repeat the exact socket identity check immediately beside registration
      // and ws.send(). This executor is synchronous, so replacement cannot
      // interleave between the server-issued sequence check and dispatch.
      const dispatchAuthority = authorityBySocket.get(ws);
      if (!isSocketOpen(ws))
        throw new CommandNotDispatchedError(`Runtime not connected: ${runtimeId}`, {
          sessionUnavailable: true,
        });
      if (
        isSocketInvalidated(ws) ||
        socketsByRuntimeId.get(runtimeId) !== ws ||
        (authority !== undefined &&
          (dispatchAuthority?.runtimeId !== authority.runtimeId ||
            dispatchAuthority.connectionId !== authority.connectionId ||
            dispatchAuthority.activeConnectionSeq !== authority.activeConnectionSeq))
      ) {
        const expectedSession = authority
          ? `${authority.connectionId}/${String(authority.activeConnectionSeq)}`
          : (connectionIdBySocket.get(ws) ?? "selected socket");
        const error = new SessionSupersededError(
          `Runtime ${runtimeId} connection does not match expected session: ${expectedSession}`,
        );
        recordSpanError(span, error);
        span.end();
        reject(error);
        // Nothing was written: the dispatch fence must not commit as sent.
        throw error;
      }
      // RuntimeDraining can settle while beforeDispatch or the fence awaited
      // the database; the draining runtime would drop this command unACKed.
      if (drainingSockets().has(ws)) {
        const error = new RuntimeDrainingError(runtimeId);
        recordSpanError(span, error);
        span.end();
        reject(error);
        throw error;
      }
      if (maintenanceMode()) {
        const held = heldSessions.get(runtimeId);
        requireMaintenanceSend(
          message.command,
          !!held &&
            held.connectionId === dispatchAuthority?.connectionId &&
            held.activeConnectionSeq === dispatchAuthority.activeConnectionSeq,
        );
      }
      requireSocketCapabilities();
      // The socket owner retains the physical operation across relay/client timeouts.
      // Joining still runs the caller's dispatch fence.
      const existingFetch =
        boundedFetchKey === undefined ? undefined : boundedRepoFetches.get(boundedFetchKey);
      if (existingFetch) {
        void existingFetch.then(
          (ack) => {
            span.end();
            // The operation is shared; each local/relayed request keeps its logical identity.
            resolve({ ...ack, commandId });
          },
          (error: Error) => {
            recordSpanError(span, error);
            span.end();
            reject(error);
          },
        );
        return;
      }
      const dispatchedAt = new Date();
      // Runtime execution bounds own completion; reader budgets do not cancel this waiter.
      const timer =
        boundedFetchKey !== undefined
          ? undefined
          : setTimeout(
              () => {
                pendingByCommandId.delete(commandId);
                const err = new CommandAckTimeoutError({
                  runtimeId,
                  commandId,
                  commandType,
                  dispatchedAt,
                  timeoutMs,
                });
                recordSpanError(span, err);
                span.end();
                reject(err);
              },
              Math.max(1, deadline - Date.now()),
            );

      if (boundedFetchKey !== undefined) {
        boundedRepoFetches.set(boundedFetchKey, result);
        const release = () => {
          if (boundedRepoFetches.get(boundedFetchKey) === result)
            boundedRepoFetches.delete(boundedFetchKey);
        };
        void result.then(release, release);
      }
      pendingByCommandId.set(commandId, {
        runtimeId,
        ws,
        connectionId: connectionIdBySocket.get(ws),
        activeConnectionSeq: authorityBySocket.get(ws)?.activeConnectionSeq,
        resolve: (receivedAck) => {
          const ack = safeGitPatVerificationAck(dispatchedMessage.command, receivedAck);
          span.setStatus({ code: SpanStatusCode.OK });
          if (ack.error) {
            span.setAttribute("ack.error", ack.error);
          }
          span.end();
          resolve(ack);
        },
        reject: (err) => {
          recordSpanError(span, err);
          span.end();
          reject(err);
        },
        timer,
        commandType,
        dispatchedAt,
      });

      try {
        ws.send(json);
        progress.sentAt = dispatchedAt;
        // The admitted row's frame is on the socket: its commit's browser
        // publications may run now (`replica/publication-gate.ts`).
        noteRuntimeCommandFrame(message.command);
      } catch (e) {
        clearTimeout(timer);
        pendingByCommandId.delete(commandId);
        const cause = e instanceof Error ? e : new Error(String(e));
        const err = new CommandNotDispatchedError(cause.message, { cause });
        recordSpanError(span, err);
        span.end();
        reject(err);
        // A dispatch fence owns database changes that become valid only if
        // the synchronous send succeeds. Propagate the refusal so its
        // transaction rolls those changes back.
        throw err;
      }
    };
  });
  // A refused dispatch rejects `result` synchronously, but the caller only
  // sees it after the fence's transaction has rolled back, which takes a
  // database round trip. Mark it handled now so that window cannot surface
  // as an unhandled rejection; the returned promise still rejects for callers.
  void result.catch(() => undefined);
  try {
    if (pinned && authority) {
      await executeDispatchPolicy(
        { db: getDb(), authority, command: message.command },
        pinned,
        dispatch,
      );
    } else if (dispatchFence) await dispatchFence(dispatch);
    else dispatch();
    if (!progress.entered)
      throw new CommandNotDispatchedError("Runtime dispatch policy declined the command");
  } catch (error) {
    // A synchronous send refusal rejects the command promise and also throws
    // through the dispatch fence so its transaction can roll back.
    if (progress.sentAt !== undefined) {
      const pending = pendingByCommandId.get(commandId);
      // A failed dispatch transaction cannot erase ownership of a bounded
      // physical fetch: keep its terminal ACK/socket-loss observer installed.
      if (
        boundedFetchKey === undefined &&
        pending?.ws === ws &&
        pending.dispatchedAt === progress.sentAt
      ) {
        clearTimeout(pending.timer);
        pendingByCommandId.delete(commandId);
      }
      const ambiguous = new CommandAckLostError({
        runtimeId,
        commandId,
        commandType,
        dispatchedAt: progress.sentAt,
        message: "Runtime command sent before its dispatch transaction failed",
      });
      recordSpanError(span, ambiguous);
      span.end();
      throw ambiguous;
    }
    const cause = error instanceof Error ? error : new Error(String(error));
    recordSpanError(span, cause);
    span.end();
    throw error;
  }
  return result;
}

/** Reject in-flight commands for a runtime when its socket drops. */
export function rejectPendingCommandsForRuntime(runtimeId: string): void {
  for (const [id, p] of pendingByCommandId) {
    if (p.runtimeId !== runtimeId) continue;
    clearTimeout(p.timer);
    pendingByCommandId.delete(id);
    p.reject(
      new CommandAckLostError({
        runtimeId: p.runtimeId,
        commandId: id,
        commandType: p.commandType,
        dispatchedAt: p.dispatchedAt,
        message: `Runtime socket closed before CommandAck: ${id}`,
      }),
    );
  }
}

/** Reject only commands dispatched on an invalidated socket. */
export function rejectPendingCommandsForSocket(ws: WebSocket, error: Error): void {
  for (const [id, p] of pendingByCommandId) {
    if (p.ws !== ws) continue;
    clearTimeout(p.timer);
    pendingByCommandId.delete(id);
    p.reject(
      new CommandAckLostError({
        runtimeId: p.runtimeId,
        commandId: id,
        commandType: p.commandType,
        dispatchedAt: p.dispatchedAt,
        message: error.message,
      }),
    );
  }
}

/** Publish only after the installed socket's ActiveAgents snapshot reconciles. */
export function markRuntimeReady(
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
): boolean {
  const current = readySessions.get(runtimeId);
  if (
    (activeSeqByRuntimeId.get(runtimeId) ?? activeConnectionSeq) > activeConnectionSeq ||
    (current && current.activeConnectionSeq > activeConnectionSeq) ||
    (current?.connectionId === connectionId && current.activeConnectionSeq === activeConnectionSeq)
  )
    return false;
  const installed = installedSocketForConnection(runtimeId, connectionId);
  if (installed && drainingSockets().has(installed)) return false;
  readySessions.set(runtimeId, { runtimeId, connectionId, activeConnectionSeq });
  runtimeReplicaPort()?.changed();
  return true;
}

/** The exact local session can still send, and no replacement is preferred. */
export function isLocalRuntimeSessionReady(authority: SessionAuthority): boolean {
  const { runtimeId, connectionId, activeConnectionSeq } = authority;
  const ready = readySessions.get(runtimeId);
  if (ready?.connectionId !== connectionId || ready.activeConnectionSeq !== activeConnectionSeq)
    return false;
  const ws = installedSocketForConnection(runtimeId, connectionId);
  return (
    ws !== undefined &&
    activeSeqByRuntimeId.get(runtimeId) === activeConnectionSeq &&
    isSocketOpen(ws) &&
    !isSocketInvalidated(ws) &&
    !drainingSockets().has(ws) &&
    preferredRemoteRuntime(runtimeId) === undefined
  );
}

/** A delayed close for an old socket cannot erase the replacement session. */
export function markRuntimeUnready(
  runtimeId: string,
  connectionId: string,
  activeConnectionSeq: number,
): void {
  const held = heldSessions.get(runtimeId);
  if (held?.connectionId === connectionId && held.activeConnectionSeq === activeConnectionSeq) {
    heldSessions.delete(runtimeId);
    runtimeReplicaPort()?.changed();
  }
  const current = readySessions.get(runtimeId);
  if (
    current?.connectionId === connectionId &&
    current.activeConnectionSeq === activeConnectionSeq
  ) {
    readySessions.delete(runtimeId);
    runtimeReplicaPort()?.changed();
  }
}

/**
 * The runtime behind this session began terminal shutdown. The session stays
 * open for its drain but is withdrawn from readiness and dispatch until a
 * replacement session reconciles.
 */
export function markRuntimeDraining(runtimeId: string, connectionId: string): void {
  const ws = installedSocketForConnection(runtimeId, connectionId);
  if (!ws) return;
  drainingSockets().add(ws);
  const authority = authorityBySocket.get(ws);
  if (authority) markRuntimeUnready(runtimeId, connectionId, authority.activeConnectionSeq);
}

/**
 * Whether this socket announced `RuntimeDraining`. The announcement rides the
 * socket's barrier lane, so every later frame on it observes the mark. Keyed by
 * the socket itself, not its routing identity: invalidation clears that
 * identity at close, while membership lasts until `cleanupRuntimeSocket`, which
 * runs only after `drainSocketWork` has joined the receipts already running.
 */
export function isRuntimeSocketDraining(ws: WebSocket): boolean {
  return drainingSockets().has(ws);
}

/** The socket a stub session installed, for tests that drive its frames. */
export function stubRuntimeSocketForTests(runtimeId: string): WebSocket | undefined {
  return socketsByRuntimeId.get(runtimeId);
}

/** This exact session already completed its readiness transition in this process. */
export function isRuntimeSessionMarkedReady(authority: SessionAuthority): boolean {
  const ready = readySessions.get(authority.runtimeId);
  return (
    ready?.connectionId === authority.connectionId &&
    ready.activeConnectionSeq === authority.activeConnectionSeq
  );
}

export function localReadySessions(runId?: string): LocalReadySession[] {
  if (runId && (maintenanceMode() !== "activation" || runId !== process.env.UNC_OBSERVER_RUN))
    return [];
  return [...(runId ? heldSessions : readySessions).values()].map((session) => ({ ...session }));
}

/** Ready routing candidates across replicas; maintenance uses localReadySessions. */
export function readyRuntimeSessions(runId?: string): LocalReadySession[] {
  const sessions = new Map(
    localReadySessions(runId).map((session) => [session.runtimeId, session]),
  );
  const port = runtimeReplicaPort();
  for (const id of port?.remoteIds() ?? []) {
    const remote = port?.remote(id);
    if (
      !remote ||
      (runId ? remote.maintenanceRun !== runId : !remote.ready) ||
      (sessions.get(id)?.activeConnectionSeq ?? -1) >= remote.activeConnectionSeq
    )
      continue;
    sessions.set(id, {
      runtimeId: id,
      connectionId: remote.connectionId,
      activeConnectionSeq: remote.activeConnectionSeq,
    });
  }
  return [...sessions.values()];
}

export function isRuntimeConnected(runtimeId: string): boolean {
  return (
    preferredRemoteRuntime(runtimeId) !== undefined ||
    socketsByRuntimeId.get(runtimeId)?.readyState === WebSocket.OPEN
  );
}

/**
 * Liveness for a wait on work a runtime already accepted. A command relayed to a
 * peer's socket keeps counting a fresh durable session while this replica's
 * view of remote owners is incomplete (transport unready or rediscovering after
 * an interruption). Local and Redis-free work keeps {@link isRuntimeConnected}.
 */
export async function isRuntimeStillConnected(
  db: AppDbOrTx,
  runtimeId: string,
  relayed: boolean,
): Promise<boolean> {
  if (isRuntimeConnected(runtimeId)) return true;
  const port = runtimeReplicaPort();
  if (!relayed || !port || port.presenceComplete()) return false;
  return isRuntimeConnectedDb(db, runtimeId);
}

/**
 * Return authority for the currently installed, open socket for a runtime.
 * Resolve this from the runtime that owns the work, never from the flow that
 * happened to discover it.
 */
export function authorityForRuntime(runtimeId: string): SessionAuthority | null {
  const remote = preferredRemoteRuntime(runtimeId);
  if (remote) return sessionAuthority(runtimeId, remote.connectionId, remote.activeConnectionSeq);
  const ws = socketsByRuntimeId.get(runtimeId);
  if (!ws || isSocketInvalidated(ws) || ws.readyState !== WebSocket.OPEN) return null;
  const authority = authorityBySocket.get(ws)?.authority;
  if (!authority) {
    throw new Error(
      `Runtime ${runtimeId} has a routed socket without session identity; fenced work is unsafe`,
    );
  }
  return authority;
}

/** Returns all runtime IDs that currently have an open WebSocket connection. */
/**
 * The session of every runtime socket this process holds, one per runtime.
 * Remote replicas' runtimes are not included.
 */
export function localRuntimeSessionAuthorities(): {
  runtimeId: string;
  authority: SessionAuthority;
}[] {
  const sessions: { runtimeId: string; authority: SessionAuthority }[] = [];
  for (const [runtimeId, ws] of socketsByRuntimeId) {
    const record = authorityBySocket.get(ws);
    if (record?.runtimeId === runtimeId) sessions.push({ runtimeId, authority: record.authority });
  }
  return sessions;
}

export function getConnectedRuntimeIds(): string[] {
  return [...new Set([...socketsByRuntimeId.keys(), ...(runtimeReplicaPort()?.remoteIds() ?? [])])];
}

/** Close the runtime WebSocketServer, waiting for it to finish.
 *
 * With `noServer: true`, `wss.close()` does not terminate existing clients.
 * Terminate each client first so the `close` callback fires promptly.
 */
export function closeRuntimeWss(): Promise<void> {
  for (const client of wss.clients) {
    client.terminate();
  }
  return new Promise((resolve, reject) => {
    wss.close((err) => {
      if (err) reject(err);
      else resolve();
    });
  });
}

/**
 * Dev hook: register a stub open socket so a seeded runtime reads as connected
 * (`isRuntimeConnected` → true) without a live runtime process. Used only by the
 * in-process dev seed (`DEV_SEED=1`) so the dev server's task setup / composer
 * surfaces render their runtime-gated controls. Never called in prod.
 */
export function registerStubRuntimeSocket(
  runtimeId: string,
  capabilities: readonly string[] = [],
): SessionAuthority {
  const previous = socketsByRuntimeId.get(runtimeId);
  if (previous) {
    rejectPendingCommandsForSocket(
      previous,
      new SessionSupersededError(`Runtime ${runtimeId} stub session was replaced`),
    );
    runtimeIdBySocket.delete(previous);
    connectionIdBySocket.delete(previous);
    authorityBySocket.delete(previous);
    capabilitiesBySocket.delete(previous);
  }
  const ws = {
    readyState: WebSocket.OPEN,
    send: () => {
      throw new Error(`Stub runtime ${runtimeId} cannot dispatch commands`);
    },
  } as Partial<WebSocket> as WebSocket;
  const capabilitySet = new Set(capabilities);
  const connectionId = crypto.randomUUID();
  const activeConnectionSeq = (activeSeqByRuntimeId.get(runtimeId) ?? 0) + 1;
  const authority = sessionAuthority(runtimeId, connectionId, activeConnectionSeq);
  socketsByRuntimeId.set(runtimeId, ws);
  runtimeIdBySocket.set(ws, runtimeId);
  connectionIdBySocket.set(ws, connectionId);
  activeSeqByRuntimeId.set(runtimeId, activeConnectionSeq);
  authorityBySocket.set(ws, {
    runtimeId,
    connectionId,
    activeConnectionSeq,
    authority,
  });
  capabilitiesByRuntimeId.set(runtimeId, capabilitySet);
  capabilitiesBySocket.set(ws, capabilitySet);
  return authority;
}

/** Test hook: clear maps (no open sockets). */
export function resetRuntimeConnectionsForTests(): void {
  for (const ws of credentialsBySocket.keys()) clearSessionCredential(ws);
  for (const ws of pendingAdmissionBySocket.keys()) clearPendingAdmission(ws);
  heldSessions.clear();
  readySessions.clear();
  socketsByRuntimeId.clear();
  runtimeIdBySocket.clear();
  connectionIdBySocket.clear();
  authorityBySocket.clear();
  activeSeqByRuntimeId.clear();
  runtimeWsState.invalidatedSockets = new WeakSet();
  runtimeWsState.drainingSockets = new WeakSet();
  runtimeWsState.cleanupStartedSockets = new WeakSet();
  capabilitiesByRuntimeId.clear();
  capabilitiesBySocket.clear();
  stateStreamBySocket.clear();
  for (const [, p] of pendingByCommandId) {
    clearTimeout(p.timer);
    p.reject(new Error("test reset"));
  }
  pendingByCommandId.clear();
  boundedRepoFetches.clear();
}
