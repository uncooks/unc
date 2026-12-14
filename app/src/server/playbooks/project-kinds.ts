import crypto from "node:crypto";
import { ulid } from "ulid";
import { documentKinds, memoryKinds, taskLabels } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { projectDefaultKinds } from "@/lib/project-default-kinds";

/** Inserts default kinds and labels into a project created in the same transaction. */
export async function insertProjectDefaultKinds(
  tx: Tx,
  projectId: string,
  hasRepository: boolean,
): Promise<void> {
  const kinds = projectDefaultKinds(hasRepository);
  if (kinds.memoryKinds.length > 0)
    await tx
      .insert(memoryKinds)
      .values(kinds.memoryKinds.map((kind) => ({ id: crypto.randomUUID(), projectId, ...kind })));
  if (kinds.documentKinds.length > 0)
    await tx
      .insert(documentKinds)
      .values(kinds.documentKinds.map((kind) => ({ id: crypto.randomUUID(), projectId, ...kind })));
  if (kinds.taskLabels.length > 0)
    await tx
      .insert(taskLabels)
      .values(
        kinds.taskLabels.map((label, position) => ({ id: ulid(), projectId, ...label, position })),
      );
}
