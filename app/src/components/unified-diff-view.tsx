"use client";

import { useMemo } from "react";
import { Diff, Hunk, type HunkData } from "react-diff-view";
import "react-diff-view/style/index.css";
import "prism-color-variables/variables.css";
import "@/components/unified-diff-view.css";
import { cn } from "@/lib/utils";
import { ErrorBoundary } from "@/components/error-boundary";
import {
  diffFileBodyVisibility,
  inferFileAction,
  type ParsedDiffFile,
  type ParsedPatchFile,
} from "@/lib/diff-tokenize";
import { useDiffTokens } from "@/lib/use-diff-tokens";
import {
  DiffStat,
  kindChipClass,
  kindLetter,
  maxChangedLines,
} from "@/components/diff-review/file-meta";
import { baseOf, dirOf } from "@/components/diff-review/diff-review";

/**
 * One file's diff body in its own bordered box.
 *
 * `renameCopyBody` decides whether a rename or copy shows its hunks. The
 * commit manifest says no (the path change is the story there); a patch
 * artifact says yes, because a rename that also edits content would otherwise
 * render as a header and nothing else. `diffFileBodyVisibility` owns that
 * decision so it can be asserted without a DOM.
 */
function FileSection({
  parsed,
  renameCopyBody = false,
}: {
  parsed: ParsedDiffFile;
  renameCopyBody?: boolean;
}) {
  const { file, explicitKind, truncated } = parsed;
  const visibility = diffFileBodyVisibility(parsed, { renameCopyBody });
  // Called before the early return (rules of hooks); a file without a hunk
  // body hands it the empty list, which tokenizes to nothing.
  const tokens = useDiffTokens(visibility === "hunks" && file ? file.hunks : NO_HUNKS, {
    path: parsed.path,
  });
  if (visibility === "none") return null;
  const action = explicitKind ?? (file ? inferFileAction(file) : "modified");
  return (
    <div className="overflow-hidden rounded-md border border-line bg-content">
      {visibility === "binary" ? (
        <div className="px-3 py-2 font-mono text-xs text-t3">Binary file — diff not displayed.</div>
      ) : visibility === "empty" ? (
        <div className="px-3 py-2 font-mono text-xs text-t3">
          {action === "added" ? "Empty file — no contents." : "File deleted (was empty)."}
        </div>
      ) : visibility === "hunks" && file ? (
        <ErrorBoundary
          fallback={
            <div className="px-3 py-2 font-mono text-xs text-t3">Diff could not be rendered.</div>
          }
        >
          <div className="overflow-x-auto">
            <Diff
              viewType="unified"
              diffType={file.type}
              hunks={file.hunks}
              tokens={tokens ?? undefined}
            >
              {(hunks) => hunks.map((hunk) => <Hunk key={hunk.content} hunk={hunk} />)}
            </Diff>
          </div>
        </ErrorBoundary>
      ) : null}
      {truncated && visibility !== "header-only" ? (
        <div className="border-t border-line bg-bubble/40 px-3 py-1 font-mono text-[0.65rem] uppercase tracking-wider text-t3">
          diff body truncated at 16 KB
        </div>
      ) : null}
    </div>
  );
}

/** Stable identity, so a body-less file never re-keys its token request. */
const NO_HUNKS: HunkData[] = [];

/**
 * A parsed patch — every file in it, each under its own header.
 *
 * A patch artifact names each path, status and line count above its body.
 *
 * Takes files rather than the blob: the dialog parses once, because whether
 * anything parsed at all is what decides between this view and raw text.
 */
export function PatchDiffView({
  files,
  className,
}: {
  files: ParsedPatchFile[];
  className?: string;
}) {
  const maxTotal = useMemo(() => maxChangedLines(files), [files]);

  return (
    <div className={cn("flex flex-col gap-3", className)}>
      {files.map((p) => (
        <div key={`${p.oldPath ?? ""}:${p.path}`} className="flex flex-col gap-1">
          <div className="flex min-w-0 items-center gap-1.5 px-1">
            <span className={cn("chip min", kindChipClass(p.kind))} title={p.kind}>
              {kindLetter(p.kind)}
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-12">
              {p.oldPath ? (
                <>
                  <span className="text-t3">{p.oldPath}</span>
                  <span className="mx-1.5 text-t3">→</span>
                </>
              ) : null}
              <span className="text-t3">{dirOf(p.path)}</span>
              <span className="text-t1">{baseOf(p.path)}</span>
            </span>
            <DiffStat file={p} maxTotal={maxTotal} />
          </div>
          <FileSection parsed={p} renameCopyBody />
        </div>
      ))}
    </div>
  );
}
