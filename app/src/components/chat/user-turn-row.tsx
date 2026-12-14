"use client";

import type { ReactNode } from "react";
import { MarkdownView } from "@/components/markdown-view";
import { ChatBubble } from "@/components/chat-message-bubbles";
import { TranscriptSentence } from "@/components/chat/transcript-sentence";
import { DeliveryFailureLine } from "@/components/chat/delivery-failure";

/**
 * A person's turn that is not an unprompted message: a sentence naming what
 * they were responding to, over the bubble carrying what they wrote.
 *
 * Shared by answering an `ask_user` question and by a person's act on a plan,
 * a diff or a wireframe: both are a person writing back.
 *
 * They get the bubble every other user turn gets — this app gives people one
 * surface and reserves it for them: user turns are the only turns that have
 * bubbles. The agent-side band is the wrong object for a person: it has no face
 * for a non-agent, so the one human in a transcript full of bots ends up the
 * only participant without one, over a `user_<handle>` that is the wire name
 * agents address each other by, not anyone's name.
 *
 * No name in the sentence, and that is the transcript's ONE attribution policy
 * for a right-aligned bubble: the face in the avatar column says who, and the
 * header says only what a face cannot. For an `ask_user` answer that is the
 * question it answers. Core integration inputs carry their sender attribution.
 * Human turns share the same 13/18 type
 * rather than dropping to a second size on the same screen.
 *
 * The column reaches these rows: `chat-transcript.tsx` resolves a `directed`
 * row's human sender and a `user-act` bubble's author through
 * `humanBubbleAuthorId`, the same way it resolves a `user` turn's author.
 */
export function UserTurnRow({
  sentence,
  onOpen,
  href,
  ariaLabel,
  body,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  testId,
  data,
  pending,
  onDiscard,
  footer,
  failure,
}: {
  /** The phrase above the bubble — `replied to ⬤ coordinator`. */
  sentence: ReactNode;
  /** Opens the surface the sentence names. Mutually exclusive with `href`. */
  onOpen?: () => void;
  href?: string;
  ariaLabel?: string;
  /** What the person wrote, as markdown. */
  body: string;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  testId?: string;
  data?: Record<string, string>;
  pending?: boolean;
  onDiscard?: () => void;
  /** Content under the bubble, outside it. */
  footer?: ReactNode;
  /** Delivery outcome of a turn removed without a receipt: a red bubble with this line under it. */
  failure?: string;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1" data-testid={testId} {...data}>
      {/* `w-fit` so the sentence shrinks to its own words and `ml-auto` can
          carry the pair to the bubble's edge. Right-aligned because the bubble
          it heads is. */}
      <TranscriptSentence
        className="ml-auto w-fit"
        onOpen={onOpen}
        href={href}
        ariaLabel={ariaLabel}
      >
        {sentence}
      </TranscriptSentence>
      <ChatBubble
        role="user"
        pending={pending}
        failed={failure !== undefined}
        onDiscard={onDiscard}
        innerClassName="whitespace-normal min-w-0"
      >
        <MarkdownView
          value={body}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      </ChatBubble>
      {failure !== undefined ? <DeliveryFailureLine message={failure} align="end" /> : null}
      {footer}
    </div>
  );
}
