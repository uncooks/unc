import { z } from "zod";
import type { ArtifactRefData } from "@/server/db/json-types";

/** The manifest attached to a commit identity; bodies belong to immutable snapshots. */
const changedFileSchema = z.object({
  path: z.string(),
  kind: z.enum(["added", "modified", "deleted", "renamed", "copied", "type_changed"]).optional(),
  /** Original path for renames/copies. */
  oldPath: z.string().optional(),
  binary: z.boolean().optional(),
  /** `git --numstat`; survives summary mode and binary files. */
  additions: z.number().optional(),
  deletions: z.number().optional(),
});

const commitRefDataSchema = z.object({
  sha: z.string(),
  branch: z.string(),
  message: z.string(),
  changedFiles: z.array(changedFileSchema).optional(),
  /**
   * The commit's patch-id, stored when the row is created. A rebase preserves
   * it, so the reconcile can recognise a replayed commit as this row even once
   * git has pruned the original object. Absent on a row written before the
   * runtime sent one; those key on their message instead.
   */
  alignKey: z.string().optional(),
  /**
   * The branch no longer carries this commit and no replayed commit matched
   * it, which is what a squash or a dropped commit leaves behind. The row
   * stays: frozen Results reference it, and the drawer dispatches on
   * `type === "commit"`. It renders as withdrawn and no submission selects it.
   */
  rewriteRetired: z.boolean().optional(),
  /**
   * Shas the reconcile moved this row off, oldest first. A rebase replays the
   * commit under a new sha; while that sha has no diff snapshot yet, review
   * shows the newest earlier one that has.
   */
  priorShas: z.array(z.string()).optional(),
  /**
   * The reconcile recorded this commit without a matching monitor observation
   * from the same agent and branch. Post-snapshot work checks skip these rows.
   * A matching `CommitDetected` clears this marker.
   */
  reconcileRecorded: z.boolean().optional(),
});

export type CommitRefData = z.infer<typeof commitRefDataSchema>;
export type ChangedFile = z.infer<typeof changedFileSchema>;

export function parseCommitRefData(refData: ArtifactRefData): CommitRefData | null {
  const result = commitRefDataSchema.safeParse(refData);
  return result.success ? result.data : null;
}

/** Commit-level `N files · +a −b`, summed from the per-file numstat. */
export function commitDiffStat(files: readonly ChangedFile[] | undefined): {
  files: number;
  additions: number;
  deletions: number;
} {
  const list = files ?? [];
  return {
    files: list.length,
    additions: list.reduce((n, f) => n + (f.additions ?? 0), 0),
    deletions: list.reduce((n, f) => n + (f.deletions ?? 0), 0),
  };
}
