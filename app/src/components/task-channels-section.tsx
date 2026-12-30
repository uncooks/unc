"use client";

import { X } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { actionSurfaceIsVisible } from "@/lib/action-surface";
import { channelKindLabel, channelProviderIcon } from "@/components/channel-identity";
import { trpc } from "@/components/providers";
import { sidebarSectionLabel } from "@/components/sidebar-change-row";
import { PendingIcon } from "@/components/ui/pending-icon";
import { errorText } from "@/lib/error-text";
import { forgeChannelWebUrl } from "@/lib/forge-channel-ref";
import { cn } from "@/lib/utils";

/**
 * The task's attached issues, PRs and threads. Absent until one is attached:
 * agents attach through `request_channel_attachment`, so the rail carries no
 * attach form. Rows follow the sidebar anatomy — icon, `#N`, path for forge
 * items, icon and name otherwise — with the kind in the tooltip and as
 * screen-reader text unless the name already is the kind (an unnamed Slack
 * conversation reads "Slack thread"). A manual attachment keeps its
 * detach button, revealed on hover or focus and always shown on touch.
 */
export function TaskChannelsSection({ taskId }: { taskId: string }) {
  const input = { taskId };
  const utils = trpc.useUtils();
  const { data } = trpc.task.channels.list.useQuery(input);
  const [refusal, setRefusal] = useState<{
    taskId: string;
    channelId: string;
    message: string;
  } | null>(null);
  const rows = useRef(new Map<string, HTMLLIElement>());
  const detach = trpc.task.detachChannel.useMutation({
    onSuccess: () => {
      void utils.task.channels.list.invalidate(input);
    },
    onError: (error, target) => {
      // Refetching removes a closed row, or the detach action from a row a
      // loop adopted.
      if (error.message === "channel_not_manual" || error.message === "channel_closed") {
        void utils.task.channels.list.invalidate(input);
        return;
      }
      const message = errorText(error, "Could not detach channel");
      if (actionSurfaceIsVisible(rows.current.get(target.channelId))) {
        setRefusal({ ...target, message });
      } else toast.error(message);
    },
  });

  const channels = data?.channels ?? [];
  if (channels.length === 0) return null;
  return (
    <section data-testid="task-channels-section">
      <h3 className={sidebarSectionLabel}>Channels</h3>
      <ul className="flex flex-col gap-0.5">
        {channels.map((channel) => {
          const Icon = channelProviderIcon(channel.provider);
          const kind = channelKindLabel(channel.provider, channel.kind);
          const href = forgeChannelWebUrl(channel.url);
          // Only forge labels end in an item number; a webhook name may end in `#42`.
          const forge = channel.provider === "github" || channel.provider === "gitlab";
          const number = forge ? / #\d+$/.exec(channel.label) : null;
          const path = number ? channel.label.slice(0, number.index) : channel.label;
          const named = channel.label !== kind;
          const content = (
            <>
              <Icon aria-hidden className="size-3.5 shrink-0 text-t3" />
              {named && <span className="sr-only">{kind}</span>}
              {number && (
                <span className="shrink-0 font-mono text-12 text-t3">{number[0].trimStart()}</span>
              )}
              <span className="min-w-0 flex-1 truncate text-t1">{path}</span>
            </>
          );
          const title = named ? `${kind} · ${channel.label}` : channel.label;
          return (
            <li
              key={channel.id}
              ref={(row) => {
                if (row) rows.current.set(channel.id, row);
                else rows.current.delete(channel.id);
              }}
              data-testid={`task-channel-${channel.id}`}
              className="group relative flex flex-col"
            >
              {href ? (
                <a
                  className={cn("sb-row", channel.manual && "pr-[30px]")}
                  href={href}
                  title={title}
                  target="_blank"
                  rel="noreferrer"
                >
                  {content}
                </a>
              ) : (
                <span
                  className={cn(
                    "sb-row cursor-default hover:bg-transparent",
                    channel.manual && "pr-[30px]",
                  )}
                  title={title}
                >
                  {content}
                </span>
              )}
              {channel.manual && (
                <button
                  type="button"
                  className="iconbtn reveal-fade absolute top-[3px] right-0 size-5 rounded-6"
                  aria-label={`Detach ${channel.label}`}
                  disabled={detach.isPending}
                  onClick={() => {
                    setRefusal(null);
                    detach.mutate({ taskId, channelId: channel.id });
                  }}
                >
                  <PendingIcon
                    pending={detach.isPending && detach.variables.channelId === channel.id}
                    icon={X}
                    className="size-3"
                  />
                </button>
              )}
              {refusal?.taskId === taskId && refusal.channelId === channel.id ? (
                <p
                  role="alert"
                  className="mt-1 wrap-anywhere text-12 text-destructive"
                  data-testid="task-channel-detach-error"
                >
                  {refusal.message}
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
