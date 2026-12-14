import { RuntimeWsReservation, type RuntimeWsAdmissionRefusal } from "./source-admission";
export {
  normalizeIpAddress,
  parseTrustedProxyCidrs,
  resolveRuntimeSource,
  RuntimeWsAdmission,
  RuntimeWsReservation,
} from "./source-admission";
export type { RuntimeWsAdmissionRefusal } from "./source-admission";

import type { Duplex } from "node:stream";

/**
 * Admission budgets for `/ws/runtime`. Every unauthenticated socket holds a
 * reservation from upgrade until it authenticates or until both its transport
 * has closed and its handshake handler has settled.
 */
const MiB = 1024 * 1024;

/** Upgrade to accepted Handshake. Breach terminates the socket. */
export const RUNTIME_WS_AUTH_TIMEOUT_MS = 10_000;
/**
 * Raw TCP bytes read before authentication. The counter runs first among the
 * socket's `data` listeners, so ws can still receive the one transport read
 * that crosses the limit (at most 64 KiB, the libuv read size) before the
 * socket is destroyed.
 */
export const RUNTIME_WS_PREAUTH_MAX_BYTES = 1 * MiB;
/** WebSocket frames received before authentication. */
export const RUNTIME_WS_PREAUTH_MAX_FRAMES = 32;
/** Unauthenticated reservations per process. Breach refuses the upgrade with 503. */
export const RUNTIME_WS_MAX_UNAUTHENTICATED = 512;
/** Unauthenticated reservations per source. Breach refuses the upgrade with 429. */
export const RUNTIME_WS_MAX_UNAUTHENTICATED_PER_SOURCE = 32;
/** Failure token bucket per source: burst size. */
export const RUNTIME_WS_SOURCE_FAILURE_BURST = 30;
/** Failure token bucket per source: one token refills every this many ms. */
export const RUNTIME_WS_SOURCE_FAILURE_REFILL_MS = 2_000;
/** Sources tracked at once. A new source beyond this is refused with 503. */
export const RUNTIME_WS_MAX_TRACKED_SOURCES = 100_000;
/**
 * Largest inbound frame. The largest legitimate runtime frames are durable
 * outbox entries (16 MiB, runtime `outbox.rs MAX_ENTRY_BYTES`) and
 * inline artifact signals, with room for JSON escaping.
 */
export const RUNTIME_WS_MAX_PAYLOAD_BYTES = 32 * MiB;
/**
 * Durable-lane frames queued on one socket. The runtime keeps a 64-frame
 * unacknowledged delivery window, plus the per-session Handshake and
 * ActiveAgents snapshots. Eight extra slots cover snapshots and slack.
 * Breach invalidates the socket.
 */
export const RUNTIME_WS_MAX_PENDING_DURABLE_FRAMES = 72;
/** Durable-lane bytes queued on one socket. Breach invalidates the socket. */
export const RUNTIME_WS_MAX_PENDING_DURABLE_BYTES = RUNTIME_WS_MAX_PAYLOAD_BYTES + 16 * MiB;
/** Best-effort telemetry queued on one socket. Overflow drops the new frame. */
export const RUNTIME_WS_MAX_PENDING_TELEMETRY_FRAMES = 512;
export const RUNTIME_WS_MAX_PENDING_TELEMETRY_BYTES = 8 * MiB;
/** PTY lane: pause reading at this many queued frames or bytes. */
export const RUNTIME_WS_PTY_PAUSE_FRAMES = 1024;
export const RUNTIME_WS_PTY_PAUSE_BYTES = 16 * MiB;
/** PTY lane: resume reading once both counts drop below these. */
export const RUNTIME_WS_PTY_RESUME_FRAMES = 256;
export const RUNTIME_WS_PTY_RESUME_BYTES = 4 * MiB;

export interface RuntimeWsAdmissionLimits {
  authTimeoutMs: number;
  preAuthMaxBytes: number;
  preAuthMaxFrames: number;
  maxUnauthenticated: number;
  maxUnauthenticatedPerSource: number;
  sourceFailureBurst: number;
  sourceFailureRefillMs: number;
  maxTrackedSources: number;
  maxPendingDurableFrames: number;
  maxPendingDurableBytes: number;
  maxPendingTelemetryFrames: number;
  maxPendingTelemetryBytes: number;
  ptyPauseFrames: number;
  ptyPauseBytes: number;
  ptyResumeFrames: number;
  ptyResumeBytes: number;
}

