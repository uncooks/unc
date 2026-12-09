"use client";

/**
 * Minimal client-side switch for the design-tokens THEME axis (`data-theme`
 * on `<html>` — see `app/src/app/globals.css`). No UI
 * lives here; a later child wires this into the profile Appearance section.
 *
 * The DARK/LIGHT axis is unchanged (next-themes' `.dark` class); this file
 * only adds DB persistence on top of `useTheme().setTheme(...)` so the choice
 * survives reloads/devices via SSR (`app/src/app/layout.tsx`).
 */

import { useTheme } from "next-themes";
import { useCallback, useSyncExternalStore } from "react";
import { trpc } from "@/components/providers";
import { trpcVanillaClient } from "@/lib/trpc";
import { DEFAULT_UI_THEME, isUiThemeName, type UiDarkMode, type UiThemeName } from "@/lib/ui-theme";
import { VERBOSITY_CHANNEL, applyChatVerboseAttribute } from "@/components/chat-verbose";
import { clearAllTaskJournals } from "@/lib/client-db/db";
import { resetTaskEventCache } from "@/hooks/use-task-ui-events";

function readDomTheme(): UiThemeName {
  if (typeof document === "undefined") return DEFAULT_UI_THEME;
  const v = document.documentElement.dataset.theme;
  return isUiThemeName(v) ? v : DEFAULT_UI_THEME;
}

function subscribeDomTheme(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
  return () => {
    observer.disconnect();
  };
}

/**
 * Set the THEME axis: applies `data-theme` to `<html>` immediately (instant
 * visual feedback, no waiting on the network) and persists it server-side via
 * `trpc.user.updateUiPrefs`. Safe to call outside React (uses the vanilla
 * tRPC client), so it doubles as an imperative API for non-component call
 * sites.
 */
export function setUiTheme(theme: UiThemeName): void {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = theme;
  }
  void trpcVanillaClient.user.updateUiPrefs.mutate({ theme });
}

/** Reactively read the current THEME axis value (mirrors `<html data-theme>`). */
export function useUiTheme(): UiThemeName {
  return useSyncExternalStore(subscribeDomTheme, readDomTheme, () => DEFAULT_UI_THEME);
}

/**
 * Switch task-chat verbosity.
 *
 * Deliberately NOT optimistic, unlike {@link setUiTheme}: the wrong theme for
 * 50 ms is invisible, but a reconnect that beats the DB write replays the
 * entire transcript in the wrong mode and journals it that way.
 *
 * The attribute flips LAST, after every cached prefix of the old stream is
 * gone. It is what the rest of the app watches, so flipping it first wakes the
 * task-chat effects — which re-stamp the journal under the new mode and start
 * appending catch-up rows — while the clear is still in flight, and the clear
 * then lands on top of that fresh state. The journal that survives is a hole,
 * not a prefix.
 */
export async function setChatVerbose(verbose: boolean): Promise<void> {
  await trpcVanillaClient.user.updateUiPrefs.mutate({ chatVerbose: verbose });
  await clearAllTaskJournals().catch(() => {
    /* best-effort; the mode check re-drops */
  });
  resetTaskEventCache();
  applyChatVerboseAttribute(verbose);
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel(VERBOSITY_CHANNEL);
    channel.postMessage(verbose);
    channel.close();
  }
}

/**
 * Dark/light switch: delegates to next-themes (unchanged mechanism) and
 * additionally persists the chosen mode via the same `updateUiPrefs`
 * mutation used for the theme axis, so SSR seeds the right value next time
 * (see `defaultDarkMode` threading in `components/providers.tsx`).
 */
export function useUiDarkMode(): {
  darkMode: UiDarkMode;
  setUiDarkMode: (darkMode: UiDarkMode) => void;
} {
  const { theme, setTheme } = useTheme();
  const mutation = trpc.user.updateUiPrefs.useMutation();

  const setUiDarkMode = useCallback(
    (darkMode: UiDarkMode) => {
      setTheme(darkMode);
      mutation.mutate({ darkMode });
    },
    [setTheme, mutation],
  );

  const darkMode: UiDarkMode = theme === "light" || theme === "dark" ? theme : "system";
  return { darkMode, setUiDarkMode };
}
