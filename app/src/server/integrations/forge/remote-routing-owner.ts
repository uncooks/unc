import { and, eq, inArray, sql } from "drizzle-orm";
import {
  integrationInbox,
  integrationInboxDeliveries,
  integrationSubjects,
  taskSubscriptions,
  tasks,
} from "@/server/db/schema";
import { legacyOriginId } from "@/server/git/legacy-authority";
import { assertProjectCoverage } from "@/server/git/remote-connection";
import { repositoryCoordinates } from "@/server/git/repo-url";
import type { Tx } from "@/server/task-state/tx";
import {
  forgeConnectionKey,
  forgeFrozenAuthoritySchema,
  parseForgeConnectionKey,
  type ForgeRemoteAuthority,
} from "./contracts";
import { resolveRetainedForgeRemoteAuthority } from "./remote-authority";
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

export const FORGE_ROUTING_REPOSITORY_PREFIX = "forge-routing-repo-v1:";

export function forgeRoutingRepositoryKey(authority: ForgeRemoteAuthority) {
  return `${FORGE_ROUTING_REPOSITORY_PREFIX}${JSON.stringify(repositoryNamespace(authority))}`;
}

/** Acquire after the source project coverage gate, before any routing owner probes. */
export async function lockForgeCanonicalRouting(
  tx: Tx,
  authority: ForgeRemoteAuthority,
  keys: SubjectKeys & { semanticId: string },
  options: { nonWaiting?: true } = {},
) {
  assertProjectCoverage(tx, authority.accountId, authority.anchor.projectId);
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
    if (options.nonWaiting) {
      const result = await tx.execute<{ locked: boolean }>(
        sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${lock}, 0)) AS locked`,
      );
      if (!result.rows[0]?.locked) return false;
    } else {
      await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    }
  }
  return true;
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

export function sameForgeRoutingRepository(
  left: Pick<ForgeRemoteAuthority, "provider" | "repository">,
  right: Pick<ForgeRemoteAuthority, "provider" | "repository">,
) {
  return (
    left.provider === right.provider &&
    left.repository.id === right.repository.id &&
    repositoryCoordinates(left.repository.url).origin ===
      repositoryCoordinates(right.repository.url).origin
  );
}

/** A scalar connection key or matching provider object by itself is not migration evidence. */
export async function verifyRetainedForgeRoutingOrigin(
  tx: Tx,
  authority: ForgeRemoteAuthority,
  row: {
    accessTarget: (typeof integrationInbox.$inferSelect)["accessTarget"];
    connectionKey: string;
    projectId: string;
    remoteId?: string | null;
  },
) {
  const legacy = forgeFrozenAuthoritySchema.safeParse(row.accessTarget.frozen);
  if (
    !legacy.success ||
    !sameForgeRoutingRepository(legacy.data, authority) ||
    forgeConnectionKey(legacy.data.provider, legacy.data.config) !== row.connectionKey
  )
    return false;
  const owner = { accountId: authority.accountId, projectId: row.projectId };
  const remoteId = legacyOriginId(owner);
  return (
    (row.remoteId == null || row.remoteId === remoteId) &&
    Boolean(await resolveRetainedForgeRemoteAuthority(tx, { ...owner, remoteId }, legacy.data))
  );
}

type Subject = typeof integrationSubjects.$inferSelect;

/** The committing caller holds the shared repository subject lock. Keep the legacy slot
 * in place so the original delivery, revision and pending input retain their identity. */
export async function readForgeRoutingSubject(
  tx: Tx,
  authority: ForgeRemoteAuthority,
  subjectKey: string | null | undefined,
): Promise<{ subject: Subject; legacy: boolean } | { refused: string } | null> {
  if (!subjectKey) return null;
  const namespace = forgeRoutingRepositoryKey(authority);
  const rows = await tx
    .select({
      subject: integrationSubjects,
      original: {
        accountId: integrationInbox.accountId,
        provider: integrationInbox.provider,
        connectionKey: integrationInbox.connectionKey,
        subjectKey: integrationInbox.subjectKey,
        eventClass: integrationInbox.eventClass,
        accessTarget: integrationInbox.accessTarget,
      },
      originalTaskId: integrationInboxDeliveries.taskId,
      originalDestination: integrationInboxDeliveries.destinationProjectId,
      originalSelection: integrationInboxDeliveries.createProjectId,
      ownerProject: tasks.projectId,
      ownerRemote: tasks.remoteId,
    })
    .from(integrationSubjects)
    .leftJoin(
      integrationInboxDeliveries,
      eq(integrationSubjects.canonicalDeliveryId, integrationInboxDeliveries.id),
    )
    .leftJoin(integrationInbox, eq(integrationInboxDeliveries.inboxId, integrationInbox.id))
    .leftJoin(tasks, eq(integrationSubjects.taskId, tasks.id))
    .where(
      and(
        eq(integrationSubjects.accountId, authority.accountId),
        eq(integrationSubjects.provider, authority.provider),
        eq(integrationSubjects.subjectKey, subjectKey),
      ),
    );
  let resolved: { subject: Subject; legacy: boolean } | null = null;
  for (const row of rows) {
    const { subject, original } = row;
    const legacy = subject.connectionKey !== namespace;
    if (legacy) {
      if (!parseForgeConnectionKey(authority.provider, subject.connectionKey)) continue;
      const frozen = forgeFrozenAuthoritySchema.safeParse(original?.accessTarget.frozen);
      if (frozen.success && !sameForgeRoutingRepository(frozen.data, authority)) continue;
      const projectId = row.originalDestination ?? row.originalSelection;
      if (
        !original ||
        original.accountId !== authority.accountId ||
        original.provider !== authority.provider ||
        original.connectionKey !== subject.connectionKey ||
        original.subjectKey !== subjectKey ||
        (original.eventClass !== "fresh" && original.eventClass !== "state_fact") ||
        !projectId ||
        (subject.taskId &&
          (row.originalTaskId !== subject.taskId || row.ownerProject !== projectId)) ||
        !(await verifyRetainedForgeRoutingOrigin(tx, authority, {
          ...original,
          projectId,
          remoteId: row.ownerRemote,
        }))
      )
        return { refused: "subject_origin_unverified" };
    }
    if (resolved) return { refused: "ambiguous_owner" };
    resolved = { subject, legacy };
  }
  return resolved;
}

export async function readForgeCanonicalOwner(
  tx: Tx,
  authority: ForgeRemoteAuthority,
  keys: SubjectKeys,
): Promise<{ taskId: string } | { refused: string } | null> {
  const claims = await readForgeConversationClaims(tx, authority, keys.conversationKey);
  const owners = new Set(claims.map((row) => row.taskId));
  const result = await readForgeRoutingSubject(tx, authority, keys.subjectKey);
  if (result && "refused" in result) return result;
  if (result?.subject.taskId) owners.add(result.subject.taskId);
  if (owners.size > 1) return { refused: "ambiguous_owner" };
  const taskId = owners.values().next().value;
  return taskId ? { taskId } : null;
}
