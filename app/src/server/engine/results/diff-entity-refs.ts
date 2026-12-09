import { and, eq, isNull } from "drizzle-orm";
import { findCustomLinks } from "@/lib/custom-link";
import type { AppDb } from "@/server/db/client";
import { diffSnapshots } from "@/server/db/schema";
import { getCoordinatorAgentForTask } from "@/server/engine/coordinator";
import { readSnapshotFiles } from "@/server/engine/diff-snapshots/read";
import { snapshotObject } from "@/server/engine/diff-snapshots/store";

export interface DiffEntityRefHit {
  path: string;
  /** 1-based line in the new side of the file. */
  line: number;
  ref: string;
}

const HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * Custom-link refs on the added lines of one file's unified diff. Context and
 * `+` lines advance the new-side line number; `-` and `\` lines don't. Lines
 * outside a hunk (`diff --git`, `---`/`+++` headers) are never scanned.
 */
export function addedLineRefs(path: string, diff: string): DiffEntityRefHit[] {
  const hits: DiffEntityRefHit[] = [];
  let line: number | null = null;
  for (const text of diff.split("\n")) {
    const header = HUNK_HEADER_RE.exec(text);
    if (header) {
      line = Number(header[1]);
      continue;
    }
    if (line === null) continue;
    const marker = text[0];
    if (marker === "+") {
      for (const match of findCustomLinks(text.slice(1)))
        hits.push({ path, line, ref: match.href });
      line++;
    } else if (marker === " " || text === "") {
      line++;
    } else if (marker !== "-" && marker !== "\\") {
      line = null;
    }
  }
  return hits;
}

/**
 * Refs added by the coordinator's current task-scope diff (committed and
 * uncommitted work against the fork point). Advisory: a missing or unreadable
 * snapshot reports no hits instead of blocking the submission.
 */
export async function scanTaskDiffRefs(db: AppDb, taskId: string): Promise<DiffEntityRefHit[]> {
  try {
    const coordinator = await getCoordinatorAgentForTask(db, taskId);
    if (!coordinator) return [];
    const [current] = await db
      .select({ id: diffSnapshots.id })
      .from(diffSnapshots)
      .where(
        and(
          eq(diffSnapshots.taskId, taskId),
          eq(diffSnapshots.agentId, coordinator.id),
          eq(diffSnapshots.scope, "task"),
          isNull(diffSnapshots.supersededAt),
        ),
      )
      .limit(1);
    if (!current) return [];
    const row = await snapshotObject(db, current.id);
    if (!row) return [];
    const files = await readSnapshotFiles(row);
    return files.flatMap((file) => (file.diff ? addedLineRefs(file.path, file.diff) : []));
  } catch (error) {
    console.warn("[results] task diff ref scan skipped", { taskId, error });
    return [];
  }
}
