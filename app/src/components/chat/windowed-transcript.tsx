"use client";

import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import {
  repairRowSizes,
  TranscriptRowState,
  type TranscriptWindowItem,
} from "@/lib/chat-transcript-window";
import { TranscriptRowScope } from "@/contexts/transcript-row-state";

export interface TranscriptWindowHandle {
  jump: (id: string) => void;
  offset: (id: string) => number | undefined;
  cancel: () => void;
  resetPadding: () => void;
  anchor: (id: string) => void;
}

export function WindowedTranscript({
  items,
  renderItem,
  viewportOf,
  following,
  autoScroll,
  ref,
}: {
  items: readonly TranscriptWindowItem[];
  renderItem: (index: number) => ReactNode;
  viewportOf: () => HTMLElement | null;
  following: RefObject<boolean>;
  autoScroll: boolean;
  ref: Ref<TranscriptWindowHandle>;
}) {
  "use no memo";
  const container = useRef<HTMLDivElement>(null);
  const [store] = useState(() => new TranscriptRowState());
  const leases = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const [interaction, refreshInteraction] = useReducer((n: number) => n + 1, 0);
  const [margin, setMargin] = useState(0);
  const [trailingSpace, setTrailingSpace] = useState(0);
  const byId = useMemo(() => new Map(items.map((item, index) => [item.eventId, index])), [items]);
  const byKey = useMemo(() => new Map(items.map((item, index) => [item.key, index])), [items]);
  const keys = useMemo(() => new Set(items.map((item) => item.key)), [items]);
  useEffect(() => {
    store.prune(keys);
  }, [keys, store]);
  const getItemKey = useCallback((index: number) => items[index]?.key ?? index, [items]);

  const rangeExtractor = useCallback(
    (range: Range) => {
      void leases;
      void interaction;
      const indexes = new Set(defaultRangeExtractor(range));
      for (const key of store.retained()) {
        const index = byKey.get(key);
        if (index !== undefined) indexes.add(index);
      }
      const root = container.current;
      if (root) {
        const active = document.activeElement?.closest<HTMLElement>("[data-transcript-index]");
        if (active && root.contains(active)) {
          const index = byKey.get(active.dataset.transcriptKey ?? "");
          if (index !== undefined) indexes.add(index);
        }
        const selection = document.getSelection();
        if (selection && !selection.isCollapsed && selection.rangeCount) {
          const selectionRange = selection.getRangeAt(0);
          // The DOM still holds the previous commit's rows, so their indexes may be stale or
          // past the end; resolve each selected row through its key against the current items.
          for (const row of root.querySelectorAll<HTMLElement>("[data-transcript-index]")) {
            if (!selectionRange.intersectsNode(row)) continue;
            const index = byKey.get(row.dataset.transcriptKey ?? "");
            if (index !== undefined) indexes.add(index);
          }
        }
      }
      return [...indexes].sort((a, b) => a - b);
      // These versions also refresh the range for active interactions.
    },
    [store, byKey, leases, interaction],
  );

  // oxlint-disable-next-line react/incompatible-library -- This component uses the virtualizer's live measurements with React Compiler memoization disabled.
  const virtual = useVirtualizer<HTMLElement, HTMLDivElement>({
    count: items.length,
    getScrollElement: viewportOf,
    estimateSize: () => 120,
    getItemKey,
    overscan: 6,
    rangeExtractor,
    initialRect: { width: 900, height: 768 },
    initialOffset: () => (autoScroll ? Math.max(0, items.length * 120 - 768) : 0),
    scrollMargin: margin,
    scrollPaddingStart: 16,
    paddingEnd: trailingSpace,
    anchorTo: "end",
    followOnAppend: false,
    useFlushSync: false,
  });
  useLayoutEffect(() => {
    virtual.shouldAdjustScrollPositionOnItemSizeChange = (item, _delta, instance) => {
      const offset = instance.scrollOffset ?? 0;
      return instance.itemSizeCache.has(item.key) ? item.end <= offset : item.start < offset;
    };
  }, [virtual]);
  const anchor = useRef<{ key: string; offset: number } | null>(null);
  const releaseAnchor = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      releaseAnchor.current?.();
    },
    [],
  );
  const pendingJump = useRef<string | null>(null);
  const jump = useCallback(
    (id: string) => {
      const index = byId.get(id);
      if (index === undefined) return;
      following.current = false;
      anchor.current = null;
      releaseAnchor.current?.();
      releaseAnchor.current = null;
      pendingJump.current = id;
      virtual.scrollToIndex(index, { align: "start", behavior: "auto" });
    },
    [byId, following, virtual],
  );

  useImperativeHandle(
    ref,
    () => ({
      jump,
      resetPadding: () => {
        setTrailingSpace(0);
      },
      offset: (id) => {
        const index = byId.get(id);
        return index === undefined ? undefined : virtual.measurementsCache[index]?.start;
      },
      cancel: () => {
        pendingJump.current = null;
        anchor.current = null;
        releaseAnchor.current?.();
        releaseAnchor.current = null;
        // Retires an in-flight jump without starting a command of its own: an offset command
        // whose target the caller scrolls away from lives on for seconds, and while it does the
        // virtualizer skips its size compensation after any write the browser clamps at zero.
        virtual.cancelScroll();
      },
      anchor: (id) => {
        const index = byId.get(id);
        const item = index === undefined ? undefined : virtual.measurementsCache[index];
        const vp = viewportOf();
        if (item && vp) {
          following.current = false;
          const element = virtual.elementsCache.get(item.key);
          if (!element) return;
          const offset = element.getBoundingClientRect().top - vp.getBoundingClientRect().top;
          releaseAnchor.current?.();
          releaseAnchor.current = store.retain(String(item.key), {});
          anchor.current = { key: String(item.key), offset };
          // Reserve enough trailing space to keep a near-tail divider at its captured position.
          setTrailingSpace(
            Math.max(
              0,
              vp.clientHeight -
                offset -
                (virtual.getTotalSize() - trailingSpace + margin - item.start),
            ),
          );
        }
      },
    }),
    [byId, following, jump, viewportOf, virtual, trailingSpace, margin, store],
  );

  useLayoutEffect(() => {
    const vp = viewportOf();
    const element = container.current;
    if (!vp || !element) return;
    const offset =
      element.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop;
    setMargin((current) => (Math.abs(current - offset) > 0.5 ? offset : current));
  }, [viewportOf, items]);

  useLayoutEffect(() => {
    const vp = viewportOf();
    if (!vp) return;
    if (autoScroll && following.current) vp.scrollTop = vp.scrollHeight;
  }, [items, byKey, virtual, margin, autoScroll, following, viewportOf]);

  useEffect(() => {
    const vp = viewportOf();
    if (!vp) return;
    // Row sizes belong to each row's own ResizeObserver; `repairRowSizes` only fills in rows
    // whose observer never reported. `virtual.measure()` here would drop every measured size
    // while rows the width change did not resize never report again, leaving them stacked at
    // the estimate.
    const repair = () => {
      repairRowSizes(virtual);
    };
    const resize = new ResizeObserver(() => {
      repair();
      const element = container.current;
      if (!element) return;
      const offset =
        element.getBoundingClientRect().top - vp.getBoundingClientRect().top + vp.scrollTop;
      setMargin((current) => (Math.abs(current - offset) > 0.5 ? offset : current));
    });
    const onVisibility = () => {
      if (document.visibilityState === "visible") repair();
    };
    window.addEventListener("resize", repair);
    document.addEventListener("visibilitychange", onVisibility);
    resize.observe(vp);
    if (container.current?.parentElement) resize.observe(container.current.parentElement);
    const refresh = () => {
      refreshInteraction();
    };
    document.addEventListener("selectionchange", refresh);
    vp.addEventListener("focusin", refresh);
    vp.addEventListener("focusout", refresh);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", repair);
      document.removeEventListener("visibilitychange", onVisibility);
      document.removeEventListener("selectionchange", refresh);
      vp.removeEventListener("focusin", refresh);
      vp.removeEventListener("focusout", refresh);
    };
  }, [viewportOf, virtual]);

  // Rows mounted mid-scroll skip mount-time measurement; settle them once scrolling stops. A
  // catch-up commit can also change a mounted row after the tab became visible, so every items
  // commit repairs too (deferred to the settle while a scroll is in flight).
  const scrolling = virtual.isScrolling;
  useEffect(() => {
    if (!scrolling) repairRowSizes(virtual);
  }, [scrolling, items, virtual]);

  const visible = virtual.getVirtualItems();
  useLayoutEffect(() => {
    const id = pendingJump.current;
    if (id) {
      const index = byId.get(id);
      const item = index === undefined ? undefined : items[index];
      if (item && virtual.elementsCache.has(item.key)) {
        anchor.current = { key: item.key, offset: 16 };
        releaseAnchor.current = store.retain(item.key, {});
        pendingJump.current = null;
      }
    }
    const saved = anchor.current;
    const vp = viewportOf();
    if (saved && vp) {
      const element = virtual.elementsCache.get(saved.key);
      if (element) {
        const offset = element.getBoundingClientRect().top - vp.getBoundingClientRect().top;
        if (Math.abs(offset - saved.offset) > 0.5)
          virtual.scrollToOffset(vp.scrollTop + offset - saved.offset);
      }
    }
  }, [visible, byId, items, virtual, viewportOf, margin, store]);

  // Rows sit in flow, spaced by the virtualizer's measurements: the first by its offset into
  // the list, each later one by its gap from the row before (0 when contiguous, the unmounted
  // span before a retained row otherwise). A row that changes size then moves its successors
  // in the same layout pass, without waiting for the virtualizer's re-render, which lands a
  // commit after its ResizeObserver reports.
  // The list is never shorter than the virtualizer's total, which also covers the unmounted
  // rows below the window. Growth past it is immediate, while a shrink waits for the
  // virtualizer's own end-anchored scroll compensation: shrinking first would let the browser
  // clamp `scrollTop` and the compensation would apply on top of it.
  // `-12px` drops the last row's `pb-3` from the list's footprint.
  let previousEnd = margin;
  return (
    <div
      ref={container}
      data-transcript-items={items.length}
      role="list"
      className="relative flex w-full shrink-0 flex-col"
      style={{
        minHeight: virtual.getTotalSize(),
        marginBottom: items.length > 0 ? -12 : 0,
        overflowAnchor: "none",
      }}
    >
      {visible.map((row) => {
        const item = items[row.index];
        if (!item) return null;
        const gap = row.start - previousEnd;
        previousEnd = row.end;
        return (
          <div
            key={row.key}
            ref={virtual.measureElement}
            data-index={row.index}
            data-transcript-index={row.index}
            data-transcript-key={item.key}
            data-transcript-size={row.size}
            role="listitem"
            aria-posinset={row.index + 1}
            aria-setsize={items.length}
            className="relative flex w-full shrink-0 flex-col pb-3"
            style={{ marginTop: gap }}
          >
            <TranscriptRowScope store={store} row={item.key}>
              {renderItem(row.index)}
            </TranscriptRowScope>
          </div>
        );
      })}
    </div>
  );
}
