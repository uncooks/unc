import { LOCK_TIMEOUT_CONTENTION_RETRY, withDbRetry } from "@/server/db/retry";
import { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { ResultDisplayMetadata } from "@/server/db/json-types";
import { isJsonObject } from "@/lib/json-value";
import {
  LINKED_CHILD_UNAVAILABLE,
  linkedChildContentPermissions,
  loadChildAdmissionsByIds,
} from "../linked-child-content";

const frozenLinkedChildSourceSchema = z.object({
  sourceKind: z.literal("linked_child"),
  childAdmissionId: z.string().min(1),
  childTaskId: z.string().min(1),
  childProjectId: z.string().min(1),
  childProjectSlug: z.string().min(1),
  task: z.string().min(1),
  outcome: z.string().nullable(),
  acceptedResult: z.string().optional(),
});
type FrozenLinkedChildSource = z.infer<typeof frozenLinkedChildSourceSchema>;
export function loadFrozenLinkedChildSource(
  metadata: ResultDisplayMetadata | undefined | null,
): FrozenLinkedChildSource | null {
  const source = frozenLinkedChildSourceSchema.safeParse(metadata);
  return source.success ? source.data : null;
}

export function resultItemChildAdmissionId(item: {
  displayMetadata?: ResultDisplayMetadata | null;
}): string | null {
  const metadata = item.displayMetadata;
  if (!metadata) return null;
  if (typeof metadata.childAdmissionId === "string") return metadata.childAdmissionId;
  const artifact = metadata.artifactSnapshot;
  if (!artifact || !isJsonObject(artifact)) return null;
  const ref = artifact.refData;
  return ref && isJsonObject(ref) && typeof ref.child_admission_id === "string"
    ? ref.child_admission_id
    : null;
}

/** Frozen supporting evidence is retained history, not authority to its source content. */
export async function projectLinkedChildResultItems<
  T extends { title: string; displayMetadata?: ResultDisplayMetadata | null },
>(db: AppDb | Tx, items: readonly T[]): Promise<T[]> {
  if ("$client" in db)
    return withDbRetry(
      () => db.transaction((tx) => projectLinkedChildResultItems(tx, items)),
      LOCK_TIMEOUT_CONTENTION_RETRY,
    );
  const ids = items.flatMap((item) => {
    const id = resultItemChildAdmissionId(item);
    return id ? [id] : [];
  });
  const allowed = linkedChildContentPermissions(await loadChildAdmissionsByIds(db, ids));
  return items.map((item) => {
    const id = resultItemChildAdmissionId(item);
    return (!id && item.displayMetadata?.sourceKind !== "linked_child") ||
      (id !== null && allowed.has(id))
      ? item
      : {
          ...item,
          title: LINKED_CHILD_UNAVAILABLE,
          displayMetadata: {},
          directTaskId: null,
          acceptedResultId: null,
          artifactId: null,
        };
  });
}
