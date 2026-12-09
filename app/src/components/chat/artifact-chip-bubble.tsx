"use client";

import type { ResolvedArtifact } from "@/components/artifact-renderer";
import { useArtifactDialogContext } from "@/contexts/artifact-dialog";
import { ArtifactTypeIcon } from "@/components/artifact-type-icon";
import { artifactTranscriptPresentation } from "@/lib/artifact-view";
import type { ArtifactType } from "@/server/db/schema";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";

export function ArtifactChipBubble({
  ev,
}: {
  ev: Extract<ChatTranscriptEvent, { kind: "artifact" }>;
}) {
  const dialog = useArtifactDialogContext();
  const artifactType = ev.artifactType as ArtifactType;
  const artifact: ResolvedArtifact | null = ev.artifactId
    ? {
        id: ev.artifactId,
        type: artifactType,
        title: ev.title,
        seq: ev.seq ?? null,
      }
    : null;
  const presentation = artifactTranscriptPresentation(artifactType);
  // Only a screenshot earns the inline preview; a snippet and a diff are one
  // click away in the dialog.
  const isScreenshot = presentation === "thumbnail";
  const imgSrc = ev.artifactId ? `/api/artifact-file/${ev.artifactId}` : null;
  return (
    <div className="flex justify-start">
      <div className="chat-meta-stack">
        {/* Outcome tier like every other artifact row. This component returns
            early from the `artifact` case, so it does not see `artifactTier`
            and has to state the same verdict itself — a screenshot or a snippet
            an agent produced is a result, not activity. */}
        <TranscriptMetaRow
          icon={<ArtifactTypeIcon type={artifactType} className="size-3" />}
          label={ev.title}
          tier="outcome"
          testId={ev.artifactId ? `transcript-artifact-${ev.artifactId}` : undefined}
          onClick={() => {
            if (artifact) dialog?.openArtifact(artifact);
          }}
        />
        {isScreenshot && imgSrc ? (
          <button
            type="button"
            onClick={() => {
              if (artifact) dialog?.openArtifact(artifact);
            }}
            className="block cursor-zoom-in pl-[18px]"
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={imgSrc}
              alt={ev.title}
              className="rounded max-h-96 object-contain border border-line/50"
            />
          </button>
        ) : null}
      </div>
    </div>
  );
}
