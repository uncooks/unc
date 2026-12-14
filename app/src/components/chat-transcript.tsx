"use client";

import { errorDetail } from "@/lib/error-text";
import {
  pendingTranscriptCommands,
  questionRowKey,
  withPendingTranscriptCommands,
  withQuestionSubmissions,
} from "@/lib/question-submission";

import type { ChatRetryKind } from "@/lib/chat-retry-overlay";

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { transcriptWindowItems, type MessageFocusRequest } from "@/lib/chat-transcript-window";
import {
  WindowedTranscript,
  type TranscriptWindowHandle,
} from "@/components/chat/windowed-transcript";
import {
  emptySessionHistory,
  historyForScope,
  mergeSessionHistory,
  projectSessionHistory,
  withSessionExpanded,
  withSessionLoaded,
  withSessionLoadFailed,
  withSessionLoading,
  type LoadPreviousSession,
  type SessionHistoryState,
} from "@/lib/chat-transcript-history";

import type { CommandOverlayEntry } from "@/lib/command-contract";
import { LocalCommandRows } from "@/components/local-command-rows";
import { cn } from "@/lib/utils";
import { useChatVerbose } from "@/components/chat-verbose";
import type { GitProvider } from "@/server/db/schema";
import { mergeConsecutiveDeltas, type ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import {
  dedupeTaskOutcomeToolCalls,
  firstEventOfDisplayItem,
  groupTranscriptDisplayItems,
  withoutPendingMergeActs,
} from "@/lib/chat-transcript-groups";
import { useTaskResultView } from "@/hooks/use-task-result-view";

export type {
  SubagentTranscriptEvent,
  ValidationTranscriptEvent,
} from "@/components/chat/transcript-event-types";
import {
  humanBubbleAuthorId,
  opensWithSentence,
  rendersProse,
  type SubagentTranscriptEvent,
  type ValidationTranscriptEvent,
} from "@/components/chat/transcript-event-types";

// Re-exported so importers and tests keep one entry point while the rows
// themselves live in `components/chat/*`.
export { DirectedMessageRow } from "@/components/chat/directed-message-row";
export { TaskStatusTranscriptRow } from "@/components/chat/task-status-row";
import { TranscriptMinimap, transcriptMarks } from "@/components/chat/transcript-minimap";
import { MARK_ATTR } from "@/components/minimap/use-minimap-position";
import { TranscriptScrollArea } from "@/components/chat/transcript-scroll-area";
import { UserAvatar } from "@/components/user-avatar";

import type { ValidationEffort } from "@/server/db/schema";
import type { ValidationFindingRow } from "@/server/engine/task-views";
import { trpc } from "@/components/providers";
import { senderDisplayName } from "@/components/agent-tag";
import { RoleAvatar } from "@/components/role-avatar";
import type { AgentAvatarIdentity } from "@/lib/role-avatar";
import { useViewer } from "@/contexts/viewer";
import { UncoverTitlesContext } from "@/components/uncover/uncover-transcript-row";
import { uncoverTitleIndex } from "@/lib/uncover-copy";
import { MemoryDescriptionsProvider } from "@/components/chat/memory-descriptions";
import { TranscriptTime } from "@/components/chat/transcript-time";
import { ChatTranscriptEventRow } from "@/components/chat/transcript-event-row";
import { ActivityCluster } from "@/components/chat/activity-cluster";
import { SessionDivider, getScrollViewport } from "@/components/chat/session-divider";
import { SlackUserNamesProvider } from "@/components/chat/slack-user-names";
import { useRegisterChatScroller, type ChatScroller } from "@/contexts/chat-scroll";
import { SystemInputGroup } from "@/components/chat/system-input-rows";

declare global {
  interface Window {
    __uncInteractionPerf?: {
      chatTranscriptRenders: number;
    };
  }
}

/** Within this many px of the end still reads as "at the bottom". */
const BOTTOM_SLACK = 80;

/** Gap left above a jump target that lands at the top edge. */
const JUMP_TOP_GAP = 16;

/** How long a focused message row holds its highlight before fading out. */
const FOCUS_FLASH_MS = 1800;

function recordInteractionProbeRender(): void {
  const probe = typeof window === "undefined" ? undefined : window.__uncInteractionPerf;
  if (probe) probe.chatTranscriptRenders += 1;
}

/**
 * Lazy memory `seq` → description lookup so memory tool-call rows can render
 * `#<id> <description>` instead of a generic "Open memory" link. Rows call
 * `register(seq)` when they mount — which only happens once their tool-call
 * group is expanded — and read the resolved description from `descriptions`.
 * Nothing is fetched until at least one seq is registered, and only viewed
 * seqs are requested. See `MemoryDescriptionsProvider`.
 */

export const ChatTranscript = memo(function ChatTranscript({
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  events,
  uncoverTitles,
  localCommands = [],
  onDiscardCommand,
  onRetryCommand,
  emptyTitle,
  emptyDescription,
  autoScroll = true,
  nativeScroll = false,
  windowed = false,
  bubbleTestIds,
  /** Pixels of padding at the bottom of the scroll content so the last messages clear a fixed composer. */
  bottomInsetPx = 0,
  /** Optional node rendered after all events (e.g. live agent status). */
  statusLine,
  /** Callback to load previous session events for a given reset event. */
  onLoadPreviousSession,
  /** Map of agentId → wire name (e.g. `test_2`) for sender labels. */
  agentRoleMap,
  /** Map of agentId → avatar identity (role face + instance ordinal). */
  agentAvatarMap,
  /** Whether to show sender labels (hide when filtering to a single agent). */
  showSender = false,
  /** The agent the transcript is filtered to, if any. Directed messages use it
   *  to render direction instead of naming both ends — see `DirectedMessageRow`. */
  filterAgentId = null,
  /** Optional header rendered at the top of the scroll content (e.g. task summary). */
  taskHeader,
  /** Called when the user clicks "Interrupt & send" on a pending user bubble. */
  executionPaused = false,
  interruptDisabled = false,
  cancelDisabled = false,
  retryDisabled = false,
  onRetry,
  onInterruptAndSend,
  /** Called when the user clicks the cancel (X) button on a pending user bubble. */
  onCancel,
  /** Called when the user clicks a subagent row to open the detail drawer. */
  onSubagentClick,
  /** Called when the user clicks a completed validation row to view findings. */
  onValidationClick,
  /** The task's validation effort dial — backs the "pass N of M" hint on
   *  validation rows; absent (manager chat) the denominator drops. */
  validationEffort,
  /** The snapshot's finding rows per validation pass — the live state (needs
   *  decision, disputed, resolved) a validation row paints beside the findings
   *  its event reported. Absent (manager chat, journal replay before the
   *  snapshot) the rows render without state chips. */
  validationFindingsById,
  /** Passes whose open findings the user may comment on or reject now, from
   *  the snapshot's `canActOnFindings`. Absent renders no owner action. */
  actionableValidationIds,
  /** The project's forge — decides `PR #n` vs `MR !n` on right-rail rows. */
  gitProvider,
  /** The backlog has caught up. The minimap waits for it: every replayed batch
   *  reflows the rows it measures, and the strip blinked through each one. */
  historyLoaded = true,
  /** A message to scroll to and highlight. Handed over only once the caller
   *  knows the message is in `events`; reported back through `onFocusSettled`. */
  focusRequest = null,
  onFocusSettled,
}: {
  projectId: string;
  /** Task ID for agent wire-name link navigation in message content. */
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  events: ChatTranscriptEvent[];
  /** Titles from task history, independent of the selected agent filter. */
  uncoverTitles?: ReadonlyMap<string, string>;
  localCommands?: readonly CommandOverlayEntry[];
  onDiscardCommand?: (commandId: string) => void;
  /** Sends a refused local chat message again. */
  onRetryCommand?: (commandId: string) => void;
  emptyTitle: string;
  emptyDescription: ReactNode;
  autoScroll?: boolean;
  /** Use the browser viewport without the Base UI scrollbar measurement tree. */
  nativeScroll?: boolean;
  windowed?: boolean;
  bubbleTestIds?: { user?: string; agent?: string };
  bottomInsetPx?: number;
  statusLine?: ReactNode;
  onLoadPreviousSession?: LoadPreviousSession;
  agentRoleMap?: Map<number, string>;
  gitProvider?: GitProvider | null;
  agentAvatarMap?: ReadonlyMap<number, AgentAvatarIdentity>;
  showSender?: boolean;
  filterAgentId?: number | null;
  taskHeader?: ReactNode;
  executionPaused?: boolean;
  interruptDisabled?: boolean;
  cancelDisabled?: boolean;
  retryDisabled?: boolean;
  onRetry?: (eventId: string, kind: ChatRetryKind) => void;
  onInterruptAndSend?: () => void;
  onCancel?: (eventId: string) => void;
  onSubagentClick?: (ev: SubagentTranscriptEvent) => void;
  onValidationClick?: (ev: ValidationTranscriptEvent) => void;
  validationEffort?: ValidationEffort;
  validationFindingsById?: ReadonlyMap<string, readonly ValidationFindingRow[]>;
  actionableValidationIds?: ReadonlySet<string>;
  historyLoaded?: boolean;
  focusRequest?: MessageFocusRequest | null;
  onFocusSettled?: (request: MessageFocusRequest, outcome: "found" | "missing") => void;
}) {
  recordInteractionProbeRender();
  const chatVerbose = useChatVerbose();

  // -- Session history ---------------------------------------------------------
  const [historyState, setHistoryState] = useState<SessionHistoryState>(() =>
    emptySessionHistory(onLoadPreviousSession),
  );
  const history = historyForScope(historyState, onLoadPreviousSession);
  const toggleHistory = useCallback(
    (resetId: string, beforeChange: () => void) => {
      const loader = onLoadPreviousSession;
      if (!loader) return;
      const entry = history.entries.get(resetId);
      if (history.expanded.has(resetId) || entry?.page) {
        beforeChange();
        setHistoryState((prev) =>
          withSessionExpanded(prev, loader, resetId, !history.expanded.has(resetId)),
        );
        return;
      }
      if (entry?.loading) return;
      setHistoryState((prev) => withSessionLoading(prev, loader, resetId));
      loader(resetId).then(
        (loaded) => {
          beforeChange();
          setHistoryState((prev) => withSessionLoaded(prev, loader, resetId, loaded));
        },
        (error) => {
          setHistoryState((prev) => withSessionLoadFailed(prev, loader, resetId));
          toast.error(`Could not load the previous session ${resetId}: ${errorDetail(error)}`);
        },
      );
    },
    [history, onLoadPreviousSession],
  );
  const historyPages = useMemo(
    () => projectSessionHistory(history.entries, chatVerbose ? "verbose" : "concise"),
    [history.entries, chatVerbose],
  );
  const { events: persistedTranscriptEvents, historyIds } = useMemo(
    () => mergeSessionHistory(events, historyPages, history.expanded),
    [events, historyPages, history.expanded],
  );

  const transcriptUncoverTitles = useMemo(() => {
    if (historyIds.size === 0) return uncoverTitles;
    const historical = persistedTranscriptEvents
      .filter((event) => historyIds.has(event.id))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    const recorded = uncoverTitleIndex(
      historical.flatMap((event) =>
        event.kind === "tool" && event.uncover ? [event.uncover] : [],
      ),
    );
    uncoverTitles?.forEach((title, ref) => recorded.set(ref, title));
    return recorded;
  }, [historyIds, persistedTranscriptEvents, uncoverTitles]);

  const windowRef = useRef<TranscriptWindowHandle>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const stuckRef = useRef(true); // start stuck to bottom
  /** `performance.now()` of the last input gesture on the scroller — see the sticky-scroll block. */
  const intentAtRef = useRef(0);
  // Server-seeded, so the name is right in the first painted frame.
  const currentUser = useViewer();
  const transcriptEvents = useMemo(
    () => withQuestionSubmissions(persistedTranscriptEvents, localCommands),
    [persistedTranscriptEvents, localCommands],
  );
  const remainingLocalCommands = useMemo(
    () => pendingTranscriptCommands(persistedTranscriptEvents, localCommands),
    [persistedTranscriptEvents, localCommands],
  );
  const retryCommandsByEventId = useMemo(() => {
    const retries = new Map<string, CommandOverlayEntry>();
    for (const entry of localCommands) {
      if (
        (entry.kind === "retryChatDelivery" || entry.kind === "retryChatRouting") &&
        typeof entry.payload.eventId === "string"
      )
        retries.set(entry.payload.eventId, entry);
    }
    return retries;
  }, [localCommands]);
  const currentUserName = currentUser?.name.trim() ?? "You";

  // Distinct AUTHORS of the human turns in this transcript. A person's answer to
  // `ask_user` counts: it is their turn, it wears their bubble, and leaving it
  // out of this set is what let a teammate's answer render with no face on a
  // task where they wrote nothing else.
  const authorIds = useMemo(() => {
    const ids = new Set<string>();
    for (const ev of transcriptEvents) {
      if (ev.kind === "user") ids.add(ev.userId);
      else {
        const authorId = humanBubbleAuthorId(ev);
        if (authorId) ids.add(authorId);
      }
    }
    return ids;
  }, [transcriptEvents]);
  const showUserAvatar =
    authorIds.size > 0 &&
    currentUser != null &&
    !(authorIds.size === 1 && authorIds.has(currentUser.id));
  const needsMemberDirectory = showUserAvatar;

  const { data: project } = trpc.project.get.useQuery(
    { id: projectId },
    { enabled: needsMemberDirectory },
  );
  const { data: members } = trpc.member.list.useQuery(
    { accountId: project?.accountId ?? "" },
    { enabled: needsMemberDirectory && Boolean(project?.accountId) },
  );
  const authorById = useMemo(() => {
    const map = new Map<string, { name: string; image: string | null }>();
    for (const m of members ?? []) map.set(m.userId, { name: m.name, image: m.image });
    return map;
  }, [members]);

  const resultView = useTaskResultView(projectId, taskId);
  const unknownMergeKey = [resultView?.currentResult, resultView?.winningAcceptedResult]
    .flatMap((result) =>
      result?.mergeIssue?.kind === "unresolved" ? [result.mergeIssue.commandId] : [],
    )
    .join(" ");
  const sorted = useMemo(
    // Sort first (so consecutive deltas are chronologically adjacent), then
    // fold runs of same-(agentId, responseId) deltas into one bubble. See
    // `mergeConsecutiveDeltas`'s docs.
    () =>
      dedupeTaskOutcomeToolCalls(
        mergeConsecutiveDeltas(
          withoutPendingMergeActs(
            [...transcriptEvents].sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
            new Set(unknownMergeKey ? unknownMergeKey.split(" ") : []),
          ),
        ),
      ),
    [transcriptEvents, unknownMergeKey],
  );

  /** Group consecutive tool calls / system inputs / MCP calls from the same agent into collapsed runs. */
  // Clustering exists to hide machine-facing noise behind a disclosure row.
  // Concise mode has already dropped that noise server-side, so an
  // "N events · tool call ×4" row there would collapse rows a reader wanted.
  const displayItems = useMemo(
    () =>
      withPendingTranscriptCommands(
        groupTranscriptDisplayItems(sorted, { cluster: chatVerbose }),
        remainingLocalCommands,
      ),
    [sorted, chatVerbose, remainingLocalCommands],
  );

  const windowItems = useMemo(
    () => transcriptWindowItems(sorted, displayItems),
    [sorted, displayItems],
  );

  // -- Sticky scroll -----------------------------------------------------------
  // The transcript stays pinned to the newest row until the READER moves it.
  //
  // A drop in `scrollTop` alone cannot tell a finger from the browser clamping
  // `scrollTop` when the content SHRINKS, and this content shrinks constantly
  // while the backlog replays — `clusterPassiveActivity` folds a run of passive
  // rows into one the moment its second member lands, `mergeConsecutiveDeltas`
  // folds streaming deltas into a single bubble, `dedupeTaskOutcomeToolCalls`
  // drops a row when its paired artifact arrives — and when an answered
  // question or a used attention action leaves the status line.
  //
  // So stickiness only changes on a scroll that FOLLOWS an input gesture. Touch
  // momentum keeps firing scroll events long after `touchend`, so each scroll
  // inside a user-driven chain refreshes the window. Programmatic scrolls and
  // clamps carry no gesture and are ignored; `scrollToTop`/`scrollToBottom` set
  // the flag themselves. Inside the window, the reader's direction and where
  // the scroll lands decide, never the sign of a move the reader did not make:
  // the virtualizer's own corrections and clamps from a shrink the click
  // caused land inside the same window.
  const viewportOf = useCallback((): HTMLElement | null => {
    const anchor = scrollRef.current;
    return anchor ? getScrollViewport(anchor) : null;
  }, []);

  const scrollToBottom = useCallback(
    (behavior: ScrollBehavior = "instant") => {
      windowRef.current?.cancel();
      windowRef.current?.resetPadding();
      stuckRef.current = true;
      intentAtRef.current = Number.NEGATIVE_INFINITY;
      const vp = viewportOf();
      if (vp) vp.scrollTo({ top: vp.scrollHeight, behavior: windowed ? "instant" : behavior });
    },
    [viewportOf, windowed],
  );

  const scrollToTop = useCallback(() => {
    windowRef.current?.cancel();
    windowRef.current?.resetPadding();
    stuckRef.current = false;
    const vp = viewportOf();
    if (vp) vp.scrollTo({ top: 0, behavior: windowed ? "instant" : "smooth" });
  }, [viewportOf, windowed]);

  const scrollToBottomSmooth = useCallback(() => {
    scrollToBottom("smooth");
  }, [scrollToBottom]);

  // A minimap mark lands just under the top edge. Landing within the bottom
  // slack is landing at the bottom, so the flag follows where the scroll ends up.
  const scrollToMark = useCallback(
    (id: string) => {
      if (windowed) {
        windowRef.current?.jump(id);
        return;
      }
      const vp = viewportOf();
      const el = contentRef.current?.querySelector(`[${MARK_ATTR}="${CSS.escape(id)}"]`);
      if (!vp || !el) return;
      const max = vp.scrollHeight - vp.clientHeight;
      const top =
        el.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop - 16;
      const target = Math.min(Math.max(0, top), max);
      stuckRef.current = max - target <= BOTTOM_SLACK;
      vp.scrollTo({ top: target, behavior: "smooth" });
    },
    [viewportOf, windowed],
  );

  const markOffset = useCallback((id: string) => windowRef.current?.offset(id), []);

  // -- Message focus -------------------------------------------------------------
  // Each request activation settles once: the row it names is jumped to and
  // marked, or reported missing (a message that maps to no display row).
  const [focusMark, setFocusMark] = useState<MessageFocusRequest | null>(null);
  const [focusOutcome, setFocusOutcome] = useState<{
    request: MessageFocusRequest;
    outcome: "found" | "missing";
  } | null>(null);
  if (focusRequest && focusOutcome?.request.activation !== focusRequest.activation) {
    const found = windowItems.some((item) => item.eventId === focusRequest.eventId);
    setFocusOutcome({ request: focusRequest, outcome: found ? "found" : "missing" });
    if (found) setFocusMark(focusRequest);
  }
  const settledActivationRef = useRef<number | null>(null);
  useEffect(() => {
    if (!focusOutcome || settledActivationRef.current === focusOutcome.request.activation) return;
    settledActivationRef.current = focusOutcome.request.activation;
    const { request, outcome } = focusOutcome;
    if (outcome === "found") {
      if (windowed) {
        windowRef.current?.jump(request.eventId);
      } else {
        const vp = viewportOf();
        const el = contentRef.current?.querySelector(
          `[data-event-id="${CSS.escape(request.eventId)}"]`,
        );
        if (vp && el) {
          vp.scrollTo({
            top:
              el.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop - 16,
          });
        }
      }
      stuckRef.current = false;
    }
    onFocusSettled?.(request, outcome);
  }, [focusOutcome, windowed, viewportOf, onFocusSettled]);
  // Flashes the marked row once per activation, including a repeat request on
  // the same row, whenever its (virtualized) element mounts.
  const flashedActivationRef = useRef<number | null>(null);
  const focusRowRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el || !focusMark || flashedActivationRef.current === focusMark.activation) return;
      flashedActivationRef.current = focusMark.activation;
      if (typeof el.animate !== "function") return;
      const sel = getComputedStyle(el).getPropertyValue("--sel").trim() || "rgba(0, 0, 0, 0.07)";
      el.animate([{ backgroundColor: sel }, { backgroundColor: sel, offset: 0.4 }, {}], {
        duration: FOCUS_FLASH_MS,
        easing: "ease-out",
      });
    },
    [focusMark],
  );

  const marks = useMemo(() => transcriptMarks(sorted), [sorted]);
  const markIds = useMemo(() => new Set(marks.map((mark) => mark.id)), [marks]);

  // Entering a chat lands at the bottom, always — by URL, from the sidebar, or
  // by this instance being handed a different chat (the task page remounts on
  // `key={task.id}`, the manager chat does not). The rAF pass covers the frame
  // where the journal-hydrated rows are measured before their prose settles;
  // the ResizeObserver below takes over from there.
  const scrollKey = taskId ?? projectId;
  useLayoutEffect(() => {
    stuckRef.current = true;
    intentAtRef.current = 0;
    if (!autoScroll) return;
    scrollToBottom();
    const raf = requestAnimationFrame(() => {
      if (stuckRef.current) scrollToBottom();
    });
    return () => {
      cancelAnimationFrame(raf);
    };
  }, [scrollKey, autoScroll, scrollToBottom]);

  // ResizeObservers on both the content and the viewport catch async height
  // changes (Milkdown editors expanding after commit, a phone keyboard taking
  // half the screen) and re-pin.
  useEffect(() => {
    const content = contentRef.current;
    const vp = viewportOf();
    if (!content || !vp) return;

    /** How long after a gesture a scroll event still counts as the reader's. */
    const INTENT_MS = 1200;

    let lastTop = vp.scrollTop;
    let direction = 0;
    let touchY: number | null = null;
    const markIntent = (event: Event) => {
      intentAtRef.current = performance.now();
      windowRef.current?.cancel();
      if (event instanceof WheelEvent && event.deltaY !== 0) {
        direction = Math.sign(event.deltaY);
      } else if (event instanceof KeyboardEvent) {
        if (["PageUp", "ArrowUp", "Home"].includes(event.key)) direction = -1;
        else if (["PageDown", "ArrowDown", "End"].includes(event.key)) direction = 1;
        else if (event.key === " ") direction = event.shiftKey ? -1 : 1;
      } else if (typeof TouchEvent !== "undefined" && event instanceof TouchEvent) {
        const y = event.touches[0]?.clientY;
        if (event.type === "touchstart") direction = 0;
        else if (y !== undefined && touchY !== null && y !== touchY)
          direction = Math.sign(touchY - y);
        touchY = y ?? null;
      } else if (event.type === "pointerdown") {
        direction = 0;
      }
      if (direction < 0) stuckRef.current = false;
    };
    const onScroll = () => {
      const top = vp.scrollTop;
      const delta = top - lastTop;
      lastTop = top;
      const now = performance.now();
      if (now - intentAtRef.current > INTENT_MS) return;
      intentAtRef.current = now;
      const fromBottom = vp.scrollHeight - vp.clientHeight - top;
      // Upward intent releases at once, inside the bottom slack too. A reader
      // heading down lands within the slack to follow again, whatever the sign
      // of the virtualizer corrections written under the gesture. Without a
      // direction (a click, a scrollbar drag) an upward move keeps following
      // only when it lands exactly on the bottom: a browser clamp always does,
      // a drag away from the tail never does.
      if (direction < 0) stuckRef.current = false;
      else if (direction > 0 || delta > 0) stuckRef.current = fromBottom <= BOTTOM_SLACK;
      else if (delta < 0) stuckRef.current = stuckRef.current && fromBottom <= 1;
    };

    // Listened for on the ScrollArea ROOT, not the viewport: base-ui renders
    // the scrollbar as a SIBLING of the viewport, so a scrollbar drag would
    // otherwise arrive as a gesture-less scroll and never unstick.
    // `pointerdown` is that drag, `keydown` is PageDown/arrows with the
    // transcript focused. Wheel and touch are the two that matter in practice.
    const gestureTarget = vp.parentElement ?? vp;
    const gestures = ["wheel", "touchstart", "touchmove", "pointerdown", "keydown"] as const;
    for (const type of gestures)
      gestureTarget.addEventListener(type, markIntent, { passive: true });
    vp.addEventListener("scroll", onScroll, { passive: true });

    const ro = new ResizeObserver(() => {
      if (!autoScroll || !stuckRef.current) return;
      scrollToBottom();
    });
    ro.observe(content);
    ro.observe(vp);

    return () => {
      for (const type of gestures) gestureTarget.removeEventListener(type, markIntent);
      vp.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [autoScroll, viewportOf, scrollToBottom]);

  // The app chrome's handle on this transcript — the mobile top bar taps it.
  const scroller = useMemo<ChatScroller>(
    () => ({
      toggleTopBottom: () => {
        const vp = viewportOf();
        if (!vp) return;
        if (vp.scrollTop > 8) scrollToTop();
        else scrollToBottom("smooth");
      },
      // Fit is judged on `el`'s own offset; the top gap applies only when the
      // tail overflows. The press that asked for this opened a gesture window,
      // and this scroll must not read as the reader's: landing near the end
      // inside that window would stick the transcript again.
      revealFrom: (el) => {
        const vp = viewportOf();
        if (!vp?.contains(el)) return;
        const offset =
          el.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop;
        const max = vp.scrollHeight - vp.clientHeight;
        if (offset >= max - 1) {
          scrollToBottom();
          return;
        }
        windowRef.current?.cancel();
        stuckRef.current = false;
        intentAtRef.current = Number.NEGATIVE_INFINITY;
        vp.scrollTo({ top: Math.max(0, offset - JUMP_TOP_GAP), behavior: "instant" });
      },
    }),
    [viewportOf, scrollToTop, scrollToBottom],
  );
  useRegisterChatScroller(scroller);

  // Touch has no hover, so the row's control gutter is revealed by TAPPING the
  // row: `data-acts` marks the anchor under the finger and every anchor above
  // it, which is what a hover would have matched. `@media (hover: none)` in
  // `.chat-row-anchor[data-acts]` decides whether that means anything, so this
  // is deliberately NOT gated on `matchMedia` — the attribute is inert on a
  // pointer, and gating it would go stale the moment a mouse is plugged in.
  //
  // Written to the DOM rather than held in React state: a transcript is a long
  // list, and re-rendering all of it to light up two 24px controls is a cost
  // the tap does not justify.
  //
  // On `document`, so a tap anywhere else puts the gutter away again.
  useEffect(() => {
    const marked = new Set<Element>();
    const onClick = (e: MouseEvent) => {
      const target = e.target instanceof Element ? e.target : null;
      // A tap ON the gutter is that control's own action. Clearing here would
      // take the button out from under the finger before the click lands.
      if (target?.closest(".chat-row-time, .chat-row-act")) return;
      for (const el of marked) el.removeAttribute("data-acts");
      marked.clear();
      for (
        let el = target?.closest(".chat-row-anchor") ?? null;
        el != null;
        el = el.parentElement?.closest(".chat-row-anchor") ?? null
      ) {
        el.setAttribute("data-acts", "");
        marked.add(el);
      }
    };
    document.addEventListener("click", onClick);
    return () => {
      document.removeEventListener("click", onClick);
    };
  }, []);

  const renderItem = (di: number): ReactNode => {
    const item = displayItems[di];
    if (!item) return null;

    // Resolve effective agentId for the first event of this display item
    const firstEv = firstEventOfDisplayItem(item);
    if (!firstEv) return null;
    const metadata = windowItems[di];
    if (!metadata) return null;
    const { effectiveAgentId, prevEffectiveAgentId, previousAt } = metadata;

    const isGroupStart =
      showSender &&
      agentRoleMap &&
      effectiveAgentId != null &&
      firstEv.kind !== "reset" &&
      firstEv.kind !== "user" &&
      effectiveAgentId !== prevEffectiveAgentId;

    const senderName = isGroupStart
      ? (agentRoleMap.get(effectiveAgentId) ?? `#${String(effectiveAgentId)}`)
      : undefined;
    const senderAvatar = isGroupStart ? agentAvatarMap?.get(effectiveAgentId) : undefined;

    // Sentence-led rows carry the sender name in their sentence and keep the run avatar.
    const actorName =
      senderName != null && opensWithSentence(firstEv) ? senderDisplayName(senderName) : undefined;

    // Human bubble timestamps sit below their author's avatar in the shared gutter.
    const bubbleAuthorId = humanBubbleAuthorId(firstEv);
    const timeBelowAvatar = showUserAvatar && (firstEv.kind === "user" || bubbleAuthorId != null);

    // The row above, for the gap the timestamp chip states. Display
    // items are chronological, so the previous one IS the row above —
    // including a session divider, which is an event like any other.
    // Persisted turns receive timestamp chips; pending turns reserve that edge for actions.
    const showTime =
      !(firstEv.kind === "user" && firstEv.pending) &&
      !(firstEv.kind === "directed" && firstEv.pendingCommand);

    const frame = (content: ReactNode, compact = false) => (
      <div
        key={questionRowKey(firstEv)}
        ref={focusMark?.eventId === firstEv.id ? focusRowRef : undefined}
        // `MARK_ATTR`: the minimap's handle on a turn or key point.
        data-mark-id={markIds.has(firstEv.id) ? firstEv.id : undefined}
        data-event-id={firstEv.id}
        // The landed message focus request; changes on every activation.
        data-focus-activation={
          focusMark?.eventId === firstEv.id ? String(focusMark.activation) : undefined
        }
        className={cn(
          // `chat-row` is the transcript's row handle — specs count
          // them, and it marks where one event's box begins.
          "chat-row relative grid items-start gap-x-2",
          historyIds.has(firstEv.id) && "opacity-60",
          compact && (senderName ? "-mb-[7px]" : "-my-[7px]"),
          // The sender track is exactly the avatar: the instance badge
          // overhangs to the LEFT, into the scroll container's
          // padding, so it needs no track width of its own and the
          // message column never shifts.
          showSender
            ? showUserAvatar
              ? "grid-cols-[1.75rem_minmax(0,1fr)_1.75rem]"
              : "grid-cols-[1.75rem_minmax(0,1fr)]"
            : showUserAvatar
              ? "grid-cols-[minmax(0,1fr)_1.75rem]"
              : "grid-cols-[minmax(0,1fr)]",
        )}
      >
        {showSender ? (
          /* Named, because the gutter has to follow the row's
                           first LINE and a row whose content is a bordered
                           card insets that line — see `.chat-row-sender`. */
          <div className="chat-row-sender flex items-start">
            {senderName && senderAvatar ? (
              <RoleAvatar
                roleId={senderAvatar.roleId}
                avatarVariant={senderAvatar.avatarVariant}
                avatarImage={senderAvatar.avatarImage}
                name={senderDisplayName(senderName)}
                ordinal={senderAvatar.showOrdinal ? senderAvatar.instanceIndex : undefined}
              />
            ) : null}
          </div>
        ) : null}
        <div className="chat-row-anchor min-w-0">
          {/* Timestamp chips follow the message column's trailing edge. */}
          {showTime ? (
            <TranscriptTime
              createdAt={firstEv.createdAt}
              previousAt={previousAt}
              className={timeBelowAvatar ? "is-below-avatar" : undefined}
            />
          ) : null}
          {/* Gated on the NAME alone — never on an avatar or colour
                        lookup beside it, which ties the header's text to
                        whether some other map still has an entry.

                        Suppressed when the row's own sentence has taken the
                        name as its subject; see `actorName`. */}
          {senderName && !actorName ? (
            <div className="mb-1 truncate font-sans text-xs font-semibold text-t1">
              {senderDisplayName(senderName)}
            </div>
          ) : null}
          {content}
        </div>
        {showUserAvatar ? (
          <div
            className={cn(
              (firstEv.kind === "user" || bubbleAuthorId != null) && "flex h-9 items-center",
            )}
          >
            {firstEv.kind === "user" || bubbleAuthorId != null
              ? (() => {
                  // Attribute to the event's AUTHOR. Falling back to
                  // the session user here would put your own face on
                  // a teammate's message, which is exactly the case
                  // this column exists for.
                  const userId = firstEv.kind === "user" ? firstEv.userId : (bubbleAuthorId ?? "");
                  const author = authorById.get(userId);
                  // `currentUser` may be null: a Slack-origin row
                  // keeps the column open regardless of the viewer.
                  const me = userId === currentUser.id ? currentUser : null;
                  return (
                    <UserAvatar
                      name={author?.name.trim() ?? (me ? currentUserName : "Unknown")}
                      image={author?.image ?? me?.image ?? null}
                    />
                  );
                })()
              : null}
          </div>
        ) : null}
      </div>
    );

    if (item.type === "local-command") {
      if (!onDiscardCommand) return null;
      return frame(
        <LocalCommandRows
          entries={[item.entry]}
          onDiscard={onDiscardCommand}
          onRetry={onRetryCommand}
          testId={bubbleTestIds?.user}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />,
      );
    }

    if (item.type === "activity-group") {
      return frame(
        <ActivityCluster
          agentRoleMap={agentRoleMap}
          agentAvatarMap={agentAvatarMap}
          items={item.items}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />,
        true,
      );
    }

    if (item.type === "system-group") {
      const firstSystemEvent = item.events[0];
      if (!firstSystemEvent) return null;
      return frame(
        <SystemInputGroup
          events={item.events}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />,
        true,
      );
    }

    const ev = item.ev;
    if (ev.kind === "reset") {
      const resetId = ev.id;
      return (
        <div key={resetId} className={cn(historyIds.has(resetId) && "opacity-60")}>
          <SessionDivider
            captureAnchor={
              windowed
                ? () => {
                    intentAtRef.current = Number.NEGATIVE_INFINITY;
                    windowRef.current?.anchor(resetId);
                  }
                : undefined
            }
            expanded={history.expanded.has(resetId)}
            loading={history.entries.get(resetId)?.loading === true}
            onToggle={
              onLoadPreviousSession
                ? (beforeChange) => {
                    toggleHistory(resetId, beforeChange);
                  }
                : undefined
            }
          />
        </div>
      );
    }
    return frame(
      <ChatTranscriptEventRow
        ev={ev}
        projectId={projectId}
        taskId={taskId}
        repoUrl={repoUrl}
        defaultBranch={defaultBranch}
        bubbleTestIds={bubbleTestIds}
        executionPaused={executionPaused}
        interruptDisabled={interruptDisabled}
        cancelDisabled={cancelDisabled}
        onInterruptAndSend={
          ev.kind === "user" && ev.userId === currentUser?.id ? onInterruptAndSend : undefined
        }
        onCancel={ev.kind === "user" && ev.userId === currentUser?.id ? onCancel : undefined}
        onRetry={ev.kind === "user" && ev.userId === currentUser?.id ? onRetry : undefined}
        retryDisabled={retryDisabled}
        retryCommand={ev.kind === "user" ? retryCommandsByEventId.get(ev.id) : undefined}
        onDiscardCommand={onDiscardCommand}
        onSubagentClick={onSubagentClick}
        onValidationClick={onValidationClick}
        validationEffort={validationEffort}
        liveFindings={
          ev.kind === "validation" ? validationFindingsById?.get(ev.validationId) : undefined
        }
        canActOnFindings={
          ev.kind === "validation" && actionableValidationIds?.has(ev.validationId) === true
        }
        agentRoleMap={agentRoleMap}
        agentAvatarMap={agentAvatarMap}
        filterAgentId={filterAgentId}
        gitProvider={gitProvider}
        actorName={actorName}
        followedByEvents={di < displayItems.length - 1}
      />,
      !rendersProse(ev),
    );
  };

  const content = (
    <MemoryDescriptionsProvider projectId={projectId}>
      {/* Above every row, loaded session history included: each Slack row
        registers the mention ids it draws. */}
      <SlackUserNamesProvider projectId={projectId} taskId={taskId}>
        <div className="text-t3 flex min-h-0 flex-1 flex-col overflow-hidden">
          {/* `@container/transcript`: the minimap only shows when the pane has
            room for it beside the centred `max-w-4xl` column on both sides
            (56rem + 2 × 2.5rem), which also keeps it off phones. */}
          <div className="@container/transcript relative h-0 min-h-0 flex-1 overflow-hidden">
            {historyLoaded ? (
              <TranscriptMinimap
                marks={marks}
                markOffset={windowed ? markOffset : undefined}
                viewportOf={viewportOf}
                contentRef={contentRef}
                onJumpMark={scrollToMark}
                onJumpTop={scrollToTop}
                onJumpBottom={scrollToBottomSmooth}
                className="absolute top-1/2 left-4 z-10 hidden -translate-y-1/2 @min-[61rem]/transcript:flex"
              />
            ) : null}
            <TranscriptScrollArea native={nativeScroll} className="h-full">
              <div
                ref={contentRef}
                // Sets chat body size for everything inheriting from it: `text-15`,
                // one step above the 14px rest of the UI. `gap-3` matches the 12px
                // between paragraphs — an item boundary is an artifact of how events
                // arrived, not a break in the reading, so it gets no more space.
                // Deliberately NOT `overflow-x-clip`: a pending user message hangs
                // its Cancel/Interrupt actions OUTSIDE the bubble (`right-full
                // mr-2`, `chat-message-bubbles.tsx`), and a full-width bubble puts
                // them past this column's content box — clipping here removes them
                // from hit-testing, so the only way to retract a queued message
                // goes with them. Sideways panning is stopped one level up instead,
                // on the scroller (`.chat-transcript-scroll`), which is the box
                // that actually is the screen. What keeps the column itself from
                // needing either is that its content wraps (`overflow-wrap:
                // anywhere` on the markdown, and a scroller of its own on every
                // code block and table).
                // `@container`: metadata rows cap their label against the reading
                // column (`max-w-[60cqi]`, `transcript-meta-row.tsx`). Each row is
                // `width: fit-content`, so a percentage cap resolved against the
                // row itself and truncated labels that had room to spare. Inline-
                // size only — the column's width comes from the parent, nothing
                // inside it measures the column back.
                // Left padding: below `lg` the mobile bar's sidebar toggle draws
                // its glyph 16px from the edge, so the avatar column starts on
                // that line (`pl-4`). The instance badge overhangs the avatar by
                // 6px and still fits. Without avatars the prose keeps `pl-6`,
                // the composer's text line.
                className={cn(
                  "@container mx-auto flex min-h-full w-full max-w-4xl flex-col gap-3 text-15 pt-4 pr-12",
                  showSender ? "pl-4 lg:pl-6" : "pl-6",
                  bottomInsetPx === 0 && "pb-1",
                )}
                style={bottomInsetPx > 0 ? { paddingBottom: bottomInsetPx } : undefined}
              >
                {taskHeader}
                {sorted.length === 0 &&
                localCommands.length === 0 &&
                (emptyTitle || emptyDescription) ? (
                  <div className="flex flex-col gap-3 font-sans">
                    {/* 16/600, the app's section-header pair — `text-lg font-bold`
                  was off the token scale entirely. */}
                    {emptyTitle && <h2 className="text-16 font-semibold text-t1">{emptyTitle}</h2>}
                    {/* No type set here: the description owns its own sizing, and
                  an outer `text-xs` silently shrank anything it passed. */}
                    {emptyDescription && <div>{emptyDescription}</div>}
                  </div>
                ) : null}
                {windowed ? (
                  <WindowedTranscript
                    key={`${taskId ?? projectId}:${filterAgentId ?? "all"}:${String(chatVerbose)}`}
                    ref={windowRef}
                    items={windowItems}
                    renderItem={renderItem}
                    viewportOf={viewportOf}
                    following={stuckRef}
                    autoScroll={autoScroll}
                  />
                ) : (
                  displayItems.map((_item, index) => renderItem(index))
                )}
                {statusLine ? <div className="mt-auto">{statusLine}</div> : null}
                <div ref={scrollRef} />
              </div>
            </TranscriptScrollArea>
          </div>
        </div>
      </SlackUserNamesProvider>
    </MemoryDescriptionsProvider>
  );
  return transcriptUncoverTitles ? (
    <UncoverTitlesContext value={transcriptUncoverTitles}>{content}</UncoverTitlesContext>
  ) : (
    content
  );
});
