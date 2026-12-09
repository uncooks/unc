"use client";

import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { Moon } from "lucide-react";
import { MarkdownView } from "@/components/markdown-view";
import { useChatVerbose } from "@/components/chat-verbose";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";

type DreamingEvent = Extract<ChatTranscriptEvent, { kind: "dreaming" }>;
export function DreamingBubble({
  ev,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
}: {
  ev: DreamingEvent;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}) {
  const [expanded, setExpanded] = useTranscriptDisclosure(`dream:${ev.id}`);
  const chatVerbose = useChatVerbose();
  // Concise keeps the fact and drops the prompt. Dreaming is the one lifecycle
  // event a reader wants — an agent went away to think, and the gap in the
  // conversation is otherwise unexplained — but the prompt itself is written
  // for the agent, which is what concise mode exists to leave out.
  const prompt = chatVerbose ? ev.prompt : undefined;
  const preview = prompt ? (prompt.split("\n")[0] ?? "") : "";

  return (
    <div className="chat-meta-stack">
      <TranscriptMetaRow
        icon={<Moon className="size-3" />}
        label="started dreaming"
        detail={!expanded && preview ? preview : undefined}
        expanded={expanded}
        expandable={Boolean(prompt)}
        onClick={
          prompt
            ? () => {
                setExpanded((p) => !p);
              }
            : undefined
        }
        className="w-full"
      />
      {expanded && prompt ? (
        <div className="chat-meta-expanded-content min-w-0 pl-[18px] whitespace-normal">
          <MarkdownView
            value={prompt}
            projectId={projectId}
            taskId={taskId}
            repoUrl={repoUrl}
            defaultBranch={defaultBranch}
          />
        </div>
      ) : null}
    </div>
  );
}