export const DEFAULT_RUNTIME_WS_ADMISSION_LIMITS: Readonly<RuntimeWsAdmissionLimits> =
  Object.freeze({
    authTimeoutMs: RUNTIME_WS_AUTH_TIMEOUT_MS,
    preAuthMaxBytes: RUNTIME_WS_PREAUTH_MAX_BYTES,
    preAuthMaxFrames: RUNTIME_WS_PREAUTH_MAX_FRAMES,
    maxUnauthenticated: RUNTIME_WS_MAX_UNAUTHENTICATED,
    maxUnauthenticatedPerSource: RUNTIME_WS_MAX_UNAUTHENTICATED_PER_SOURCE,
    sourceFailureBurst: RUNTIME_WS_SOURCE_FAILURE_BURST,
    sourceFailureRefillMs: RUNTIME_WS_SOURCE_FAILURE_REFILL_MS,
    maxTrackedSources: RUNTIME_WS_MAX_TRACKED_SOURCES,
    maxPendingDurableFrames: RUNTIME_WS_MAX_PENDING_DURABLE_FRAMES,
    maxPendingDurableBytes: RUNTIME_WS_MAX_PENDING_DURABLE_BYTES,
    maxPendingTelemetryFrames: RUNTIME_WS_MAX_PENDING_TELEMETRY_FRAMES,
    maxPendingTelemetryBytes: RUNTIME_WS_MAX_PENDING_TELEMETRY_BYTES,
    ptyPauseFrames: RUNTIME_WS_PTY_PAUSE_FRAMES,
    ptyPauseBytes: RUNTIME_WS_PTY_PAUSE_BYTES,
    ptyResumeFrames: RUNTIME_WS_PTY_RESUME_FRAMES,
    ptyResumeBytes: RUNTIME_WS_PTY_RESUME_BYTES,
  });

/**
 * ACKed receipts retain their task lane until postcommit effects finish.
 * Reserve only ingress headroom beyond the runtime delivery window and the
 * two session snapshots, so peer refills cannot overflow the durable budget.
 */
export class RuntimeEarlyAckBudget {
  private frames = 0;
  private bytes = 0;
  private readonly maxFrames: number;
  private readonly maxBytes: number;

  constructor(
    limits: Pick<RuntimeWsAdmissionLimits, "maxPendingDurableFrames" | "maxPendingDurableBytes">,
  ) {
    // Mirrors runtime/src/ws_client/delivery.rs DELIVERY_WINDOW{,_BYTES}.
    this.maxFrames = Math.max(0, limits.maxPendingDurableFrames - 64 - 2);
    this.maxBytes = Math.max(0, limits.maxPendingDurableBytes - 32 * MiB);
  }

  reserve(bytes: number): (() => void) | undefined {
    if (this.frames + 1 > this.maxFrames || this.bytes + bytes > this.maxBytes) return;
    this.frames += 1;
    this.bytes += bytes;
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      this.frames -= 1;
      this.bytes -= bytes;
    };
  }
}

// ---------------------------------------------------------------------------
// Per-socket pre-auth gate and read flow
// ---------------------------------------------------------------------------

/** Pause reasons; reading resumes only when none is active. */
export type RuntimeSocketPauseReason = "authenticating" | "pty-backlog";

/** Pause/resume of a socket's read side, keyed by reason. */
export class RuntimeSocketFlow {
  private readonly reasons = new Set<RuntimeSocketPauseReason>();

  constructor(private readonly target: { pause(): void; resume(): void }) {}

  get isPaused(): boolean {
    return this.reasons.size > 0;
  }

  pause(reason: RuntimeSocketPauseReason): void {
    if (this.reasons.has(reason)) return;
    const wasPaused = this.isPaused;
    this.reasons.add(reason);
    if (!wasPaused) this.target.pause();
  }

  resume(reason: RuntimeSocketPauseReason): void {
    if (!this.reasons.delete(reason)) return;
    if (!this.isPaused) this.target.resume();
  }
}

export type PreAuthFrameKind = "handshake" | "proof" | "pty" | "other" | "invalid";
export type PreAuthFrameDecision = "process" | "drop" | "terminate";

type GatePhase =
  | "awaiting_handshake"
  | "authenticating"
  | "awaiting_proof"
  | "verifying_proof"
  | "rejected"
  | "admitted"
  | "closed";

/**
 * Pre-authentication rules for one socket: deadline, raw byte budget, frame
 * budget, Handshake-first and single-Handshake.
 */
export class RuntimePreAuthGate {
  private phase: GatePhase = "awaiting_handshake";
  private frames = 0;
  private bytes = 0;
  private readonly timer: NodeJS.Timeout;
  readonly admissionDeadline: number;

  constructor(
    private readonly reservation: RuntimeWsReservation,
    private readonly limits: Readonly<RuntimeWsAdmissionLimits>,
    private readonly hooks: {
      terminate: (reason: string) => void;
      pause: () => void;
      resume: () => void;
    },
  ) {
    this.admissionDeadline = performance.now() + limits.authTimeoutMs;
    this.timer = setTimeout(() => {
      this.violate("authentication deadline", this.phase === "awaiting_handshake");
    }, limits.authTimeoutMs);
    this.timer.unref();
  }

  get isAdmitted(): boolean {
    return this.phase === "admitted";
  }

