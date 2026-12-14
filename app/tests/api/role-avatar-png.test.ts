/**
 * W9b — the public role-avatar PNG route.
 *
 * What each group pins, and why it is worth a test:
 *
 *  * The response contract Slack depends on: real PNG bytes, `image/png`, and
 *    `public, max-age=31536000, immutable`. Slack refuses SVG and re-hosts a
 *    given URL exactly once, so both halves are load-bearing — the raster half
 *    for the icon to appear at all, the cache half because an unauthenticated
 *    CPU route with no cache header is a CPU faucet.
 *  * Both id shapes render. Production role ids are UUIDs (`crypto.randomUUID()`
 *    in `role.create`, project bootstrap and project transfer); ULIDs come from
 *    the e2e seeder and `scaffoldTask`. A ULID-only check would 404 every real
 *    avatar URL a deployment emits.
 *  * `(roleId, variant)` keys the bytes. Slack caches per URL and never
 *    revalidates, so a variant that did not change the image would mean an
 *    edited avatar never reaching the workspace.
 *  * Malformed input gets ONE response, byte-identical between a bad id and a
 *    bad variant. There is no existence oracle to leak here — the route reads no
 *    database at all — but a rejection that varied by reason would be the start
 *    of one.
 *  * The concurrency gate refuses instead of queueing. This is the only bound
 *    that survives a flood of DISTINCT valid-shaped URLs, which is a cache miss
 *    by construction.
 *
 * This file deliberately creates NO database. `getDb()` throwing while every
 * render still succeeds is the executable form of "the route touches no DB".
 */
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/api/roles/[roleId]/avatar/[variant]/route";
import { getDb } from "@/server/db/client";
import {
  ROLE_AVATAR_VARIANT_COUNT,
  canonicalRoleAvatarId,
  parseRoleAvatarVariant,
  ROLE_AVATAR_RENDER_GENERATION,
  roleAvatarBackground,
  roleAvatarSeed,
  roleAvatarPngPath,
  roleAvatarPngUrl,
} from "@/lib/role-avatar";
import {
  resetRoleAvatarPngCacheForTests,
  setRoleAvatarRasterizerForTests,
} from "@/server/role-avatar-png";

/** A real production-shaped role id (`crypto.randomUUID()`). */
const UUID_ID = "0b3f5c9e-2a41-4d8e-9f6b-7c1d2e3f4a5b";
/** A real e2e/fixture-shaped role id (`ulid()`). */
const ULID_ID = "01JBQ8V7XK3M9PZR5TWY2CDEFG";

const PNG_MAGIC = "89504e470d0a1a0a";

function call(roleId: string, variant: string): Promise<Response> {
  return GET(new Request(`http://localhost:3000/api/roles/${roleId}/avatar/${variant}`), {
    params: Promise.resolve({ roleId, variant }),
  });
}

async function bytes(res: Response): Promise<Buffer> {
  return Buffer.from(await res.arrayBuffer());
}

beforeEach(() => {
  setRoleAvatarRasterizerForTests(null);
  resetRoleAvatarPngCacheForTests();
});

