"use client";

import { useMemo } from "react";
import { parsePatch, type ParsedPatchFile } from "@/lib/diff-tokenize";
import { PatchDiffView } from "@/components/unified-diff-view";
import {
  TEXT_ARTIFACT_RENDER_MAX_BYTES,
  diffArtifactBodyState,
  type DiffArtifactBodyState,
} from "@/lib/artifact-view";
import { formatBytes } from "@/lib/format-bytes";
import type { ArtifactBytes } from "@/components/artifact-renderer";

/**
 * The parsed, highlighted body of a `.diff` / `.patch` artifact.
 *
 * Its own module because it pulls in the patch tokenizer and refractor, which
 * `artifact-renderer.tsx` loads only when a patch artifact is opened. The state
 * machine lives in `diffArtifactBodyState` so every branch is assertable without
 * a DOM; the parse is skipped past the render cap so a 1.5 MB patch cannot lock
 * up the dialog.
 */
export function DiffArtifactContent({ current, title }: { current: ArtifactBytes; title: string }) {
  const files = useMemo<ParsedPatchFile[] | null>(
    () => (current.text == null ? null : parsePatch(current.text)),
    [current.text],
  );
  return (
    <DiffArtifactStateBody state={diffArtifactBodyState({ ...current, files })} title={title} />
  );
}

function DiffArtifactStateBody({ state, title }: { state: DiffArtifactBodyState; title: string }) {
  switch (state.kind) {
    case "loading":
      return <p className="text-sm text-t3">Loading {title}…</p>;
    case "error":
      return <p className="text-sm text-tone-error">Could not load this diff: {state.message}</p>;
    case "too_large":
      return (
        <p className="text-sm text-t3">
          This patch is {formatBytes(state.byteSize)} — past the{" "}
          {formatBytes(TEXT_ARTIFACT_RENDER_MAX_BYTES)} the viewer renders. Download it to read it.
        </p>
      );
    case "diff":
      return <PatchDiffView files={state.files} />;
    case "raw":
      // Not a patch, or hunks with no file header. Showing the text is honest;
      // inventing a filename to hang them off is not.
      return (
        <pre className="whitespace-pre-wrap break-words font-mono text-xs text-t1">
          {state.text}
        </pre>
      );
  }
}
