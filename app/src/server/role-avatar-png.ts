import { Avatar, Style } from "@dicebear/core";
import { renderAsync } from "@resvg/resvg-js";
import botttsNeutralDefinition from "@dicebear/styles/bottts-neutral.json" with { type: "json" };
/**
 * Server-side rasterizer for role avatars — the only module in the codebase
 * that imports DiceBear or resvg on the server.
 *
 * Why it exists: Slack fetches an outbound message's `icon_url` and re-hosts it
 * as `icons.image_48`, but **only when the response is raster**. An SVG served
 * as genuine `image/svg+xml` is silently refused — probed live with a PNG
 * positive control through the identical code path. Role faces are DiceBear
 * `bottts-neutral` SVG, so a persona icon needs a PNG on the wire.
 *
 * Style validation runs once per process; rasterization uses the shared render slot budget.
 *
 * Steady state after that warm-up, measured on this machine: 9.1ms of CPU per
 * face, 2.8ms wall through `renderAsync`, ~4.7KB per PNG at 128px.
 */
import type { Style as DicebearStyle } from "@dicebear/core";
import { ROLE_AVATAR_PNG_SIZE, roleAvatarBackground, roleAvatarSeed } from "@/lib/role-avatar";

/**
 * SVG → PNG bytes. Indirected through a variable so a test can occupy the
 * concurrency gate deterministically (see `setRoleAvatarRasterizerForTests`)
 * rather than racing real renders that finish in single-digit ms.
 */
type Rasterizer = (svg: string) => Promise<Buffer>;

/**
 * Rendered PNGs, keyed by canonical seed.
 *
 * Entries are ~4.7KB, so 512 of them is ~2.4MB — cleared wholesale on overflow
 * rather than evicted one-by-one, the same trade the client-side cache in
 * `components/role-avatar.tsx` makes: a real deployment has tens of roles, and
 * the cap only ever guards against someone walking the variant ring.
 *
 * A cache HIT bypasses every bound below. It costs a map lookup, spends no
 * thread and no token, so ordinary traffic is unaffected by any of this.
 */
const CACHE_LIMIT = 512;
const cache = new Map<string, Buffer>();

/**
 * Concurrent renders. **Deliberately well below libuv's default pool of 4.**
 *
 * `renderAsync` is napi async work, which runs on the shared libuv thread pool
 * — the same pool `dns.lookup` uses for every pg connect and every undici call
 * to Slack, and that `fs` uses to serve static assets. Saturating it does not
 * merely slow avatars down; it adds latency to the whole control plane,
 * including Slack's three-second ack budget, from any unauthenticated IP.
 *
 * Measured `dns.lookup` latency against renders in flight: 2 → 0.5ms, 4 →
 * 17.9ms, 8 → 31.0ms. Two is the largest value with no measurable effect on
 * other pool users, which is the property worth having — raising
 * `UV_THREADPOOL_SIZE` would also help but must not be the thing relied on,
 * since this endpoint should not be able to starve the process at ANY pool
 * size. An earlier revision set this to 8 on the reasoning that being above
 * the pool size made the pool "the limiter"; that is exactly backwards.
 */
const MAX_CONCURRENT_RENDERS = 2;
let inFlight = 0;

/**
 * A render that cannot proceed waits briefly instead of failing at once —
 * `ADMIT_TIMEOUT_MS` is the budget for BOTH admission waits together, the token
 * and then the slot, so a request can never spend two of them back to back.
 *
 * Refusing outright is the safe default, but a refusal here is unusually
 * durable: Slack fetches an `icon_url` exactly once per URL and never
 * revalidates, so a 503 that lands on that one fetch leaves the role icon-less
 * until its variant changes. A few hundred milliseconds of patience makes that
 * collision rare while keeping the bound — both waiting sets are capped, so
 * neither can grow without limit.
 *
 * The wait is also generous relative to the work: at ~3ms a render through a
 * gate of 2, 300ms clears ~200 renders, so a legitimate burst of a few personas
 * never sees a refusal at all.
 */
const QUEUE_LIMIT = 64;
const ADMIT_TIMEOUT_MS = 300;
let waiters: (() => void)[] = [];

