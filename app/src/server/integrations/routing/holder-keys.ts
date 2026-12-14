import { jsonValueSchema } from "@/lib/json-value";
import { createHash } from "node:crypto";
import { arrayContains, and, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { IntegrationScopedKey } from "@/server/db/json-types";
import { projectLoopRevisions, taskSubscriptions } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { evaluateCandidateTrigger } from "./filter";
import { getAuthorityKind, getIntegrationProvider, type InboxOccurrence } from "./registry";
import { render } from "./template-language/render";

/** Persist this concrete key so lifecycle reconstruction uses the same namespace. */
export function businessDedupeKey(inbox: InboxOccurrence, key: string): string {
  const scope = getAuthorityKind(inbox.accessTarget.kind).dedupeScope?.(inbox.accessTarget);
  return key && scope !== undefined
    ? createHash("sha256")
        .update(JSON.stringify([inbox.accessTarget.kind, scope, key]))
        .digest("hex")
    : key;
}

/** Catalog precedence names the canonical connection namespace, or a literal key scope. */
export function routingKeyRank(inbox: InboxOccurrence, scope: string): number {
  const precedence =
    getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType]?.keyPrecedence ?? [];
  let namespace = scope.startsWith("loop:") || scope.startsWith("dedupe:loop:") ? "dedupe" : scope;
  try {
    const decoded = jsonValueSchema.parse(JSON.parse(scope));
    if (Array.isArray(decoded) && typeof decoded[3] === "string") namespace = decoded[3];
  } catch {
    /* Business-key scopes are literal catalog keys. */
  }
  const index = precedence.indexOf(namespace);
  return index < 0 ? precedence.length : index;
}

/** A derived business key only finds a claim frozen on the revision that rendered it. */
export type HolderKey = IntegrationScopedKey & { loopRevisionId?: string };

/** Frozen holders are discoverable even when a published trigger no longer matches. */
export async function deriveHolderKeys(tx: Tx, inbox: InboxOccurrence): Promise<HolderKey[]> {
  const revisions = await tx
    .selectDistinct({
      id: projectLoopRevisions.id,
      config: projectLoopRevisions.config,
      loopId: projectLoopRevisions.loopId,
      createdAt: projectLoopRevisions.createdAt,
    })
    .from(taskSubscriptions)
    .innerJoin(projectLoopRevisions, eq(projectLoopRevisions.id, taskSubscriptions.loopRevisionId))
    .where(
      and(
        eq(taskSubscriptions.accountId, inbox.accountId),
        eq(taskSubscriptions.triggerProvider, inbox.provider),
        eq(taskSubscriptions.triggerConnectionKey, inbox.connectionKey),
        arrayContains(taskSubscriptions.triggerEventTypes, [inbox.eventType]),
        inArray(taskSubscriptions.status, ["open", "reopenable"]),
        or(
          sql`${taskSubscriptions.keyScope} LIKE 'loop:%'`,
          sql`${taskSubscriptions.keyScope} LIKE 'dedupe:loop:%'`,
        ),
      ),
    )
    .orderBy(desc(projectLoopRevisions.createdAt), desc(projectLoopRevisions.id));
  const environment = { event: inbox.envelope, payload: inbox.payload };
  const derived: HolderKey[] = [];
  for (const revision of revisions) {
    if (revision.config.action !== "create" || revision.config.dedupeKeyTemplate === null) continue;
    // A dedupe key only captures events that match the holder's frozen trigger.
    if (!evaluateCandidateTrigger(revision, inbox).matched) continue;
    const key = businessDedupeKey(
      inbox,
      render(revision.config.dedupeKeyTemplate, environment, {
        mode: "plain",
        singleLine: true,
        maxLength: 512,
      }).text.trim(),
    );
    if (key)
      derived.push(
        { scope: `loop:${revision.loopId}`, key, loopRevisionId: revision.id },
        { scope: `dedupe:loop:${revision.loopId}`, key, loopRevisionId: revision.id },
      );
  }
  return [...inbox.routingKeys, ...derived].sort(
    (a, b) => routingKeyRank(inbox, a.scope) - routingKeyRank(inbox, b.scope),
  );
}
