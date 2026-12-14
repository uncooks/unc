"use client";

import { errorDetail } from "@/lib/error-text";
import { useCallback, useRef, useState } from "react";
import { ExternalLink, MessageSquareText } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isSlackOriginChannelKey, type ClientTaskProjection } from "@/lib/task-client-projection";

/**
 * Link back to the exact external conversation a task came from.
 *
 * Whether the chip belongs on this task is decided from the snapshot the
 * `/ws/ui` TaskViews frame already carries — a task that was not summoned from a
 * bound conversation can never have a permalink. Resolving the permalink itself
 * costs a Slack `chat.getPermalink` round trip on the server, so it happens on
 * click and its result is then reused as an ordinary href.
 */
export function TaskExternalConversationLink({
  projectId,
  taskId,
  integrationOriginChannelKey,
}: {
  projectId: string;
  taskId: string;
  integrationOriginChannelKey: ClientTaskProjection["integrationOriginChannelKey"];
}) {
  const utils = trpc.useUtils();
  // Remembered so a second click reopens without paying for the lookup again.
  const resolved = useRef<string | null>(null);
  const [resolving, setResolving] = useState(false);

  const resolveAndOpen = useCallback(() => {
    if (resolving) return;
    if (resolved.current !== null) {
      window.open(resolved.current, "_blank", "noopener,noreferrer");
      return;
    }
    setResolving(true);
    // `window.open` runs inside the click's transient activation window (5s),
    // so a normally-fast permalink lookup is not treated as a popup.
    utils.task.externalConversationLink
      .fetch({ projectId, taskId })
      .then((link) => {
        if (!link) {
          toast.error(
            "This task has no reachable Slack thread: its channel link or project binding is gone",
          );
          return;
        }
        if (link.url === null) {
          toast.error(`Could not open the conversation: ${link.reason}`);
          return;
        }
        resolved.current = link.url;
        window.open(link.url, "_blank", "noopener,noreferrer");
      })
      .catch((error) => {
        toast.error(`Could not open the conversation: ${errorDetail(error)}`);
      })
      .finally(() => {
        setResolving(false);
      });
  }, [resolving, utils, projectId, taskId]);

  if (!isSlackOriginChannelKey(integrationOriginChannelKey)) return null;

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <button
            type="button"
            aria-label="Open Slack conversation"
            aria-busy={resolving}
            data-testid="task-slack-link"
            onClick={resolveAndOpen}
            className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.25 rounded-[var(--radius-8)] px-2 font-sans text-13 font-normal text-t2 outline-none hover:bg-bubble hover:text-t1 focus-visible:[outline:var(--focus-ring)] focus-visible:outline-offset-1"
          />
        }
      >
        <PendingIcon pending={resolving} icon={MessageSquareText} className="size-3.5" />
        Slack
        <ExternalLink aria-hidden className="size-2.75 text-t3" />
      </TooltipTrigger>
      <TooltipContent side="bottom">Open Slack conversation</TooltipContent>
    </Tooltip>
  );
}
