import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

export interface SourceAdmissionLimits {
  maxUnauthenticated: number;
  maxUnauthenticatedPerSource: number;
  sourceFailureBurst: number;
  sourceFailureRefillMs: number;
  maxTrackedSources: number;
}

// ---------------------------------------------------------------------------
// Source identity
// ---------------------------------------------------------------------------

/**
 * Normalize one address: strips `[...]` and an IPv4 `:port`, and maps
 * `::ffff:a.b.c.d` to IPv4. Returns null for anything that is not an IP.
 */
export function normalizeIpAddress(raw: string | undefined): string | null {
  if (raw === undefined) return null;
  let value = raw.trim();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    if (end === -1) return null;
    value = value.slice(1, end);
  } else if (value.includes(".") && value.indexOf(":") === value.lastIndexOf(":")) {
    const colon = value.indexOf(":");
    if (colon !== -1) value = value.slice(0, colon);
  }
  const zone = value.indexOf("%");
  if (zone !== -1) value = value.slice(0, zone);
  const lower = value.toLowerCase();
  if (lower.startsWith("::ffff:") && isIP(lower.slice(7)) === 4) return lower.slice(7);
  const family = isIP(lower);
  if (family === 0) return null;
  return lower;
}

/**
 * Parse `UNC_TRUSTED_PROXY_CIDRS`: comma-separated IPv4/IPv6 CIDRs or bare
 * addresses. Returns null when the value lists nothing. Throws on any malformed
 * entry so a typo fails startup.
 */
export function parseTrustedProxyCidrs(value: string | undefined): BlockList | null {
  if (value === undefined) return null;
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  if (entries.length === 0) return null;
  const list = new BlockList();
  for (const entry of entries) {
    const slash = entry.indexOf("/");
    const address = normalizeIpAddress(slash === -1 ? entry : entry.slice(0, slash));
    if (address === null) {
      throw new Error(`UNC_TRUSTED_PROXY_CIDRS: "${entry}" is not an IP address or CIDR`);
    }
    const family = isIP(address) === 4 ? "ipv4" : "ipv6";
    if (slash === -1) {
      list.addAddress(address, family);
      continue;
    }
    const prefixText = entry.slice(slash + 1);
    const prefix = Number(prefixText);
    const maxPrefix = family === "ipv4" ? 32 : 128;
    if (!/^\d+$/.test(prefixText) || prefix > maxPrefix) {
      throw new Error(`UNC_TRUSTED_PROXY_CIDRS: "${entry}" has an invalid prefix length`);
    }
    list.addSubnet(address, prefix, family);
  }
  return list;
}

function isTrustedAddress(list: BlockList, address: string): boolean {
  return list.check(address, isIP(address) === 4 ? "ipv4" : "ipv6");
}

/**
 * The admission key for an upgrade. The TCP peer, unless it is a trusted
 * proxy: then the rightmost `X-Forwarded-For` address outside the trusted list,
 * or the leftmost when every listed address is trusted. A missing or malformed
 * header falls back to the TCP peer.
 */
export function resolveRuntimeSource(req: IncomingMessage, trusted: BlockList | null): string {
  const peer = normalizeIpAddress(req.socket.remoteAddress) ?? "unknown";
  if (trusted === null || peer === "unknown" || !isTrustedAddress(trusted, peer)) return peer;

  const header = req.headers["x-forwarded-for"];
  const joined = Array.isArray(header) ? header.join(",") : header;
  if (joined === undefined || joined.trim() === "") return peer;
  const forwarded: string[] = [];
  for (const part of joined.split(",")) {
    const address = normalizeIpAddress(part);
    if (address === null) return peer;
    forwarded.push(address);
  }
  for (let i = forwarded.length - 1; i >= 0; i--) {
    const address = forwarded[i];
    if (address !== undefined && !isTrustedAddress(trusted, address)) return address;
  }
  return forwarded[0] ?? peer;
}

// ---------------------------------------------------------------------------
// Reservations and per-source failure budget
// ---------------------------------------------------------------------------

export interface RuntimeWsAdmissionRefusal {
  status: 429 | 503;
  retryAfterSeconds: number;
  reason: string;
}

interface SourceState {
  reserved: number;
  tokens: number;
  refilledAt: number;
}

/** Unauthenticated-socket admission for one `/ws/runtime` endpoint. */
export class RuntimeWsAdmission {
  private readonly sources = new Map<string, SourceState>();
  private reservedTotal = 0;
  private lastSweepAt = Number.NEGATIVE_INFINITY;

