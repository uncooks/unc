import { slugFieldSchema } from "@/lib/slug-regex";

/**
 * Wire names — how a project, agent or person is addressed by
 * an agent, in the text an agent reads and writes.
 *
 * Pure string work, deliberately kept out of `@/server/ids/wire` (which
 * re-exports all of it) so the browser can reach it: the transcript has to tell
 * a person's `user_<handle>` apart from an agent's bare wire name to know
 * whether a message came from a human, and `@/server/ids/wire` pulls in the
 * Drizzle schema for its one db-bound helper. Server code should keep importing
 * from there; nothing needs to know this file exists.
 *
 * These names are for machines to address each other with. Rendering one to a
 * person is a bug — `user_joe` is not anybody's name.
 */

const PROJECT_P = "project_";
const USER_P = "user_";

const wireSlugPartSchema = slugFieldSchema(128);

export function formatProjectWire(slug: string): string {
  return `${PROJECT_P}${slug}`;
}

export function parseProjectWire(wire: string): string | null {
  if (!wire.startsWith(PROJECT_P)) return null;
  const slug = wire.slice(PROJECT_P.length);
  const p = wireSlugPartSchema.safeParse(slug);
  return p.success ? slug : null;
}

/** Wire ID for an agent is its wire_name — this is a no-op identity for call-site consistency. */
export function formatAgentWire(wireName: string): string {
  return wireName;
}

/** Validates a wire name (role-based, e.g. "coordinator", "ts", "test_2"). Returns null if invalid.
 *  Explicitly rejects the old numeric agent_<n> format (e.g. "agent_47") to prevent confusion. */
export function parseAgentWire(wire: string): string | null {
  if (!wire || wire.length === 0 || wire.length > 64) return null;
  if (!/^[a-z][a-z0-9_]*$/.test(wire)) return null;
  // Reject old agent_<digits> format (e.g. "agent_47") — these look like legacy numeric IDs
  if (/^agent_\d+$/.test(wire)) return null;
  return wire;
}

/** A role name as the stem of its agents' wire names: "Code Review" → `code_review`. */
export function roleSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_|_$/g, "");
}

/** A role's first agent on a task is the bare slug, the next ones `<slug>_<n>`. */
export function roleAgentWireName(slug: string, instanceIndex: number): string {
  return instanceIndex === 1 ? slug : `${slug}_${String(instanceIndex)}`;
}

/** The first of `slug`, `slug_2`, `slug_3`… no agent on the task holds yet. */
export function nextFreeRoleWire(slug: string, takenWires: Iterable<string>): string {
  const taken = new Set(takenWires);
  let index = 1;
  while (taken.has(roleAgentWireName(slug, index))) index += 1;
  return roleAgentWireName(slug, index);
}

export function formatUserWire(username: string): string {
  return `${USER_P}${username}`;
}

export function parseUserWire(wire: string): string | null {
  if (!wire.startsWith(USER_P)) return null;
  const u = wire.slice(USER_P.length);
  if (u.length === 0) return null;
  const p = wireSlugPartSchema.safeParse(u);
  return p.success ? u : null;
}
