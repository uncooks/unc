"use client";

import { useEffect, useMemo, type ReactNode } from "react";
import { ExternalLink } from "lucide-react";
import { trpc } from "@/components/providers";
import { MarkdownView } from "@/components/markdown-view";
import {
  ChannelProviderIcon,
  useTaskChannel,
  type TaskChannelView,
} from "@/components/channel-identity";
import { useChatVerbose } from "@/components/chat-verbose";
import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { TranscriptSentence } from "@/components/chat/transcript-sentence";
import { TranscriptProseRow } from "@/components/chat/transcript-prose-row";
import { DeliveryFailureFrame, DeliveryFailureLine } from "@/components/chat/delivery-failure";
import { DeliveredText } from "@/components/chat/directed-message-row";
import {
  SlackUserNamesProvider,
  useSlackMentionMarkdown,
  useSlackUserNames,
} from "@/components/chat/slack-user-names";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import {
  channelEventLabel,
  channelPostVerb,
  firstTextLine,
  integrationAuthorLabel,
  providerDisplayName,
} from "@/lib/channel-presentation";
import { applySlackMentionNames } from "@/lib/slack-mentions";
import { cn } from "@/lib/utils";

/**
 * The transcript's rows for traffic with a task's channels.
 *
 * Placement follows origin: what the agents did sits on the left, what came
 * from outside them sits on the right rail with the other such outcomes — a
 * merged PR, a check run.
 *
 * - A person writing in (`channel-message`) is one quiet rail line naming who
 *   and where, with what they wrote a click away: the agent's reply is the row
 *   a reader scans for, and the message that prompted it should not outweigh it.
 * - A machine event (`channel-event`) is a rail line too. In concise chat it
 *   is that line alone; verbose opens it onto the event's full text.
 * - An agent's post (`channel-post`) is a sentence about where it went over a
 *   card holding what it said, because a reply that left unc is one of the
 *   things the task produced.
 *
 * Every channel label and link comes from the viewer's own roster
 * (`useTaskChannel`), never from the event: an event sits in every reader's
 * journal, and a channel one reader may not see must not be named to them.
 */

type ChannelMessageEvent = Extract<ChatTranscriptEvent, { kind: "channel-message" }>;
type ChannelEventEvent = Extract<ChatTranscriptEvent, { kind: "channel-event" }>;
type ChannelPostEvent = Extract<ChatTranscriptEvent, { kind: "channel-post" }>;

interface MarkdownContext {
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
}

/**
 * Slack names for one inbound row, resolved through the installation of the
 * channel it arrived on. Off — and holding no names — unless the viewer's
 * roster currently lists that channel as a Slack channel, so a person's name
 * never shows where their channel does not.
 */
function ChannelSlackNames({
  ev,
  channel,
  projectId,
  taskId,
  children,
}: {
  ev: ChannelMessageEvent | ChannelEventEvent;
  channel: TaskChannelView | null;
  projectId: string;
  taskId?: string;
  children: ReactNode;
}) {
  const source = ev.integration?.channel;
  return (
    <SlackUserNamesProvider
      projectId={projectId}
      taskId={taskId}
      channelId={source?.id}
      enabled={source?.provider === "slack" && channel?.visible === true}
    >
      {children}
    </SlackUserNamesProvider>
  );
}

function useMemberName(projectId: string, userId: string | undefined): string | undefined {
  const { data: project } = trpc.project.get.useQuery(
    { id: projectId },
    { enabled: userId !== undefined },
  );
  const { data: members } = trpc.member.list.useQuery(
    { accountId: project?.accountId ?? "" },
    { enabled: userId !== undefined && Boolean(project?.accountId) },
  );
  return userId === undefined ? undefined : members?.find((m) => m.userId === userId)?.name;
}

function ChannelLink({
  channel,
  provider,
  className,
}: {
  channel: TaskChannelView;
  provider: string;
  className?: string;
}) {
  const content = (
    <>
      <ChannelProviderIcon provider={provider} className="size-3 shrink-0" />
      <span className="min-w-0 truncate">{channel.label}</span>
    </>
  );
  if (!channel.url)
    return (
      <span className={cn("inline-flex min-w-0 items-center gap-1", className)}>{content}</span>
    );
  return (
    <a
      href={channel.url}
      target="_blank"
      rel="noopener noreferrer"
      className={cn(
        "inline-flex min-w-0 items-center gap-1 transition-colors hover:text-t1",
        className,
      )}
      onClick={(event) => {
        event.stopPropagation();
      }}
    >
      {content}
      <ExternalLink className="size-3 shrink-0 opacity-70" aria-hidden />
    </a>
  );
}