  constructor(
    readonly limits: Readonly<SourceAdmissionLimits>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Reserve an unauthenticated slot for `source`, or explain the refusal. */
  tryReserve(source: string): RuntimeWsReservation | RuntimeWsAdmissionRefusal {
    if (this.reservedTotal >= this.limits.maxUnauthenticated) {
      return { status: 503, retryAfterSeconds: 1, reason: "unauthenticated capacity" };
    }
    let state = this.sources.get(source);
    if (state) {
      this.refill(state);
    } else {
      if (this.sources.size >= this.limits.maxTrackedSources) this.sweep();
      if (this.sources.size >= this.limits.maxTrackedSources) {
        return { status: 503, retryAfterSeconds: 1, reason: "tracked source capacity" };
      }
      state = { reserved: 0, tokens: this.limits.sourceFailureBurst, refilledAt: this.now() };
      this.sources.set(source, state);
    }
    if (state.tokens < 1) {
      const waitMs = (1 - state.tokens) * this.limits.sourceFailureRefillMs;
      return {
        status: 429,
        retryAfterSeconds: Math.max(1, Math.ceil(waitMs / 1000)),
        reason: "source failure budget",
      };
    }
    if (state.reserved >= this.limits.maxUnauthenticatedPerSource) {
      return { status: 429, retryAfterSeconds: 1, reason: "source unauthenticated capacity" };
    }
    state.reserved += 1;
    this.reservedTotal += 1;
    return new RuntimeWsReservation(this, source);
  }

  /** Current counters, for tests and diagnostics. */
  snapshot(): { reserved: number; sources: number } {
    return { reserved: this.reservedTotal, sources: this.sources.size };
  }

  /** @internal Called once per reservation. */
  release(source: string): void {
    this.reservedTotal -= 1;
    const state = this.sources.get(source);
    if (!state) return;
    state.reserved -= 1;
    this.evictIfIdle(source, state);
  }

  /** @internal Consume one failure token from `source`. */
  chargeFailure(source: string): void {
    let state = this.sources.get(source);
    if (state) {
      this.refill(state);
    } else {
      if (this.sources.size >= this.limits.maxTrackedSources) return;
      state = { reserved: 0, tokens: this.limits.sourceFailureBurst, refilledAt: this.now() };
      this.sources.set(source, state);
    }
    state.tokens = Math.max(0, state.tokens - 1);
  }

  private refill(state: SourceState): void {
    const now = this.now();
    const elapsed = Math.max(0, now - state.refilledAt);
    state.tokens = Math.min(
      this.limits.sourceFailureBurst,
      state.tokens + elapsed / this.limits.sourceFailureRefillMs,
    );
    state.refilledAt = now;
  }

  private evictIfIdle(source: string, state: SourceState): void {
    if (state.reserved > 0) return;
    this.refill(state);
    if (state.tokens >= this.limits.sourceFailureBurst) this.sources.delete(source);
  }

  private sweep(): void {
    const now = this.now();
    if (now - this.lastSweepAt < 1_000) return;
    this.lastSweepAt = now;
    for (const [source, state] of this.sources) this.evictIfIdle(source, state);
  }
}

/**
 * One unauthenticated slot. It holds `transport` from upgrade until the raw
 * socket closes, and `auth` while a Handshake handler runs. The slot returns to
 * the pool once, when the socket authenticates or both holds are gone. At most
 * one failure token is charged per reservation.
 */
export class RuntimeWsReservation {
  private transportHeld = true;
  private authHeld = false;
  private released = false;
  private charged = false;
  private handshakeSeen = false;
  private admitted = false;

  constructor(
    private readonly admission: RuntimeWsAdmission,
    readonly source: string,
  ) {}

  get isReleased(): boolean {
    return this.released;
  }

  beginAuth(): void {
    this.handshakeSeen = true;
    if (!this.released) this.authHeld = true;
  }

  endAuth(): void {
    this.authHeld = false;
    this.releaseIfFree();
  }

  /** The socket authenticated: it stops counting against unauthenticated caps. */
  admit(): void {
    this.admitted = true;
    this.authHeld = false;
    this.transportHeld = false;
    this.releaseIfFree();
  }

  /** The raw transport closed. A socket that never sent a Handshake is a failure. */
  endTransport(): void {
    if (!this.handshakeSeen && !this.admitted) this.chargeFailure();
    this.transportHeld = false;
    this.releaseIfFree();
  }

  chargeFailure(): void {
    if (this.charged || this.admitted) return;
    this.charged = true;
    this.admission.chargeFailure(this.source);
  }

  private releaseIfFree(): void {
    if (this.released || this.transportHeld || this.authHeld) return;
    this.released = true;
    this.admission.release(this.source);
  }
}

// Next route bundles and the custom server share the same process budget.
const sourceGlobal = globalThis as typeof globalThis & { uncSourceAdmission?: RuntimeWsAdmission };
export function sharedSourceAdmission(): RuntimeWsAdmission {
  return (sourceGlobal.uncSourceAdmission ??= new RuntimeWsAdmission({
    maxUnauthenticated: 512,
    maxUnauthenticatedPerSource: 32,
    sourceFailureBurst: 30,
    sourceFailureRefillMs: 2000,
    maxTrackedSources: 100000,
  }));
}

/** Overwrite the internal identity header before passing a request to Next. */
export function stampPeerSource(req: IncomingMessage, trusted: BlockList | null): void {
  delete req.headers["x-unc-peer-source"];
  req.headers["x-unc-peer-source"] = resolveRuntimeSource(req, trusted);
}

/** Tests reset the process budget only after all request reservations settle. */
export function resetSharedSourceAdmissionForTests(): void {
  delete sourceGlobal.uncSourceAdmission;
}
