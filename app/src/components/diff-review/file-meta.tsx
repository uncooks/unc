"use client";

import { cn } from "@/lib/utils";
import type { DiffFileKind } from "@/lib/diff-tokenize";

/** The subset of a changed file every manifest surface reads. */
export interface DiffFileLike {
  path: string;
  oldPath?: string;
  kind: DiffFileKind;
  binary?: boolean;
  /** The provider listed the file but withheld its diff body — not binary. */
  bodyUnavailable?: boolean;
  additions?: number;
  deletions?: number;
}

/**
 * One capital per file-change status, in the `.chip.min` badge. Use familiar
 * `git status` letters so the path remains the strongest part of each row.
 */
export function kindLetter(kind: DiffFileKind): string {
  switch (kind) {
    case "added":
      return "A";
    case "deleted":
      return "D";
    case "renamed":
      return "R";
    case "copied":
      return "C";
    case "type_changed":
      return "T";
    case "modified":
      return "M";
  }
}

/**
 * Status tone for a file change, from `status-tone.ts`'s five — never a raw
 * palette colour. `modified` takes the one neutral tone: it is the default and
 * the majority of any commit, so colouring it makes the tone mean nothing.
 */
export function kindChipClass(kind: DiffFileKind): string {
  switch (kind) {
    case "added":
      return "active";
    case "deleted":
      return "error";
    case "renamed":
    case "copied":
    case "type_changed":
      return "attention";
    case "modified":
      return "inactive";
  }
}

/** Blocks in the size bar. Five is enough to rank a list and short enough to fit. */
const BAR_BLOCKS = 5;

/** The largest `+n −m` in a set, which every bar in it is drawn against. */
export function maxChangedLines(files: readonly DiffFileLike[]): number {
  return files.reduce((max, f) => Math.max(max, (f.additions ?? 0) + (f.deletions ?? 0)), 0);
}

export function DiffLineCounts({ file }: { file: DiffFileLike }) {
  if (
    file.binary ||
    file.additions === undefined ||
    file.deletions === undefined ||
    file.additions + file.deletions === 0
  )
    return null;
  return (
    <span data-testid="diff-line-counts" className="shrink-0 font-mono text-11 tabular-nums">
      <span className="text-tone-active">+{file.additions}</span>{" "}
      <span className="text-tone-error">−{file.deletions}</span>
    </span>
  );
}

/**
 * `+n −m` plus a five-block size bar, from the runtime's numstat.
 *
 * The bar is scaled against `maxTotal` — the biggest file in the same list —
 * so it answers the question a reviewer actually scans a manifest for: which
 * of these twenty rows is the big one. The green/red split inside the filled
 * blocks then says which direction that size went.
 *
 * A file with any change at all fills at least one block. Rounding a real
 * one-line edit down to an empty bar reads as "nothing happened here".
 */
export function DiffStat({
  file,
  maxTotal,
  className,
  showCounts = true,
}: {
  file: DiffFileLike;
  maxTotal: number;
  className?: string;
  showCounts?: boolean;
}) {
  const additions = file.additions ?? 0;
  const deletions = file.deletions ?? 0;
  const total = additions + deletions;
  if (file.binary === true) {
    return <span className={cn("shrink-0 font-mono text-11 text-t3", className)}>bin</span>;
  }
  if (total === 0) return null;

  const filled =
    maxTotal > 0
      ? Math.min(BAR_BLOCKS, Math.max(1, Math.round((total / maxTotal) * BAR_BLOCKS)))
      : 0;
  const addBlocks = additions === 0 ? 0 : Math.max(1, Math.round((additions / total) * filled));
  const delBlocks = Math.max(0, filled - addBlocks);

  return (
    <span className={cn("flex shrink-0 items-center gap-2 font-mono text-11", className)}>
      {showCounts && <DiffLineCounts file={file} />}
      <span className="flex gap-px" aria-hidden>
        {Array.from({ length: BAR_BLOCKS }, (_, i) => (
          <span
            key={i}
            className={cn(
              "size-1.5 rounded-[1px]",
              i < addBlocks
                ? "bg-tone-active"
                : i < addBlocks + delBlocks
                  ? "bg-tone-error"
                  : "bg-line",
            )}
          />
        ))}
      </span>
    </span>
  );
}