/**
 * Elapsed-time source for the refill, **monotonic on purpose**.
 *
 * `Date.now()` is wall clock: an NTP correction stepping it backwards makes the
 * refill term negative and drains the bucket, so every miss 503s until wall
 * clock catches up. That needs no attacker — it is an ordinary Tuesday on a real
 * server. `performance.now()` counts from process start and never steps back.
 * The clamp in `takeToken` is kept as well, so the arithmetic stays safe if this
 * ever goes back to a wall-clock source.
 */
let monotonicMs: () => number = () => performance.now();

/**
 * Sustained cache-MISS budget, as a token bucket.
 *
 * The concurrency gate bounds how much runs at once; it does not bound how much
 * runs per second, and no cache can bound a walk through an unbounded id space
 * because every request in it is a miss by construction. This is the only bound
 * that survives that attack.
 *
 * 20/s sustained (~180ms of pooled CPU per second) with a burst of 60. Real
 * traffic is nothing like this: the browser renders faces client-side from the
 * same seed, so the only legitimate consumer is Slack fetching each icon once
 * per URL, ever.
 */
const RATE_BURST = 60;
const RATE_PER_SEC = 20;
const TOKEN_POLL_MS = 25;
let tokens = RATE_BURST;
let refillPerSec = RATE_PER_SEC;
let lastRefill = monotonicMs();
let tokenWaiters = 0;

function takeToken(): boolean {
  const now = monotonicMs();
  // `Math.max(0, …)`: a negative elapsed term would SUBTRACT tokens with no
  // floor, wedging the bucket until the clock caught up.
  tokens = Math.min(RATE_BURST, tokens + (Math.max(0, now - lastRefill) / 1000) * refillPerSec);
  lastRefill = now;
  if (tokens < 1) return false;
  tokens -= 1;
  return true;
}

/**
 * Wait for a token until `deadline`.
 *
 * Refusing the instant the budget is spent would put the durable failure the
 * slot queue exists to prevent back on the other branch: Slack fetches an
 * `icon_url` once per URL and never revalidates, so the one fetch that matters
 * would have to arrive at a lucky instant or the role stays icon-less until its
 * variant changes. Waiting widens that instant into a window.
 *
 * Polled rather than woken by the bucket, because a token appears from the
 * passage of time and not from an event anything here can subscribe to. At the
 * default 20/s a token lands every 50ms, so a 25ms poll never idles through
 * one, and the waiting set is capped like the slot queue.
 *
 * A **reserved allowance** for "legitimate" callers was the alternative and was
 * rejected: nothing at this layer can tell Slack's one-shot fetch from an
 * attacker's — both are cache-missing GETs on distinct URLs — so a reserve
 * would just be a second bucket drained by the same flood. Waiting at least
 * converts "must arrive when a token exists" into "must arrive within 300ms of
 * one", which is a real improvement for the one-shot caller and no help at all
 * to a saturating one, whose requests are already queued ahead of themselves.
 */
async function awaitToken(deadline: number): Promise<boolean> {
  if (takeToken()) return true;
  if (tokenWaiters >= QUEUE_LIMIT) return false;
  tokenWaiters++;
  try {
    // Iteration-bounded as well as deadline-bounded: the deadline alone is a
    // liveness bet on the clock source advancing, and a request must not be
    // able to hang on a stalled one.
    const maxPolls = Math.ceil(ADMIT_TIMEOUT_MS / TOKEN_POLL_MS) + 2;
    for (let poll = 0; poll < maxPolls && monotonicMs() < deadline; poll++) {
      const remaining = Math.max(0, deadline - monotonicMs());
      await new Promise((resolve) => setTimeout(resolve, Math.min(TOKEN_POLL_MS, remaining)));
      if (takeToken()) return true;
    }
    return false;
  } finally {
    tokenWaiters--;
  }
}

/** True once a slot is held; false when the queue is full or the wait expired. */
async function acquireSlot(deadline: number): Promise<boolean> {
  if (inFlight < MAX_CONCURRENT_RENDERS) {
    inFlight++;
    return true;
  }
  if (waiters.length >= QUEUE_LIMIT) return false;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const wake = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // The slot is HANDED OVER by `releaseSlot`, so `inFlight` already counts
      // it — incrementing here would double-count and shrink the gate forever.
      resolve(true);
    };
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        waiters = waiters.filter((w) => w !== wake);
        resolve(false);
      },
      Math.max(0, deadline - monotonicMs()),
    );
    waiters.push(wake);
  });
}

