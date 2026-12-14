"use client";

import { Clock, Link, MessageSquareText, Webhook, type LucideIcon } from "lucide-react";
import type { ComponentType, SVGProps } from "react";
import { GithubIcon, GitlabIcon } from "@/components/icons/forge";
import { trpc } from "@/components/providers";
import { forgeChannelWebUrl, forgeItemKindLabel } from "@/lib/forge-channel-ref";

/**
 * How a task channel reads to a person: its kind in words and its provider's
 * icon. Shared by the sidebar's Channels list and the transcript rows that name
 * a channel, so the two never describe one channel differently.
 */

type ChannelIcon = LucideIcon | ComponentType<SVGProps<SVGSVGElement>>;

/** The channel's kind in words, which is also the label of a channel with no name. */
export function channelKindLabel(provider: string, kind: string): string {
  if (kind === "issue_comment") return forgeItemKindLabel(provider, "issue");
  if (kind === "pr_comment") return forgeItemKindLabel(provider, "pr");
  if (provider === "slack" && kind === "channel") return "Slack channel";
  if (provider === "slack" && kind === "thread") return "Slack thread";
  if (provider === "slack" && kind === "dm") return "Slack DM";
  if (provider === "outgoing_webhook") return "Webhook";
  return kind.replaceAll("_", " ");
}

export function channelProviderIcon(provider: string): ChannelIcon {
  if (provider === "github") return GithubIcon;
  if (provider === "gitlab") return GitlabIcon;
  if (provider === "slack") return MessageSquareText;
  if (provider === "outgoing_webhook" || provider === "webhook") return Webhook;
  if (provider === "schedule") return Clock;
  return Link;
}

/** The provider's icon as an element, for a row that names one channel. */
export function ChannelProviderIcon({
  provider,
  className,
}: {
  provider: string;
  className?: string;
}) {
  switch (provider) {
    case "github":
      return <GithubIcon aria-hidden className={className} />;
    case "gitlab":
      return <GitlabIcon aria-hidden className={className} />;
    case "slack":
      return <MessageSquareText aria-hidden className={className} />;
    case "outgoing_webhook":
    case "webhook":
      return <Webhook aria-hidden className={className} />;
    case "schedule":
      return <Clock aria-hidden className={className} />;
    default:
      return <Link aria-hidden className={className} />;
  }
}

export interface TaskChannelView {
  /** The roster's human label, or the kind label when the viewer's roster lacks the channel. */
  label: string;
  /** A provider link, only from the viewer's roster entry. */
  url?: string;
  /** Whether the viewer's current roster holds the channel. A closed channel,
   *  another owner's private one, or a detached one is absent. */
  visible: boolean;
}

/**
 * A channel of this task as the VIEWER may see it.
 *
 * Read from the same per-viewer roster as the sidebar (`task.channels.list`),
 * never from anything frozen into a transcript event: the roster omits a
 * channel the viewer cannot access, so the label falls back to the kind and no
 * link is offered. React Query shares the roster with the sidebar, so every
 * row naming a channel costs one request per task.
 */
export function useTaskChannel(
  taskId: string | undefined,
  channel: { id: string; provider?: string; kind?: string } | null | undefined,
): TaskChannelView | null {
  const { data } = trpc.task.channels.list.useQuery(
    { taskId: taskId ?? "" },
    { enabled: Boolean(taskId) && channel != null },
  );
  if (!channel) return null;
  const row = data?.channels.find((entry) => entry.id === channel.id);
  if (!row)
    return {
      label:
        channel.provider && channel.kind
          ? channelKindLabel(channel.provider, channel.kind)
          : "a channel",
      visible: false,
    };
  const url = forgeChannelWebUrl(row.url);
  return { label: row.label, ...(url ? { url } : {}), visible: true };
}
