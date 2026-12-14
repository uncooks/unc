// The org directory — who is involved in this project and what they own.
//
// ## Why this exists
//
// A coordinator used to know exactly one human: `userHandle`, derived from
// `task.createdBy`. That is the right default target for `ask_user` and the
// wrong answer to "who is in the room?" — a five-person thread has five people
// in it, with different responsibilities, and an agent that knows only the
// person who happened to open the task routes every question to them.
//
// ## Two surfaces, deliberately not one
//
//   * **This block is a PROMPT INJECTION** — stable, org-shaped facts, injected
//     once at spawn. It is curated (`project_members`) plus the task creator, so
//     it stays small and every curated line carries a responsibility worth the
//     tokens.
//   * **Thread participants are NOT injected.** They are resolved at READ time
//     (`list_participants`), because a conversational task can wake three weeks
//     after it was spawned and a roster baked into its prompt would be a
//     confident, stale lie. Do not fold the two together.
//
// ## Never authorization
//
// Account membership and role gate access. Directory metadata and project git
// email choices are not authorization inputs.
// tests/security/project-members-not-authorization.test.ts checks the exact
// allowlist of references to project_members, including engine/git-identity.ts.
import { sql } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { externalIdentities, members, projectMembers, users } from "@/server/db/schema";
import { formatUserWire } from "@/server/ids/wire";

/**
 * Hard cap on directory entries per spawn. The block is re-injected into every
 * agent on every spawn, so an uncapped roster is an uncapped per-spawn context
 * cost (same reasoning as `PROJECT_DESCRIPTION_MAX`).
 */
export const ORG_DIRECTORY_LIMIT = 50;

/** Per-field render clamps — the DB values are already capped at the write boundary. */
const TITLE_RENDER_MAX = 120;
const RESPONSIBILITY_RENDER_MAX = 280;
/** Slack user ids are ~11 chars; the clamp is a bound, not a format. */
const SLACK_ID_RENDER_MAX = 32;

export interface DirectoryEntry {
  /** Used only to dedupe the task creator against the curated rows. */
  userId: string;
  handle: string;
  title: string | null;
  responsibility: string | null;
  /**
   * Slack user ids this person is bound to in THIS account, ordered.
   *
   * Core Slack input includes the sender’s provider id in its attribution. Without the id here, the directory
   * line `- user_joe — Head of Engineering` cannot be connected to the person
   * actually speaking, and routing degrades to guesswork.
   *
   * Plural because `external_identities` is keyed per workspace: one human bound
   * in two workspaces of the same account has two ids, routine on Grid.
   */
  slackIds: string[];
}

export interface OrgDirectory {
  entries: DirectoryEntry[];
  /** True when the project has more curated members than the cap shows. */
  truncated: boolean;
}

