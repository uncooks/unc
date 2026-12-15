import { and, eq, inArray, sql } from "drizzle-orm";
import { integrationSubjects, taskSubscriptions } from "@/server/db/schema";
import { assertRemoteCoverageHeld } from "@/server/git/remote-connection";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { Tx } from "@/server/task-state/tx";
import type { ForgeRemoteAuthority } from "./contracts";
import { jsonValueSchema } from "@/lib/json-value";

interface SubjectKeys {
  conversationKey?: string | null;
  subjectKey?: string | null;
}

function repositoryNamespace(authority: ForgeRemoteAuthority) {
  return [
    authority.accountId,
    authority.provider,
    repositoryCoordinates(authority.repository.url).origin,
    authority.repository.id,
  ];
}

export function forgeRoutingRepositoryKey(authority: ForgeRemoteAuthority) {
  return `forge-routing-repo-v1:${JSON.stringify(repositoryNamespace(authority))}`;
}

/** Acquire after the complete remote-coverage prefix, before any routing owner probes. */
export async function lockForgeCanonicalRouting(
  tx: Tx,
  authority: ForgeRemoteAuthority,
  keys: SubjectKeys & { semanticId: string },
) {
  assertRemoteCoverageHeld(tx, authority.accountId);
  for (const [kind, value] of [
    ["conversation", keys.conversationKey],
    ["subject", keys.subjectKey],
    ["occurrence", keys.semanticId],
  ] as const) {
    if (!value) continue;
    const lock = JSON.stringify([
      "forge-routing-v1",
      ...repositoryNamespace(authority),
      kind,
      value,
    ]);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
  }
}

/** Connection-scoped legacy keys name the repo in their value, not their connection. */
export async function readForgeConversationClaims(
  tx: Tx,
  authority: ForgeRemoteAuthority,
  conversationKey: string | null | undefined,
) {
  if (
    !conversationKey?.startsWith(`${authority.repository.host}:${authority.repository.id}:`) ||
    !/:(issue|pr):[1-9][0-9]*$/.test(conversationKey)
  )
    return [];
  const kind = /:pr:[0-9]+$/.test(conversationKey) ? "pr_comment" : "issue_comment";
  const rows = await tx
    .select()
    .from(taskSubscriptions)
    .where(
      and(
        eq(taskSubscriptions.accountId, authority.accountId),
        eq(taskSubscriptions.triggerProvider, authority.provider),
        eq(taskSubscriptions.key, conversationKey),
        eq(taskSubscriptions.purpose, "continuation"),
        inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
      ),
    );
  return rows.filter(({ keyScope }) => {
    try {
      const key = jsonValueSchema.parse(JSON.parse(keyScope));
      return (
        Array.isArray(key) &&
        key.length === 5 &&
        key[0] === authority.accountId &&
        key[1] === authority.provider &&
        typeof key[2] === "string" &&
        key[3] === "conversation" &&
        key[4] === kind
      );
    } catch {
      return false;
    }
  });
}

export async function readForgeCanonicalOwner(
  tx: Tx,
  authority: ForgeRemoteAuthority,
  keys: SubjectKeys,
): Promise<{ taskId: string } | { refused: string } | null> {
  const claims = await readForgeConversationClaims(tx, authority, keys.conversationKey);
  const owners = new Set(claims.map((row) => row.taskId));
  if (keys.subjectKey) {
    const subjects = await tx
      .select({ taskId: integrationSubjects.taskId })
      .from(integrationSubjects)
      .where(
        and(
          eq(integrationSubjects.accountId, authority.accountId),
          eq(integrationSubjects.provider, authority.provider),
          eq(integrationSubjects.subjectKey, keys.subjectKey),
        ),
      );
    for (const row of subjects) if (row.taskId) owners.add(row.taskId);
  }
  if (owners.size > 1) return { refused: "ambiguous_owner" };
  const taskId = owners.values().next().value;
  return taskId ? { taskId } : null;
}
