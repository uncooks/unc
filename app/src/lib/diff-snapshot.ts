import { z } from "zod";

export const diffScopeSchema = z.enum(["task", "uncommitted", "commit"]);
export type DiffScope = z.infer<typeof diffScopeSchema>;
export const diffKindSchema = z.enum([
  "added",
  "modified",
  "deleted",
  "renamed",
  "copied",
  "type_changed",
]);
const memberName = z
  .string()
  .regex(/^f\/[0-9]+\.(diff|old|new)$/)
  .max(128)
  .nullable();
const count = z.number().int().nonnegative().nullable();
export const snapshotManifestSchema = z
  .object({
    version: z.literal(1),
    scope: diffScopeSchema,
    commitSha: z
      .string()
      .regex(/^[0-9a-f]{40,64}$/)
      .nullable(),
    base: z.string().max(512).nullable(),
    head: z.string().max(512).nullable(),
    baseRef: z.string().max(512).nullable(),
    uncommittedIncluded: z.boolean(),
    capturedAt: z.iso.datetime({ offset: true }),
    contentHash: z.string().regex(/^[0-9a-f]{64}$/),
    filesOmitted: z.number().int().nonnegative(),
    files: z
      .array(
        z
          .object({
            path: z
              .string()
              .min(1)
              .max(4096)
              .refine((s) => !s.includes("\0")),
            oldPath: z.string().max(4096).nullable(),
            kind: diffKindSchema,
            binary: z.boolean(),
            additions: count,
            deletions: count,
            size: count,
            mimeType: z.string().max(255).nullable(),
            diff: memberName,
            old: memberName,
            new: memberName,
            omitted: z.array(z.enum(["diff", "old", "new"])).max(3),
          })
          .strict(),
      )
      .max(100_000),
  })
  .strict()
  .refine(
    (m) => (m.scope === "commit") === (m.commitSha !== null),
    "commit scope requires commitSha",
  );
export type SnapshotManifest = z.infer<typeof snapshotManifestSchema>;
export interface SnapshotMember {
  dataOffset: number;
  compressedSize: number;
  size: number;
  method: number;
  crc32: number;
}
export interface SnapshotArchive {
  manifest: SnapshotManifest;
  members: Record<string, SnapshotMember>;
}
export interface DiffFile {
  path: string;
  oldPath: string | null;
  kind: z.infer<typeof diffKindSchema>;
  binary: boolean;
  additions: number | null;
  deletions: number | null;
  size: number | null;
  mimeType: string | null;
  diff: string | null;
  bodyDeferred: boolean;
  truncated: boolean;
  diffOmitted: boolean;
  oldOmitted: boolean;
  newOmitted: boolean;
}
export interface ScopeDiff {
  snapshotId: string | null;
  contentHash: string | null;
  snapshotAt: string | null;
  base: string | null;
  head: string | null;
  baseLabel: string | null;
  headLabel: string | null;
  uncommittedIncluded: boolean;
  /**
   * Scope `commit` only: the sha the shown snapshot was captured at when it
   * is not the requested one. The commit was rebased, its replay has no
   * snapshot yet, and this is the diff from before the rebase.
   */
  capturedSha: string | null;
  scopes: DiffScope[];
  files: DiffFile[];
}
