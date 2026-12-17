import { activeDocumentTaskAttachmentSql } from "@/server/db/task-attachment-rows";
import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  documentBindings,
  documents,
  integrationEntities,
  taskAttachments,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { collectPostcommitPublication } from "@/server/scheduler/dispatch-collection";
import { recordError, withSpan } from "@/server/tracing";

/**
 * Which live Canvas bindings a demand names: the documents a task owns,
 * sources or holds an active attachment on; explicit documents; or Slack
 * Canvas ids under one installation.
 */
export type CanvasPullTarget =
  | Readonly<{ taskId: string }>
  | Readonly<{ documentIds: readonly string[] }>
  | Readonly<{ accountIntegrationId: string; canvasIds: readonly string[] }>;

/**
 * Editable Canvases are pulled on demand only. Interactive reads and writes
 * force their own pull; this makes the `slack-canvas-pull` lane read the named
 * bindings once after the producer commits: a dormant task resuming, a human
 * mentioning a document, a Slack link to a bound Canvas.
 *
 * The update runs after commit in its own statement, so the producer's
 * transaction takes no binding lock and the Canvas lock order is untouched.
 * A binding under a live pull lease is armed too: that pull may have read
 * before the edit behind this demand, and its completion keeps the deadline.
 * Failures are recorded and dropped; the next forced read pulls anyway.
 */
export async function requestCanvasPulls(db: AppDbOrTx, target: CanvasPullTarget): Promise<void> {
  const key = demandKey(target);
  if (key === null) return;
  const run = (root: AppDb) => armCanvasPulls(root, target);
  if (collectPostcommitPublication(db, `canvas-pull:${key}`, run)) return;
  if ("$client" in db) {
    await run(db);
    return;
  }
  throw new Error("Canvas pull demand requires a collecting transaction");
}

function demandKey(target: CanvasPullTarget): string | null {
  if ("taskId" in target) return `task:${target.taskId}`;
  if ("documentIds" in target) {
    const ids = [...new Set(target.documentIds)].sort();
    return ids.length === 0 ? null : `documents:${ids.join(",")}`;
  }
  const ids = [...new Set(target.canvasIds)].sort();
  return ids.length === 0 ? null : `canvases:${target.accountIntegrationId}:${ids.join(",")}`;
}

function targetPredicate(db: AppDb, target: CanvasPullTarget): SQL | undefined {
  if ("taskId" in target) {
    const attached = db
      .select({ documentId: taskAttachments.documentId })
      .from(taskAttachments)
      .where(
        and(
          eq(taskAttachments.taskId, target.taskId),
          activeDocumentTaskAttachmentSql(taskAttachments),
        ),
      );
    const owned = db
      .select({ id: documents.id })
      .from(documents)
      .where(or(eq(documents.taskId, target.taskId), eq(documents.sourceTaskId, target.taskId)));
    return or(
      inArray(documentBindings.documentId, owned),
      inArray(documentBindings.documentId, attached),
    );
  }
  if ("documentIds" in target)
    return inArray(documentBindings.documentId, [...new Set(target.documentIds)]);
  const entities = db
    .select({ id: integrationEntities.id })
    .from(integrationEntities)
    .where(inArray(integrationEntities.externalId, [...new Set(target.canvasIds)]));
  return and(
    eq(documentBindings.accountIntegrationId, target.accountIntegrationId),
    inArray(documentBindings.integrationEntityId, entities),
  );
}

async function armCanvasPulls(db: AppDb, target: CanvasPullTarget): Promise<void> {
  await withSpan(
    "slack.canvas.pull_demand",
    { "demand.kind": Object.keys(target)[0] ?? "unknown" },
    async (span) => {
      try {
        const armed = await db
          .update(documentBindings)
          .set({ nextPullAt: sql`least(${documentBindings.nextPullAt}, CURRENT_TIMESTAMP)` })
          .where(
            and(
              eq(documentBindings.state, "live"),
              targetPredicate(db, target),
              or(
                isNull(documentBindings.nextPullAt),
                sql`${documentBindings.nextPullAt} > CURRENT_TIMESTAMP`,
              ),
            ),
          )
          .returning({ id: documentBindings.id });
        span.setAttribute("demand.armed", armed.length);
      } catch (error) {
        recordError(span, error as Error, "canvas pull demand failed");
      }
    },
  );
}
