/**
 * Role avatar identity — seed derivation, background colour, and the per-task
 * instance map.
 *
 * Deliberately free of React and of `@dicebear/*`: the DiceBear call lives in
 * `components/role-avatar.tsx`, so this module stays unit-testable under the
 * node environment and can be reused verbatim by a server-side PNG route.
 */

/**
 * Size of the variant ring. The picker wraps rather than clamps, so a variant
 * is always in `[0, ROLE_AVATAR_VARIANT_COUNT)` and the stored integer can
 * never drift out of range no matter how long the stepper is held.
 */
export const ROLE_AVATAR_VARIANT_COUNT = 1000;

/**
 * The `bottts-neutral` background palette, lifted from the style definition
 * (`@dicebear/styles/bottts-neutral.json` → `colors.background.values`).
 *
 * We pass the colour to DiceBear as an input rather than reading it back out
 * of the generated SVG, because the instance badge has to be filled with the
 * exact same hex. Scraping the emitted `<rect>` would couple us to upstream
 * markup; supplying the value makes tile and badge match by construction.
 *
 * Every entry sits in the same mid-luminance band, which is what the face's
 * 80%-opacity black parts are drawn against — do not add a pale or near-black
 * colour here without checking the face still reads.
 */
export const ROLE_AVATAR_BACKGROUNDS = [
  "#e45e4d",
  "#de6811",
  "#c67c11",
  "#b18911",
  "#9b9312",
  "#7a9f12",
  "#40a843",
  "#15a876",
  "#15a594",
  "#15a2a9",
  "#159fbf",
  "#1499da",
  "#448ef4",
  "#7681f5",
  "#9975ea",
  "#b46bd6",
  "#ca62bb",
  "#d95c9a",
  "#e25a75",
  "#978d87",
  "#8f8f8f",
  "#879198",
] as const;

/** Avatar identity for one agent row in one task. */
export interface AgentAvatarIdentity {
  roleId: string;
  avatarVariant: number;
  /** Uploaded image path replacing the generated face, or null. */
  avatarImage: string | null;
  /** 1-based instance counter within the task, from `agents.instance_index`. */
  instanceIndex: number;
  /** True only when the role has more than one agent in this task. */
  showOrdinal: boolean;
}

/** The DiceBear seed for a role. The id half is immutable, so renames are safe. */
export function roleAvatarSeed(roleId: string, avatarVariant: number): string {
  return `${roleId}:${String(avatarVariant)}`;
}

/**
 * Move the picker `delta` steps around the variant ring. Wrapping keeps the
 * stepper reversible in both directions: stepping forward then back always
 * returns the original variant, including across the 0 boundary.
 */
export function stepAvatarVariant(current: number, delta: number): number {
  const n = ROLE_AVATAR_VARIANT_COUNT;
  return (((current + delta) % n) + n) % n;
}

/**
 * FNV-1a (32-bit) plus a murmur3 `fmix32` avalanche finalizer.
 *
 * The finalizer is NOT optional here. FNV-1a's last act is
 * `(hash ^ byte) * 0x01000193`, so two seeds differing only in their final byte
 * produce hashes differing by exactly `delta * 0x01000193` — and that prime is
 * congruent to **1 mod 22**, the palette length. Since a seed is
 * `<roleId>:<variant>` the variant IS the final byte, so the palette index used
 * to advance in lockstep with the variant: stepping the picker moved the colour
 * one slot along a hue-ordered ramp, i.e. barely at all. Consecutive variants
 * landed within one slot of each other 64% of the time against a 14% baseline.
 *
 * `fmix32` decorrelates the low bits before the modulo, taking that to 13.7%
 * and the palette's chi-square from 37.3 to 23.0 (df=21).
 */
function hashSeed(seed: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  hash ^= hash >>> 16;
  hash = Math.imul(hash, 0x85ebca6b) >>> 0;
  hash ^= hash >>> 13;
  hash = Math.imul(hash, 0xc2b2ae35) >>> 0;
  hash ^= hash >>> 16;
  return hash >>> 0;
}

/** Background colour for a seed, as `#rrggbb`. Stable for a given seed. */
export function roleAvatarBackground(seed: string): string {
  const index = hashSeed(seed) % ROLE_AVATAR_BACKGROUNDS.length;
  return ROLE_AVATAR_BACKGROUNDS[index] ?? ROLE_AVATAR_BACKGROUNDS[0];
}