function releaseSlot(): void {
  const next = waiters.shift();
  // Hand the slot straight to the next waiter rather than decrementing and
  // letting it re-race: otherwise a steady arrival stream can starve the queue.
  if (next) next();
  else inFlight--;
}

let style: DicebearStyle | undefined;
let rasterizer: Rasterizer | null = null;

function buildSvg(seed: string): string {
  let warmed = style;
  if (!warmed) {
    const definition = botttsNeutralDefinition;
    warmed = new Style(definition);
    style = warmed;
  }
  // Same seed and background as `components/role-avatar.tsx`, so the PNG and the
  // face in the transcript are the same face. `backgroundColor` is passed in
  // rather than left to DiceBear's own palette pick because the UI derives it
  // from the seed itself — see `roleAvatarBackground`.
  //
  // `borderRadius` is DELIBERATELY not passed, which is the one place this
  // diverges from the client component. It would round the background into a
  // circle inscribed in a transparent square — and Slack re-hosts `icon_url` and
  // crops it round ITSELF, so the visible result is a shrunken face floating in
  // a ring of empty space. Emitting the full square lets Slack's own crop be the
  // only one. The client component keeps its `borderRadius` because nothing
  // crops the face there — it is drawn straight into the page.
  return new Avatar(warmed, {
    seed,
    backgroundColor: [roleAvatarBackground(seed)],
  }).toString();
}

async function rasterize(svg: string): Promise<Buffer> {
  if (rasterizer) return rasterizer(svg);

  const rendered = await renderAsync(svg, {
    fitTo: { mode: "width", value: ROLE_AVATAR_PNG_SIZE },
  });
  return rendered.asPng();
}

/**
 * A role's face as PNG bytes, or `null` when the request must be refused.
 *
 * Takes no database and no session: the seed is the two path parameters and
 * nothing else, which is what makes the route safe to expose unauthenticated —
 * there is no row to read, so there is nothing to authorize and no way to learn
 * whether a role exists.
 *
 * `roleId` must already be canonical (`canonicalRoleAvatarId`), or one role
 * spelled two ways becomes two cache entries and two faces.
 */
export async function renderRoleAvatarPng(
  roleId: string,
  avatarVariant: number,
): Promise<Buffer | null> {
  const seed = roleAvatarSeed(roleId, avatarVariant);

  const hit = cache.get(seed);
  if (hit) return hit;

  // Rate first, then a slot: the sustained bound is the outer one, and it is
  // cheap enough that a flood is shed before it can occupy the slot queue.
  // Both waits share one deadline — see `ADMIT_TIMEOUT_MS`.
  const deadline = monotonicMs() + ADMIT_TIMEOUT_MS;
  if (!(await awaitToken(deadline))) return null;
  if (!(await acquireSlot(deadline))) return null;
  try {
    const png = await rasterize(buildSvg(seed));
    if (cache.size >= CACHE_LIMIT) cache.clear();
    cache.set(seed, png);
    return png;
  } finally {
    releaseSlot();
  }
}

/**
 * Drop cached faces, the warmed style, and every rate/concurrency bound.
 * Tests only.
 *
 * `tokens` / `refillPerSec` are overridable so the sustained-rate refusal can be
 * exercised without either burning 60 real renders or depending on wall-clock
 * refill mid-assertion.
 */
export function resetRoleAvatarPngCacheForTests(opts?: {
  tokens?: number;
  refillPerSec?: number;
  clock?: (() => number) | null;
}): void {
  cache.clear();
  style = undefined;
  inFlight = 0;
  // Dropped rather than woken: waking resolves `true`, which would hand out a
  // slot that `releaseSlot` then decrements below zero. They expire on their
  // own timer and resolve false.
  waiters = [];
  tokenWaiters = 0;
  monotonicMs = opts?.clock ?? (() => performance.now());
  tokens = opts?.tokens ?? RATE_BURST;
  refillPerSec = opts?.refillPerSec ?? RATE_PER_SEC;
  lastRefill = monotonicMs();
}

/**
 * Replace the SVG→PNG step. Tests only — pass `null` to restore resvg.
 *
 * The gate's refusal branch is otherwise untestable in practice: eight real
 * renders complete in a few milliseconds each, so whether a ninth ever observes
 * a full gate is a race. With a rasterizer that never settles, the test holds
 * exactly eight slots and the ninth refusal is deterministic.
 */
export function setRoleAvatarRasterizerForTests(fn: Rasterizer | null): void {
  rasterizer = fn;
}