export async function loadOrgDirectory(
  db: AppDb,
  opts: { projectId: string; accountId: string; createdBy?: string | null },
): Promise<OrgDirectory> {
  // Limit people before aggregating workspace identities: multiple bindings
  // never consume directory slots or affect the curated overflow flag.
  const result = await db.execute<{
    userId: string;
    name: string;
    title: string | null;
    responsibility: string | null;
    slackIds: string[];
    truncated: boolean;
  }>(sql`
    WITH curated AS MATERIALIZED (
      SELECT ${projectMembers.userId} AS "userId", ${users.name} AS name,
        ${members.title} AS title, ${projectMembers.responsibility} AS responsibility,
        row_number() OVER (ORDER BY ${projectMembers.createdAt}, ${projectMembers.userId}) AS position
      FROM ${projectMembers}
      JOIN ${members} ON ${members.organizationId} = ${projectMembers.accountId}
        AND ${members.userId} = ${projectMembers.userId}
      JOIN ${users} ON ${users.id} = ${projectMembers.userId}
      WHERE ${projectMembers.projectId} = ${opts.projectId}
        AND ${projectMembers.accountId} = ${opts.accountId}
        AND ${projectMembers.inDirectory}
      ORDER BY ${projectMembers.createdAt}, ${projectMembers.userId}
      LIMIT ${ORG_DIRECTORY_LIMIT + 1}
    ), directory AS (
      SELECT "userId", name, title, responsibility, position, false AS creator
      FROM curated WHERE position <= ${ORG_DIRECTORY_LIMIT}
      UNION ALL
      SELECT ${users.id}, ${users.name}, ${members.title}, NULL::text, 0::bigint, true
      FROM ${users} JOIN ${members} ON ${members.userId} = ${users.id}
        AND ${members.organizationId} = ${opts.accountId}
      WHERE ${users.id} = ${opts.createdBy ?? null}
        AND NOT EXISTS (SELECT 1 FROM curated WHERE "userId" = ${opts.createdBy ?? null}
          AND position <= ${ORG_DIRECTORY_LIMIT})
    )
    SELECT "userId", name, title, responsibility,
      (SELECT coalesce(jsonb_agg(${externalIdentities.externalUserId}
        ORDER BY ${externalIdentities.externalUserId}), '[]'::jsonb)
       FROM ${externalIdentities} WHERE ${externalIdentities.accountId} = ${opts.accountId}
         AND ${externalIdentities.provider} = 'slack'
         AND ${externalIdentities.userId} = directory."userId") AS "slackIds",
      (SELECT count(*) > ${ORG_DIRECTORY_LIMIT} FROM curated) AS truncated
    FROM directory ORDER BY creator DESC, position LIMIT ${ORG_DIRECTORY_LIMIT}
  `);
  return {
    entries: result.rows.map((row) => ({
      userId: row.userId,
      handle: formatUserWire(row.name),
      title: row.title,
      responsibility: row.responsibility,
      slackIds: row.slackIds.map(sanitizeSlackId).filter(Boolean),
    })),
    truncated: result.rows[0]?.truncated ?? false,
  };
}

/**
 * Provider-supplied text landing verbatim in a prompt. Slack ids have no
 * legitimate punctuation, so anything else is stripped outright rather than
 * escaped — a newline would otherwise let an id forge a list item, the same
 * risk `sanitize` exists for on admin-authored titles. Empty result means the
 * id is dropped, never rendered as `(slack )`.
 */
function sanitizeSlackId(value: string): string {
  return value.replace(/[^A-Za-z0-9]/g, "").slice(0, SLACK_ID_RENDER_MAX);
}

/**
 * Collapse whitespace and clamp. Both fields are admin-authored free text that
 * lands verbatim in a prompt; a newline in a title would otherwise let it forge
 * a list item or a section of its own.
 */
function sanitize(value: string, max: number): string {
  const flat = value.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/**
 * Render the block. Empty directory ⇒ empty string: a project that has curated
 * nobody pays nothing and gets no placeholder header.
 */
export function formatOrgDirectoryBlock(directory: OrgDirectory): string {
  if (directory.entries.length === 0) return "";

  const lines = directory.entries.map((entry) => {
    // The id goes immediately after the handle: binding the two identities
    // together is the entire point, and a suffix at the end of a line that also
    // carries a title and a responsibility reads as an afterthought.
    const head =
      entry.slackIds.length > 0
        ? `${entry.handle} (slack ${entry.slackIds.join(", ")})`
        : entry.handle;
    const parts = [head];
    if (entry.title) parts.push(sanitize(entry.title, TITLE_RENDER_MAX));
    if (entry.responsibility) {
      parts.push(`responsible for ${sanitize(entry.responsibility, RESPONSIBILITY_RENDER_MAX)}`);
    }
    return `- ${parts.join(" — ")}`;
  });

  if (directory.truncated) {
    lines.push(`- (only the first ${String(ORG_DIRECTORY_LIMIT)} project members are listed)`);
  }

  return [
    "## People",
    "",
    "Who is involved in this project and what they are responsible for. Descriptive context for routing questions and for recognising who is speaking in a Slack thread — it grants nobody any permission, and it is NOT the list of people in any particular conversation (use `list_participants` for that).",
    "",
    ...lines,
  ].join("\n");
}