/**
 * Ink for a numeral sitting on `background`. Every palette entry currently
 * takes white; the luminance test exists so a future palette change cannot
 * silently produce an unreadable badge.
 */
export function roleAvatarInk(background: string): string {
  const hex = background.replace("#", "");
  const channel = (offset: number): number => {
    const value = Number.parseInt(hex.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
  return luminance > 0.55 ? "#0b0f14" : "#ffffff";
}

export interface TranscriptAgentIdentity {
  id: number;
  wireName: string;
  roleId: string;
  instanceIndex: number;
}

/**
 * Every agent a task's transcript can attribute a row to: the task's own agents
 * plus the validators of its passes. A goal-requested reviewer belongs to the
 * GOAL, yet its assignment and validation rows land on the reviewed child, so
 * the child's own agent list alone leaves those rows nameless (`#<id>`).
 * Own agents win on a shared id.
 */
export function transcriptAgentRoster(
  agentRows: readonly TranscriptAgentIdentity[],
  validationRows: readonly {
    validatorAgentId: number | null;
    validator: Omit<TranscriptAgentIdentity, "id"> | null;
  }[],
): TranscriptAgentIdentity[] {
  const roster = agentRows.map(({ id, wireName, roleId, instanceIndex }) => ({
    id,
    wireName,
    roleId,
    instanceIndex,
  }));
  const seen = new Set(roster.map((agent) => agent.id));
  for (const row of validationRows) {
    if (row.validatorAgentId == null || row.validator == null) continue;
    if (seen.has(row.validatorAgentId)) continue;
    seen.add(row.validatorAgentId);
    const { wireName, roleId, instanceIndex } = row.validator;
    roster.push({ id: row.validatorAgentId, wireName, roleId, instanceIndex });
  }
  return roster;
}

/**
 * Map every agent in a task to its avatar identity.
 *
 * Parameters are structural so this module never imports from `@/server`.
 * Instances are counted across ALL agent rows regardless of state: a stopped
 * agent still owns messages in the transcript, and filtering by state would
 * make badges appear and disappear as siblings die.
 */
export function buildAgentAvatarMap(
  agentRows: readonly { id: number; roleId: string; instanceIndex: number }[],
  roleRows: readonly { id: string; avatarVariant: number; avatarImage: string | null }[],
): Map<number, AgentAvatarIdentity> {
  const roleById = new Map(roleRows.map((role) => [role.id, role]));

  const countByRole = new Map<string, number>();
  for (const agent of agentRows) {
    countByRole.set(agent.roleId, (countByRole.get(agent.roleId) ?? 0) + 1);
  }

  const map = new Map<number, AgentAvatarIdentity>();
  for (const agent of agentRows) {
    map.set(agent.id, {
      roleId: agent.roleId,
      avatarVariant: roleById.get(agent.roleId)?.avatarVariant ?? 0,
      avatarImage: roleById.get(agent.roleId)?.avatarImage ?? null,
      instanceIndex: agent.instanceIndex,
      // The FIRST instance is always number-less, siblings or not: the badge
      // exists to tell a second `ts-dev` from the first, so "1" is the one
      // number that carries no information — it marks the agent you would
      // have called "the ts-dev" anyway. Requiring siblings is still part of
      // it, so a lone instance never gets a badge either.
      showOrdinal: (countByRole.get(agent.roleId) ?? 1) > 1 && agent.instanceIndex > 1,
    });
  }
  return map;
}

/* ------------------------------------------------------------------------- *
 * Public PNG route — URL shape.
 *
 * These live here, next to the seed they address, so the emitter
 * (`derivePersona`) and the parser (the route handler) cannot drift apart: a
 * URL this module builds is a URL this module accepts, and a round-trip test
 * pins exactly that.
 * ------------------------------------------------------------------------- */

/**
 * Edge of the server-rendered PNG, in pixels.
 *
 * Slack derives its own `icons.image_48` from whatever we serve, so this only
 * has to be comfortably above 48 and square. 128 measures ~4.7KB per response;
 * 192 costs ~45% more bytes for detail nothing displays.
 */
export const ROLE_AVATAR_PNG_SIZE = 128;

/**
 * Role ids are **UUIDs** in every production path — `role.create`, the manager
 * role minted during project bootstrap, and project transfer all call
 * `crypto.randomUUID()`. ULIDs appear only from the e2e seeder and the test
 * fixture, which are real rows serving real avatars, so both shapes are
 * accepted and nothing else is.
 *
 * Do NOT narrow this to one shape: the wave brief assumed ULID-only, and that
 * would 404 every avatar URL a real deployment emits.
 *
 * This is a *shape* check, not an existence check. The route reads no database,
 * so a well-formed id for a role that never existed renders a face exactly like
 * a real one — which is what closes the existence oracle structurally. The
 * check exists only to bound the input: fixed length, closed charset, so a
 * seed can never carry arbitrary attacker bytes or unbounded length.
 */
const ROLE_ID_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Crockford base32, upper case — `ulid()`'s output alphabet, minus I/L/O/U. */
const ROLE_ID_ULID = /^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{26}$/;

/**
 * The id in the one spelling that seeds a face, or null if it is not a role id.
 *
 * Case is normalised rather than merely accepted. The UUID pattern is `/i`, and
 * the seed is the raw id, so `AB…` and `ab…` would otherwise be two seeds —
 * two different faces and two cache entries for one role. `crypto.randomUUID()`
 * emits lower case, which is also what the transcript renders from, so lower
 * case is the canonical form.
 *
 * ULIDs are left alone: `ulid()` emits upper-case Crockford and the pattern is
 * case-SENSITIVE, so there is only ever one spelling to begin with.
 */
export function canonicalRoleAvatarId(roleId: string): string | null {
  if (ROLE_ID_UUID.test(roleId)) return roleId.toLowerCase();
  return ROLE_ID_ULID.test(roleId) ? roleId : null;
}

/**
 * How the PNG is DRAWN, as opposed to which face is drawn.
 *
 * The URL is the only cache key anything downstream has: Slack re-hosts an
 * `icon_url` once and never revalidates it, and the route answers `immutable`
 * with a one-year max-age, so a CDN pins the bytes just as hard. Changing the
 * renderer therefore reaches EXISTING roles only if the path changes with it —
 * without this segment, a role that has already posted keeps its old picture
 * forever and only never-rendered roles (or a user stepping the variant, which
 * changes the face itself) would see the new one.
 *
 * **Bump this on any change to the rasterized output for an unchanged seed** —
 * size, background, silhouette, style upgrade. Generation 2 dropped the round
 * crop that left Slack's own crop biting into an already-circular face.
 */
export const ROLE_AVATAR_RENDER_GENERATION = 2;

/** Parse a canonical PNG path segment for a supported render generation. */
export function parseRoleAvatarVariant(segment: string): number | null {
  const match = /^(0|[1-9][0-9]{0,3})-r([1-9][0-9]{0,2})\.png$/.exec(segment);
  if (!match?.[1]) return null;
  const generation = Number(match[2]);
  if (generation < 2 || generation > ROLE_AVATAR_RENDER_GENERATION) return null;
  const variant = Number(match[1]);
  return variant < ROLE_AVATAR_VARIANT_COUNT ? variant : null;
}

/**
 * Path of a role's PNG. The variant and the render generation are part of the
 * PATH, not a query string: Slack re-hosts an icon per URL and never refetches
 * it, so a changed avatar propagates only by changing the URL.
 */
export function roleAvatarPngPath(roleId: string, avatarVariant: number): string {
  return `/api/roles/${roleId}/avatar/${String(avatarVariant)}-r${String(ROLE_AVATAR_RENDER_GENERATION)}.png`;
}

/**
 * Absolute URL of a role's PNG.
 *
 * Callers pass the canonical, slashless result of
 * `resolveUsableExternalPublicOrigin`. The defensive strip also keeps direct
 * callers from producing a double slash, which Slack would cache as a distinct
 * icon URL.
 */
export function roleAvatarPngUrl(origin: string, roleId: string, avatarVariant: number): string {
  return `${origin.replace(/\/+$/, "")}${roleAvatarPngPath(roleId, avatarVariant)}`;
}

/**
 * A role's public raster icon: its uploaded image when it has one (already a
 * PNG at a per-upload path, so a new upload is a new URL Slack refetches),
 * otherwise the generated face.
 */
export function roleIconUrl(
  origin: string,
  role: { roleId: string; avatarVariant: number; avatarImage: string | null },
): string {
  return role.avatarImage
    ? `${origin.replace(/\/+$/, "")}${role.avatarImage}`
    : roleAvatarPngUrl(origin, role.roleId, role.avatarVariant);
}
