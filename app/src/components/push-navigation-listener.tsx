"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

/**
 * Routes a notification tap that landed on an already-open window.
 *
 * `public/sw.js` focuses whatever window it can find and posts the target here
 * rather than trusting `clients.openWindow()`, which an installed PWA with a
 * live window handles badly (iOS standalone tends to foreground the app on
 * whatever page it was showing). We answer over the port the worker attached,
 * which is how it knows a full-page `navigate()` is not needed.
 */
const NAVIGATE_MESSAGE = "unc:navigate";

export function PushNavigationListener() {
  const router = useRouter();

  useEffect(() => {
    if (typeof navigator === "undefined" || !("serviceWorker" in navigator)) return;

    const onMessage = (event: MessageEvent) => {
      const data = event.data as { type?: string; url?: string } | null;
      if (data?.type !== NAVIGATE_MESSAGE || typeof data.url !== "string") return;

      // Cross-origin targets are opened by the worker, never by the client router.
      let path: string;
      try {
        const url = new URL(data.url, window.location.origin);
        if (url.origin !== window.location.origin || url.protocol !== window.location.protocol)
          return;
        path = `${url.pathname}${url.search}${url.hash}`;
      } catch {
        return;
      }

      // Acknowledge BEFORE routing: the worker is holding a 700ms window open
      // and a slow render must not cost the user a full page load.
      event.ports[0]?.postMessage({ handled: true });
      router.push(path);
      window.focus();
    };

    navigator.serviceWorker.addEventListener("message", onMessage);
    return () => {
      navigator.serviceWorker.removeEventListener("message", onMessage);
    };
  }, [router]);

  return null;
}
