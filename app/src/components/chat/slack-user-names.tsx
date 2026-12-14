"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { trpc } from "@/components/providers";
import {
  applySlackMentionNames,
  createSlackNameEpisodes,
  extractSlackMentionIds,
  hasUnnamedMention,
  mergeMentionIds,
  slackNameRefetchInterval,
  type SlackNameEpisodes,
} from "@/lib/slack-mentions";

/**
 * Slack user id → display name, for the `<@U04ABC>` mentions this transcript
 * shows.
 *
 * ## Why the rows register instead of the transcript scanning
 *
 * A row that draws a mention is the only thing that reliably knows the mention
 * is on screen. Loaded session history joins the transcript only while its
 * divider is expanded, and rows inside a collapsed cluster are not drawn, so
 * the row asks.
 *
 * It also bounds the request honestly. The set grows to
 * `SLACK_MENTION_LOOKUP_MAX` and then stops, keeping the ids registered first;
 * the server's input cap is the SAME constant, so the browser cannot build a
 * request that fails and blanks every name it had already resolved.
 *
 * ## Why not the event payload
 *
 * A name written into a persisted event payload would sit in every
 * reader's IndexedDB journal and go on naming somebody by a handle they dropped
 * months ago. Resolving here means a rename reaches rows written long before it.
 * A miss is ordinary — nobody has resolved that person yet — and renders the
 * encoded form.
 *
 * ## Why a miss asks again, a few times
 *
 * The server fills a mentioned person's name after routing commits, which is
 * usually after the row showing the mention is already drawn, and nothing
 * publishes that fill. So while an id stays unnamed the lookup re-asks on a
 * bounded schedule (`slackNameRefetchInterval`), and a row that registers an
 * id that is still unnamed starts a new episode.
 */
interface SlackUserNamesContextValue {
  names: ReadonlyMap<string, string>;
  register: (ids: readonly string[]) => void;
}

/** Exported so a test can render a row under a known map without a tRPC client. */
export const SlackUserNamesContext = createContext<SlackUserNamesContextValue>({
  names: new Map(),
  register: () => {
    // no-op default: a transcript rendered outside the provider resolves nothing
    // and every mention keeps its encoded form.
  },
});

export function useSlackUserNames(): SlackUserNamesContextValue {
  return useContext(SlackUserNamesContext);
}

/** Register visible core transcript prose and resolve names as literal Markdown text. */
export function useSlackMentionMarkdown(text: string): string {
  const { names, register } = useSlackUserNames();
  const ids = useMemo(() => extractSlackMentionIds(text), [text]);
  useEffect(() => {
    register(ids);
  }, [ids, register]);
  return useMemo(() => {
    const literalNames = new Map(
      [...names].map(([id, name]) => [
        id,
        name
          .replace(/[\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, "")
          .replace(/([\\`*_{}[\]()<>#+.!|~-])/g, "\\$1"),
      ]),
    );
    return applySlackMentionNames(text, literalNames);
  }, [text, names]);
}

/**
 * `channelId` scopes the lookup to one attached Slack channel's installation:
 * a message that arrived on a Slack thread of a task that did not start in
 * Slack names its people through that thread's workspace, not the task's
 * origin. `enabled: false` withholds every name, including any the query
 * cache still holds: the caller turns it off when the channel leaves the
 * viewer's roster, and an answer authorized by that roster must not outlive it.
 */
export function SlackUserNamesProvider({
  projectId,
  taskId,
  channelId,
  enabled = true,
  children,
}: {
  projectId: string;
  taskId?: string;
  channelId?: string;
  enabled?: boolean;
  children?: ReactNode;
}) {
  const queryClient = useQueryClient();
  const [requested, setRequested] = useState<string[]>([]);
  // Read and written only from callbacks (the observer's interval, `register`).
  const episodesRef = useRef<SlackNameEpisodes | null>(null);
  const episodes = useCallback(() => (episodesRef.current ??= createSlackNameEpisodes()), []);
  // A restart has to reach the observer, which re-reads its interval on render.
  const [, setRestarts] = useState(0);
  const requestedRef = useRef<readonly string[]>(requested);
  useEffect(() => {
    requestedRef.current = requested;
  }, [requested]);

  // Stable for the task: rows register from effects, and a changing callback
  // would re-run every row's effect on each lookup.
  const register = useCallback(
    (ids: readonly string[]) => {
      if (ids.length === 0) return;
      setRequested((prev) => mergeMentionIds(prev, ids));
      const asked = requestedRef.current;
      const state = queryClient.getQueryState<Record<string, string>>(
        getQueryKey(
          trpc.task.slackMentionNames,
          { projectId, taskId: taskId ?? "", ids: [...asked], ...(channelId ? { channelId } : {}) },
          "query",
        ),
      );
      if (
        state &&
        hasUnnamedMention(
          ids.filter((id) => asked.includes(id)),
          state.data,
        )
      ) {
        episodes().restart(asked, state.dataUpdateCount);
        setRestarts((n) => n + 1);
      }
    },
    [queryClient, projectId, taskId, channelId, episodes],
  );

  const { data } = trpc.task.slackMentionNames.useQuery(
    { projectId, taskId: taskId ?? "", ids: requested, ...(channelId ? { channelId } : {}) },
    {
      enabled: enabled && Boolean(taskId) && requested.length > 0,
      refetchInterval: (query) =>
        slackNameRefetchInterval(
          requested,
          query.state,
          episodes().start(requested, query.state.dataUpdateCount),
        ),
    },
  );

  const names = useMemo(() => new Map(enabled ? Object.entries(data ?? {}) : []), [data, enabled]);
  const value = useMemo(() => ({ names, register }), [names, register]);

  return <SlackUserNamesContext.Provider value={value}>{children}</SlackUserNamesContext.Provider>;
}