function OpenInProvider({
  channel,
  provider,
}: {
  channel: TaskChannelView | null;
  provider: string;
}) {
  if (!channel?.url) return null;
  return (
    <a
      href={channel.url}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex w-fit items-center gap-1 text-13 text-t3 transition-colors hover:text-t1"
    >
      Open in {providerDisplayName(provider)}
      <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

// ── A person writing in ─────────────────────────────────────────────────

export function ChannelMessageRow({
  ev,
  ...context
}: { ev: ChannelMessageEvent } & MarkdownContext) {
  const channel = useTaskChannel(context.taskId, ev.integration?.channel);
  return (
    <ChannelSlackNames
      ev={ev}
      channel={channel}
      projectId={context.projectId}
      taskId={context.taskId}
    >
      <ChannelMessageLine ev={ev} channel={channel} {...context} />
    </ChannelSlackNames>
  );
}

function ChannelMessageLine({
  ev,
  channel,
  ...context
}: { ev: ChannelMessageEvent; channel: TaskChannelView | null } & MarkdownContext) {
  const [expanded, setExpanded] = useTranscriptDisclosure(`channel-message:${ev.id}`);
  const integration = ev.integration;
  const provider = integration?.provider ?? "";
  const author = integration?.author;
  const memberName = useMemberName(
    context.projectId,
    author?.kind === "member" ? author.userId : undefined,
  );
  const { names, register } = useSlackUserNames();
  const slackAuthorId =
    provider === "slack" && author?.kind === "external" ? author.providerUserId : undefined;
  useEffect(() => {
    if (slackAuthorId) register([slackAuthorId]);
  }, [slackAuthorId, register]);
  const label = author
    ? integrationAuthorLabel(author, provider, {
        ...(memberName !== undefined ? { memberName } : {}),
        ...(slackAuthorId && names.has(slackAuthorId)
          ? { providerName: names.get(slackAuthorId) }
          : {}),
      })
    : { name: "Integration message" };
  const body = useSlackMentionMarkdown(ev.body);
  const preview = useMemo(
    () => applySlackMentionNames(firstTextLine(ev.body), names),
    [ev.body, names],
  );

  const row = (
    // Capped like the event rail stack below, for the same reason.
    <div className="chat-meta-stack max-w-[min(36rem,100cqi)]" data-testid="channel-message">
      <TranscriptMetaRow
        icon={<ChannelProviderIcon provider={provider} className="size-3" />}
        label={
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <span className="min-w-0 truncate">{label.name}</span>
            {label.id ? (
              <span className="shrink-0 font-mono text-12 text-t3">{label.id}</span>
            ) : null}
          </span>
        }
        detail={
          <span className="flex min-w-0 items-center gap-1">
            {/* Both parts give way on a narrow column, the preview first: who
                and where say what the row is, the preview is a taste of it. */}
            {channel ? <span className="min-w-0 truncate">in {channel.label}</span> : null}
            {!expanded && preview ? (
              <span className="min-w-0 flex-[1_1_0%] truncate">· {preview}</span>
            ) : null}
          </span>
        }
        expanded={expanded}
        expandable
        onClick={() => {
          setExpanded((open) => !open);
        }}
        ariaLabel={`${expanded ? "Collapse" : "Expand"} message from ${label.name}`}
        align="right"
      />
      {expanded ? (
        <div className="chat-meta-expanded-content ml-auto flex w-full max-w-[36rem] min-w-0 flex-col gap-1.5 border-l border-line pl-3 text-left whitespace-normal">
          <div className="min-w-0 text-15 leading-[24px] text-t1">
            <MarkdownView
              value={body}
              projectId={context.projectId}
              taskId={context.taskId}
              repoUrl={context.repoUrl}
              defaultBranch={context.defaultBranch}
            />
          </div>
          <OpenInProvider channel={channel} provider={provider} />
          {ev.deliveryFailure === undefined ? (
            <DeliveredText id={ev.id} text={ev.deliveredText} {...context} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
  return ev.deliveryFailure !== undefined ? (
    <div className="ml-auto w-fit max-w-full">
      <DeliveryFailureFrame message={ev.deliveryFailure}>{row}</DeliveryFailureFrame>
    </div>
  ) : (
    row
  );
}

// ── A machine event ─────────────────────────────────────────────────────

export function ChannelEventRow({ ev, ...context }: { ev: ChannelEventEvent } & MarkdownContext) {
  const channel = useTaskChannel(context.taskId, ev.integration.channel);
  return (
    <ChannelSlackNames
      ev={ev}
      channel={channel}
      projectId={context.projectId}
      taskId={context.taskId}
    >
      <ChannelEventLine ev={ev} channel={channel} {...context} />
    </ChannelSlackNames>
  );
}

function ChannelEventLine({
  ev,
  channel,
  ...context
}: { ev: ChannelEventEvent; channel: TaskChannelView | null } & MarkdownContext) {
  const verbose = useChatVerbose();
  const [disclosed, setExpanded] = useTranscriptDisclosure(`channel-event:${ev.id}`);
  // Concise keeps an event to its line: the event's full text is the kind of
  // detail verbose exists for.
  const expanded = verbose && disclosed;
  const { provider, eventType } = ev.integration;
  const label = channelEventLabel(provider);
  const body = useSlackMentionMarkdown(ev.body);
  const preview = firstTextLine(ev.body);
  const where = channel?.label ?? eventType;

  const row = (
    // Capped so a long detail truncates on the rail instead of stretching the
    // row back across the column to the left edge. `cqi`, not `%`: a suppressed
    // row sits in a fit-content frame, whose intrinsic width ignores a
    // percentage cap and would take the preview's full length.
    <div className="chat-meta-stack max-w-[min(36rem,100cqi)]" data-testid="channel-event">
      <TranscriptMetaRow
        icon={<ChannelProviderIcon provider={provider} className="size-3" />}
        label={label}
        detail={
          <span className="flex min-w-0 items-center gap-1">
            <span className="min-w-0 truncate">· {where}</span>
            {!expanded && preview ? (
              <span className="min-w-0 flex-[1_1_0%] truncate">· {preview}</span>
            ) : null}
          </span>
        }
        align="right"
        {...(verbose
          ? {
              expanded,
              expandable: true,
              onClick: () => {
                setExpanded((open) => !open);
              },
              ariaLabel: `${expanded ? "Collapse" : "Expand"} ${label} event`,
            }
          : {})}
      />
      {expanded ? (
        <div className="chat-meta-expanded-content ml-auto flex w-full max-w-[36rem] min-w-0 flex-col gap-1.5 border-l border-line pl-3 text-left whitespace-normal">
          <MarkdownView
            value={body}
            projectId={context.projectId}
            taskId={context.taskId}
            repoUrl={context.repoUrl}
            defaultBranch={context.defaultBranch}
          />
          <OpenInProvider channel={channel} provider={provider} />
          {ev.deliveryFailure === undefined ? (
            <DeliveredText id={ev.id} text={ev.deliveredText} {...context} />
          ) : null}
        </div>
      ) : null}
    </div>
  );
  return ev.deliveryFailure !== undefined ? (
    <div className="ml-auto w-fit max-w-full">
      <DeliveryFailureFrame message={ev.deliveryFailure}>{row}</DeliveryFailureFrame>
    </div>
  ) : (
    row
  );
}

// ── An agent's post ─────────────────────────────────────────────────────

export function ChannelPostRow({
  ev,
  actorName,
  ...context
}: { ev: ChannelPostEvent; actorName?: string } & MarkdownContext) {
  const post = ev.channelPost;
  const channel = useTaskChannel(context.taskId, {
    id: post.channelId,
    provider: post.provider,
    kind: post.kind,
  });
  const failed = ev.deliveryFailure !== undefined;
  return (
    <div className="flex min-w-0 flex-col gap-1.5" data-testid="channel-post">
      <TranscriptSentence actor={actorName}>
        <span className="shrink-0">{channelPostVerb(post.provider)}</span>
        {channel ? <ChannelLink channel={channel} provider={post.provider} /> : null}
      </TranscriptSentence>
      <div
        className={cn("channel-post-card", failed && "is-error")}
        data-delivery-failed={failed ? "true" : undefined}
      >
        <TranscriptProseRow
          stateKey={`channel-post:${ev.id}`}
          body={post.text}
          footer={
            post.fileCount > 0 ? (
              <span className="text-13 text-t3">
                +{post.fileCount} {post.fileCount === 1 ? "file" : "files"}
              </span>
            ) : undefined
          }
          {...context}
        />
      </div>
      {ev.deliveryFailure !== undefined ? (
        <DeliveryFailureLine message={ev.deliveryFailure} />
      ) : null}
    </div>
  );
}
