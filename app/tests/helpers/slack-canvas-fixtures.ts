import { and, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { documentBindings, documents, projects } from "@/server/db/schema";
import { markBindingWork } from "@/server/integrations/provider-binding-detach";
import { canvasMirrorBindingSql } from "@/server/integrations/slack/canvas-binding-state";

/** Reset the deletion fence while rearming the surviving Canvas bindings. */
export async function clearProjectCanvasDeletionFence(db: AppDb, projectId: string): Promise<void> {
  await db.transaction(async (tx) => {
    const [project] = await tx
      .select({ startedAt: projects.canvasDeletionStartedAt })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1)
      .for("no key update");
    if (!project || project.startedAt === null) return;
    const surviving = await tx
      .select({ bindingId: documentBindings.id, version: documents.version })
      .from(documentBindings)
      .innerJoin(
        documents,
        and(
          eq(documents.id, documentBindings.documentId),
          eq(documents.projectId, documentBindings.projectId),
        ),
      )
      .where(
        and(
          eq(documentBindings.projectId, projectId),
          inArray(documentBindings.state, ["provisioning", "live"]),
          eq(documents.state, "live"),
          canvasMirrorBindingSql(),
        ),
      );
    for (const row of surviving) {
      if (row.version === null) continue;
      await markBindingWork(tx, {
        projectId,
        bindingId: row.bindingId,
        workKind: "reconcile",
        targetVersion: row.version,
      });
    }
    await tx
      .update(projects)
      .set({ canvasDeletionStartedAt: null })
      .where(eq(projects.id, projectId));
  });
}