describe("GET /api/roles/:roleId/avatar/:variant.png", () => {
  it("serves real PNG bytes with the immutable caching contract, for both real role-id shapes", async () => {
    // The environment has no database: this assertion is what makes the 200s
    // below proof that the route never reaches for one.
    expect(() => getDb()).toThrow();

    for (const roleId of [UUID_ID, ULID_ID]) {
      const res = await call(roleId, "7-r2.png");
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");

      const body = await bytes(res);
      // A real PNG, not an SVG mislabelled as one — the exact confusion that
      // made the persona icon invisible before this route existed.
      expect(body.subarray(0, 8).toString("hex")).toBe(PNG_MAGIC);
      expect(res.headers.get("content-length")).toBe(String(body.byteLength));
      expect(body.byteLength).toBeGreaterThan(1000);
    }
  });

  it("keys the image by BOTH path parameters, deterministically across a cold cache", async () => {
    const first = await bytes(await call(UUID_ID, "7-r2.png"));

    // Cold: cleared cache AND cleared warmed style, so this is a genuinely
    // independent render rather than a map lookup.
    resetRoleAvatarPngCacheForTests();
    expect(await bytes(await call(UUID_ID, "7-r2.png"))).toEqual(first);

    // Slack re-hosts per URL and never refetches. If the variant did not change
    // the bytes, editing a role's avatar could never reach the workspace.
    expect(await bytes(await call(UUID_ID, "8-r2.png"))).not.toEqual(first);
    expect(await bytes(await call(ULID_ID, "7-r2.png"))).not.toEqual(first);
  });

  it("draws a SQUARE face — Slack does the round crop, and doing it twice hollows it out", async () => {
    // The regression this guards: with a `borderRadius`, the PNG is a circle
    // inscribed in a transparent square, and Slack — which re-hosts `icon_url`
    // and crops it round itself — bites a second time, leaving a shrunken face
    // ringed by empty space. Asserted on the SVG through the rasterizer seam,
    // because the corner has to be OPAQUE BACKGROUND and that is what a
    // radius-free background rect means.
    let captured = "";
    setRoleAvatarRasterizerForTests((svg) => {
      captured = svg;
      return Promise.resolve(Buffer.from(PNG_MAGIC, "hex"));
    });
    expect((await call(UUID_ID, "4-r2.png")).status).toBe(200);
    setRoleAvatarRasterizerForTests(null);

    expect(captured).toContain("<svg");
    // DiceBear expresses the crop as the corner radius of the clip rect that
    // the whole avatar is drawn through — `rx="60"` at `borderRadius: 50` on a
    // 120-unit canvas, and this is the assertion that fails if it comes back.
    // (Bare `rx=` is no good as a probe: the eyes and mouth are rounded rects.)
    expect(captured).toMatch(
      /<clipPath[^>]*><rect width="120" height="120" rx="0" ry="0"\/><\/clipPath>/,
    );
    // …and the background is still ours, from the seed, filling the canvas.
    expect(captured).toContain(roleAvatarBackground(roleAvatarSeed(UUID_ID, 4)));
  });

  it("rejects paths for retired avatar render generations", async () => {
    expect((await call(UUID_ID, "7.png")).status).toBe(404);
    expect((await call(UUID_ID, "7-r1.png")).status).toBe(404);
  });

  it("renders the top and bottom of the variant ring and refuses just past it", async () => {
    expect((await call(UUID_ID, "0-r2.png")).status).toBe(200);
    expect((await call(UUID_ID, `${String(ROLE_AVATAR_VARIANT_COUNT - 1)}-r2.png`)).status).toBe(
      200,
    );
    expect((await call(UUID_ID, `${String(ROLE_AVATAR_VARIANT_COUNT)}-r2.png`)).status).toBe(404);
  });

  it("answers every malformed request with one identical rejection", async () => {
    const malformed: [string, string][] = [
      // Bad role id — wrong charset, wrong length, lookalike shapes, traversal.
      // The segment is well formed in every one of these, so the id is the
      // only defect under test.
      ["not-a-role-id", "3-r2.png"],
      ["0b3f5c9e2a414d8e9f6b7c1d2e3f4a5b", "3-r2.png"],
      ["0b3f5c9e-2a41-4d8e-9f6b-7c1d2e3f4a5", "3-r2.png"],
      // ULID alphabet excludes I, L, O and U.
      ["01JBQ8V7XK3M9PZR5TWY2CDEFI", "3-r2.png"],
      ["../../etc/passwd", "3-r2.png"],
      ["", "3-r2.png"],
      [`${UUID_ID}${"a".repeat(4096)}`, "3-r2.png"],
      // Bad segment — no extension, aliases of a canonical spelling, negatives,
      // out of range, and a query smuggled into the segment.
      [UUID_ID, "3"],
      [UUID_ID, "003-r2.png"],
      [UUID_ID, "+3-r2.png"],
      [UUID_ID, " 3-r2.png"],
      [UUID_ID, "3-r2.PNG"],
      [UUID_ID, "3-R2.png"],
      [UUID_ID, "-1-r2.png"],
      [UUID_ID, "3.5-r2.png"],
      [UUID_ID, "99999-r2.png"],
      [UUID_ID, "3-r2.png?x=1"],
      // Render generation: zero-padded/zero, and — the one that bounds the
      // accepted set — any generation this build does not yet emit. The bare
      [UUID_ID, "3.png"],
      [UUID_ID, "3-r1.png"],
      [UUID_ID, "3-r0.png"],
      [UUID_ID, "3-r02.png"],
      [UUID_ID, `3-r${String(ROLE_AVATAR_RENDER_GENERATION + 1)}.png`],
      [UUID_ID, ""],
    ];

    for (const [roleId, variant] of malformed) {
      const res = await call(roleId, variant);
      expect(`${roleId}|${variant} → ${String(res.status)}`).toBe(`${roleId}|${variant} → 404`);
      // Identical down to the body and the headers: a bad id and a bad variant
      // must be indistinguishable from each other.
      expect((await bytes(res)).byteLength).toBe(0);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(res.headers.get("content-type")).toBeNull();
    }
  });

  it("serves the same face for an upper-case UUID, out of one cache entry", async () => {
    // Exactly one render's worth of budget, and no refill.
    resetRoleAvatarPngCacheForTests({ tokens: 1, refillPerSec: 0 });

    const lower = await bytes(await call(UUID_ID, "5-r2.png")); // spends it
    const upper = await bytes(await call(UUID_ID.toUpperCase(), "5-r2.png"));
    expect(upper).toEqual(lower);
    // Not merely equal bytes — the SAME entry. With the budget spent, only a
    // cache hit can still be served, so this could not have re-rendered.
    expect(upper.byteLength).toBeGreaterThan(0);
    // Control: a genuinely new seed under the same spent budget is refused.
    expect((await call(UUID_ID, "6-r2.png")).status).toBe(503);
  });

  it("hands an occupied slot to a waiting request without advancing time", async () => {
    const gate = heldRenders();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    resetRoleAvatarPngCacheForTests({ clock: () => 0 });
    const requests = [call(UUID_ID, "1-r2.png"), call(UUID_ID, "2-r2.png")];
    try {
      await gate.occupied;
      let settled = false;
      const queued = call(UUID_ID, "3-r2.png").then((response) => {
        settled = true;
        return response;
      });
      requests.push(queued);
      await vi.advanceTimersByTimeAsync(0);
      expect(gate.render).toHaveBeenCalledTimes(2);
      expect(settled).toBe(false);
      gate.release();
      expect((await queued).status).toBe(200);
      expect(gate.render).toHaveBeenCalledTimes(3);
    } finally {
      gate.release();
      try {
        await vi.runAllTimersAsync();
        await Promise.all(requests);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("shares the 300ms admission deadline between token and slot waits", async () => {
    const gate = heldRenders();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 0;
    resetRoleAvatarPngCacheForTests({ tokens: 2, refillPerSec: 40, clock: () => now });
    const requests = [call(UUID_ID, "1-r2.png"), call(UUID_ID, "2-r2.png")];
    try {
      await gate.occupied;
      let settled = false;
      const queued = call(UUID_ID, "900-r2.png").then((response) => {
        settled = true;
        return response;
      });
      requests.push(queued);
      await vi.advanceTimersByTimeAsync(0);
      now = 25;
      await vi.advanceTimersByTimeAsync(25);
      expect(gate.render).toHaveBeenCalledTimes(2);
      now = 299;
      await vi.advanceTimersByTimeAsync(274);
      expect(settled).toBe(false);
      now = 300;
      await vi.advanceTimersByTimeAsync(1);
      const refused = await queued;
      expect(refused.status).toBe(503);
      expect(refused.headers.get("retry-after")).toBe("1");
      expect(refused.headers.get("cache-control")).toBe("no-store");
    } finally {
      gate.release();
      try {
        await vi.runAllTimersAsync();
        await Promise.all(requests);
      } finally {
        vi.useRealTimers();
      }
    }

    resetRoleAvatarPngCacheForTests({ tokens: 1, refillPerSec: 0 });
    setRoleAvatarRasterizerForTests(() => Promise.resolve(Buffer.from(PNG_MAGIC, "hex")));
    expect((await call(UUID_ID, "11-r2.png")).status).toBe(200);
    expect((await call(UUID_ID, "12-r2.png")).status).toBe(503);
    expect((await call(UUID_ID, "11-r2.png")).status).toBe(200);
  });

  it("admits a refilled token at 25ms and refuses zero refill at 300ms", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let now = 0;
    resetRoleAvatarPngCacheForTests({ tokens: 0, refillPerSec: 40, clock: () => now });
    const render = vi.fn(() => Promise.resolve(Buffer.from(PNG_MAGIC, "hex")));
    setRoleAvatarRasterizerForTests(render);
    const requests: Promise<Response>[] = [];
    try {
      const admitted = call(UUID_ID, "21-r2.png");
      requests.push(admitted);
      await vi.advanceTimersByTimeAsync(0);
      now = 24;
      await vi.advanceTimersByTimeAsync(24);
      expect(render).not.toHaveBeenCalled();
      now = 25;
      await vi.advanceTimersByTimeAsync(1);
      expect((await admitted).status).toBe(200);
      expect(render).toHaveBeenCalledTimes(1);

      resetRoleAvatarPngCacheForTests({ tokens: 0, refillPerSec: 0, clock: () => now });
      let settled = false;
      const refused = call(UUID_ID, "22-r2.png").then((response) => {
        settled = true;
        return response;
      });
      requests.push(refused);
      await vi.advanceTimersByTimeAsync(0);
      for (let ms = 0; ms < 299; ms++) {
        now += 1;
        await vi.advanceTimersByTimeAsync(1);
      }
      expect(settled).toBe(false);
      now += 1;
      await vi.advanceTimersByTimeAsync(1);
      expect((await refused).status).toBe(503);
      expect(render).toHaveBeenCalledTimes(1);
    } finally {
      try {
        await vi.runAllTimersAsync();
        await Promise.all(requests);
      } finally {
        vi.useRealTimers();
      }
    }
  });

  it("survives a backwards clock step instead of wedging the bucket", async () => {
    // An NTP correction stepping wall clock back makes the refill term
    // negative; unclamped it SUBTRACTS tokens with no floor and every miss
    // 503s until the clock catches up. No attacker needed.
    let clock = 1_000_000;
    resetRoleAvatarPngCacheForTests({ tokens: 5, refillPerSec: 20, clock: () => clock });

    expect((await call(UUID_ID, "31-r2.png")).status).toBe(200);
    clock -= 60_000; // one minute backwards — worth 1200 tokens at 20/s
    expect((await call(UUID_ID, "32-r2.png")).status).toBe(200);
    expect((await call(UUID_ID, "33-r2.png")).status).toBe(200);
  });

  it("neither the route nor the renderer imports the database", () => {
    // The structural half of "no DB read". The `getDb()` assertion above proves
    // it for today's code path; this fails the moment someone adds an import,
    // which is how a role-existence oracle would get built by accident.
    const sources = [
      "src/app/api/roles/[roleId]/avatar/[variant]/route.ts",
      "src/server/role-avatar-png.ts",
    ].map((file) =>
      fs
        .readFileSync(path.join(process.cwd(), file), "utf8")
        // Comments explain at length that the route reads no DB; match code only.
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, ""),
    );
    for (const source of sources) {
      expect(source).not.toMatch(/from "@\/server\/db/);
      expect(source).not.toMatch(/getDb\s*\(/);
      expect(source).not.toMatch(/db\/schema/);
    }
  });
});

describe("role-avatar URL shape", () => {
  it("round-trips: the path the persona emits is the path the route parses", () => {
    const emitted = roleAvatarPngPath(UUID_ID, 42);
    expect(emitted).toBe(
      `/api/roles/${UUID_ID}/avatar/42-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );
    const [, , , roleId, , variant] = emitted.split("/");
    expect(canonicalRoleAvatarId(roleId ?? "")).toBe(UUID_ID);
    expect(parseRoleAvatarVariant(variant ?? "")).toBe(42);
  });

  it("folds UUID case, so one role is never two faces", () => {
    // The UUID pattern is case-insensitive and the seed is the raw id, so
    // without normalisation `AB…` and `ab…` would render differently and
    // occupy two cache entries for a single role.
    expect(canonicalRoleAvatarId(UUID_ID.toUpperCase())).toBe(UUID_ID);
    // ULIDs are upper-case Crockford and matched case-sensitively — there is
    // only one spelling, and lower-casing one would change its face.
    expect(canonicalRoleAvatarId(ULID_ID)).toBe(ULID_ID);
    expect(canonicalRoleAvatarId(ULID_ID.toLowerCase())).toBeNull();
  });

  it("never doubles the slash on an origin that carries one", () => {
    // A user-configured origin can have a trailing slash. `https://x//api/...` is a DIFFERENT URL to Slack's
    // per-URL icon cache and to any CDN in front of it.
    expect(roleAvatarPngUrl("https://unc.example.com/", UUID_ID, 3)).toBe(
      `https://unc.example.com/api/roles/${UUID_ID}/avatar/3-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );
    expect(roleAvatarPngUrl("https://unc.example.com", UUID_ID, 3)).toBe(
      `https://unc.example.com/api/roles/${UUID_ID}/avatar/3-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );
    // An origin with a path prefix keeps it — why this concatenates instead of
    // using `new URL(path, origin)`, which would discard the prefix.
    expect(roleAvatarPngUrl("https://unc.example.com/unc", UUID_ID, 3)).toBe(
      `https://unc.example.com/unc/api/roles/${UUID_ID}/avatar/3-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`,
    );
  });
});

function heldRenders() {
  let release!: (png: Buffer) => void;
  const held = new Promise<Buffer>((resolve) => {
    release = resolve;
  });
  let occupied!: () => void;
  const occupation = new Promise<void>((resolve) => {
    occupied = resolve;
  });
  let count = 0;
  const render = vi.fn(() => {
    count++;
    if (count === 2) occupied();
    return held;
  });
  setRoleAvatarRasterizerForTests(render);
  return {
    render,
    occupied: occupation,
    release: () => {
      release(Buffer.from(PNG_MAGIC, "hex"));
    },
  };
}
