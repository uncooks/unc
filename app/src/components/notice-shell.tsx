"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { NoticeCard, NOTICE_WELL_TONE } from "@/components/notice-bar";
import { useNotices } from "@/contexts/notices";
import { useRemoteSurfaces } from "@/hooks/use-remote-surfaces";
import { useMounted } from "@/hooks/use-mounted";

/**
 * The notice well: a full-width band at the top of the page, exactly as tall as
 * the strip it holds.
 *
 * It DISPLACES the shell rather than floating over it. Overlaying was tried and
 * was wrong for one concrete reason — the band covered the top of the left
 * sidebar, swallowing the mode rail and the org label. Hiding navigation to show
 * a dismissible notice is not a trade worth making, so the shell shrinks by
 * `--banner-h` instead and nothing is ever obscured.
 */
export function NoticeShell({ children }: { children: React.ReactNode }) {
  const all = useNotices();
  const { surfaces } = useRemoteSurfaces({
    enabled: all.some((n) => n.kind === "webhookRegistrationFailed"),
  });
  const notices = all.filter(
    (n) =>
      n.kind !== "webhookRegistrationFailed" ||
      !surfaces ||
      (n.action?.type === "projectSettings" && !!n.action.remoteId === surfaces.remotes),
  );
  const notice = notices[0] ?? null;

  // Dismissal is server-confirmed — the card leaves when the pushed frame lands,
  // which is a round trip after the click. Without this the control would sit
  // there looking inert for that whole time. So the exit starts on click and the
  // frame just makes it permanent; if the mutation fails this clears and the
  // card comes back, which is the honest outcome.
  //
  // Stores the KEY rather than a boolean, so the flag is derived during render:
  // the next notice has a different key and is therefore not dismissing, with no
  // effect resetting state after the fact.
  const [dismissingKey, setDismissingKey] = useState<string | null>(null);
  const dismissing = dismissingKey !== null && dismissingKey === notice?.key;

  // The exit only plays when the band is actually going away. Dismissing one of
  // several would otherwise collapse the well and immediately re-expand it as
  // the next notice arrived — a bounce, for what should read as the card's
  // content simply changing. With another notice queued the swap is instant.
  const closing = dismissing && notices.length <= 1;
  const visible = notice !== null && !closing;

  // The band sizes to its CARD, measured. A fixed height cannot serve both a
  // one-line and a two-line message — pick either and the other is wrong, which
  // is how the one-line case ended up marooned in two lines' worth of colour.
  //
  // The observer watches the CARD, not the well: the well's own height is driven
  // by the result, so measuring it would feed back on itself. Keeping the height
  // on `--banner-h` (rather than letting the well size itself) is also what
  // preserves the collapse animation — an auto-height band cannot transition.
  //
  // Every write of `--banner-h` restyles the whole app (one frame of ~200ms on
  // a long transcript), so a live show must write it exactly once. Two rules
  // keep it to one:
  //  - The card is measured in a layout effect, before paint, and the result is
  //    keyed by notice. A notice nobody has measured yet holds the band at
  //    0px, which leaves the variable unchanged, until that effect runs and the
  //    re-render writes the real height in the same frame.
  //  - `--notice-bar-h` seeds only the server render and hydration, where no
  //    effect can run before first paint. A one-line card is exact; a wrapped
  //    one corrects in the hydration commit.
  // The ResizeObserver then follows later size changes, such as a viewport
  // resize that re-wraps the message.
  const cardRef = useRef<HTMLDivElement | null>(null);
  const [measured, setMeasured] = useState<{ key: string; h: number } | null>(null);
  const hydrated = useMounted();
  const noticeKey = notice?.key ?? null;
  useLayoutEffect(() => {
    const el = cardRef.current;
    if (!el || !visible || noticeKey === null) return;
    const record = (h: number) => {
      if (h <= 0) return;
      const rounded = Math.round(h);
      setMeasured((prev) =>
        prev?.key === noticeKey && prev.h === rounded ? prev : { key: noticeKey, h: rounded },
      );
    };
    record(el.getBoundingClientRect().height);
    const ro = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) return;
      // `borderBoxSize` includes the card's border, which `contentRect` omits —
      // and the border is part of what the well has to make room for. The `[0]?`
      // stays because `noUncheckedIndexedAccess` is on and the array can be
      // empty; `contentRect` is the fallback for engines that skip the former.
      record(entry.borderBoxSize[0]?.blockSize ?? entry.contentRect.height);
    });
    ro.observe(el);
    return () => {
      ro.disconnect();
    };
  }, [visible, noticeKey]);

  const cardH = measured?.key === noticeKey ? measured.h : null;
  const bannerH = !visible
    ? "0px"
    : cardH !== null
      ? `${String(cardH)}px`
      : hydrated
        ? "0px"
        : "var(--notice-bar-h)";

  // The workspace Toaster is outside this shell so it can paint above dialogs.
  // Mirror the band height onto html in the same frame for its top offset.
  useLayoutEffect(() => {
    const root = document.documentElement;
    root.style.setProperty("--banner-h", bannerH);
    return () => {
      root.style.setProperty("--banner-h", "0px");
    };
  }, [bannerH]);

  return (
    <div
      // The inline declaration is the SSR-correct one — server-rendered, so the
      // shell has the right height on first paint with no jump. It wins inside
      // the shell over the <html> mirror above, being the nearer ancestor.
      style={{ "--banner-h": bannerH } as React.CSSProperties}
      // `--banner-h` itself snaps. Each element sized by it (the well below,
      // the sidebar wrapper and fixed container in ui/sidebar.tsx, the right
      // sidebar in right-sidebar-shell.tsx) transitions its own height or
      // `top` with the same 200ms ease-out. Animating the inherited variable
      // here would recompute style for every element in the app on every
      // frame (~200ms per frame on a 1000-row transcript).
      className="flex flex-col max-lg:fixed max-lg:inset-0 lg:h-svh"
    >
      {/* Permanently mounted, and permanently a live region: a `role="status"`
          element that appears together with its text announces nothing, because
          there was no region to observe when the text arrived. */}
      <div
        role="status"
        aria-live="polite"
        // Stable chrome lets the height transition finish after confirmation
        // removes the card; the empty live region occupies zero height.
        className="notice-well flex h-[var(--banner-h)] shrink-0 items-center justify-center overflow-hidden transition-[height] duration-200 ease-out"
        // The well takes the level's colour too, so the band reads before a word
        // of it does. It stays the same dark VALUE — the tone is a cast over the
        // scrim, not a replacement for it.
        style={
          notice
            ? ({ "--notice-tone": NOTICE_WELL_TONE[notice.level] } as React.CSSProperties)
            : undefined
        }
      >
        <NoticeCard
          ref={cardRef}
          notice={notice}
          extraCount={notices.length - 1}
          dismissing={closing}
          onDismissStart={() => {
            setDismissingKey(notice?.key ?? null);
          }}
          onDismissFailed={() => {
            setDismissingKey(null);
          }}
        />
      </div>
      {children}
    </div>
  );
}