  /** Count raw transport bytes. Runs before ws sees the chunk. */
  onTransportBytes(count: number): void {
    if (this.phase === "admitted" || this.phase === "closed") return;
    this.bytes += count;
    const byteLimit =
      this.phase === "verifying_proof"
        ? Math.max(this.limits.preAuthMaxBytes, this.limits.maxPendingDurableBytes)
        : this.limits.preAuthMaxBytes;
    if (this.bytes > byteLimit) {
      this.violate(
        this.phase === "verifying_proof" ? "proof byte budget" : "pre-auth byte budget",
        true,
      );
    }
  }

  onFrame(kind: PreAuthFrameKind): PreAuthFrameDecision {
    switch (this.phase) {
      case "admitted":
        return "process";
      case "closed":
      case "rejected":
        return "drop";
      case "awaiting_handshake":
        this.frames += 1;
        if (kind !== "handshake") {
          this.violate(
            kind === "invalid" ? "invalid pre-auth frame" : "first frame is not a Handshake",
            true,
          );
          return "terminate";
        }
        this.phase = "authenticating";
        this.reservation.beginAuth();
        this.hooks.pause();
        return "process";
      case "authenticating":
        this.violate("frame before HandshakeAck", true);
        return "terminate";
      case "awaiting_proof":
        this.frames += 1;
        if (kind !== "proof" || this.frames > this.limits.preAuthMaxFrames) {
          this.violate("expected AdmissionProof", true);
          return "terminate";
        }
        this.phase = "verifying_proof";
        this.reservation.beginAuth();
        this.hooks.pause();
        return "process";
      case "verifying_proof":
        this.frames += 1;
        if (kind === "invalid" || kind === "handshake" || kind === "proof") {
          this.violate("invalid frame during admission", true);
          return "terminate";
        }
        if (
          this.frames >
          Math.max(this.limits.preAuthMaxFrames, this.limits.maxPendingDurableFrames + 2)
        ) {
          this.violate("proof frame budget", true);
          return "terminate";
        }
        // ActiveAgents and the 64-entry outbox window can share a read with
        // the proof. Their queue stays bounded by the durable-lane budget,
        // with two extra frames for Handshake and AdmissionProof. The message
        // chain keeps every buffered signal behind proof verification.
        return "process";
    }
  }

  /** The ack is staged. Keep the deadline and reservation while reading the proof. */
  onAwaitingProof(): boolean {
    if (this.phase !== "authenticating") return false;
    this.phase = "awaiting_proof";
    this.hooks.resume();
    return true;
  }

  onProofSettled(): void {
    this.reservation.endAuth();
    if (this.phase !== "verifying_proof") return;
    this.phase = "rejected";
    this.hooks.resume();
  }

  /** The Handshake proved an unknown runtime id or a wrong key. */
  onCredentialsRejected(): void {
    this.reservation.chargeFailure();
  }

  onAdmitted(): void {
    if (this.phase === "closed") return;
    this.phase = "admitted";
    clearTimeout(this.timer);
    this.reservation.admit();
    this.hooks.resume();
  }

  /** The Handshake handler finished, successfully or not. */
  onHandshakeSettled(): void {
    if (this.phase === "awaiting_proof" || this.phase === "verifying_proof") return;
    this.reservation.endAuth();
    if (this.phase !== "authenticating") return;
    // Let ws read the peer's Close reply. The deadline still bounds the socket.
    this.phase = "rejected";
    this.hooks.resume();
  }

  /** The raw transport closed. */
  dispose(): void {
    clearTimeout(this.timer);
    if (this.phase === "awaiting_proof") this.reservation.endAuth();
    if (this.phase !== "admitted") this.phase = "closed";
  }

  private violate(reason: string, chargeable: boolean): void {
    if (this.phase === "admitted" || this.phase === "closed") return;
    if (chargeable) this.reservation.chargeFailure();
    if (this.phase === "awaiting_proof") this.reservation.endAuth();
    this.phase = "closed";
    clearTimeout(this.timer);
    this.hooks.terminate(reason);
  }
}

const destroyOnError = function (this: Duplex): void {
  this.destroy();
};

/**
 * Node's HTTP server drops its own socket `error` listener before emitting
 * `upgrade`, and ws installs one only inside `handleUpgrade`. Any other write
 * to an upgrade socket needs this guard: a peer reset during that write emits
 * ECONNRESET, which is otherwise an uncaught exception.
 */
export function guardUpgradeSocket(socket: Duplex): void {
  if (!socket.listeners("error").includes(destroyOnError)) socket.on("error", destroyOnError);
}

/** Reject an upgrade with a bare HTTP response, without allocating a WebSocket. */
export function refuseRuntimeUpgrade(socket: Duplex, refusal: RuntimeWsAdmissionRefusal): void {
  guardUpgradeSocket(socket);
  const text = refusal.status === 429 ? "Too Many Requests" : "Service Unavailable";
  if (socket.writable) {
    socket.once("finish", () => socket.destroy());
    socket.end(
      `HTTP/1.1 ${String(refusal.status)} ${text}\r\n` +
        `Retry-After: ${String(refusal.retryAfterSeconds)}\r\n` +
        "Connection: close\r\n" +
        "Content-Length: 0\r\n\r\n",
    );
  } else {
    socket.destroy();
  }
}
