"use client";

import { useMounted } from "@/hooks/use-mounted";

/**
 * Label for the primary shortcut modifier: `⌘` on Apple platforms, `Ctrl`
 * everywhere else.
 *
 * Only the LABEL is platform-dependent — every handler in the app already
 * accepts `metaKey || ctrlKey`, so the binding itself works on both. This
 * exists because hints rendered as a hardcoded `⌘` are simply wrong on
 * Windows and Linux, where the key that works is Ctrl.
 *
 * Gated on `useMounted` so SSR and the client's first render agree: the server
 * has no navigator and would otherwise disagree with the browser on Windows,
 * which is a hydration mismatch. Apple is the pre-mount default because the
 * server cannot know better and the swap happens in the next paint.
 */
export function useModKey(): string {
  const mounted = useMounted();
  if (!mounted) return "⌘";

  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  // `userAgentData.platform` is the non-deprecated source; `navigator.platform`
  // is the fallback for browsers that do not expose UA-CH.
  const platform = nav.userAgentData?.platform ?? navigator.platform;
  return /mac|iphone|ipad|ipod/i.test(platform) ? "⌘" : "Ctrl";
}
