"use client";

/**
 * Task-chat verbosity (`data-chat-verbose` on `<html>`) — read side only.
 *
 * Deliberately a leaf: the writer (`setChatVerbose` in `components/ui-theme`)
 * needs tRPC and the IndexedDB journal, and pulling that graph in is not
 * acceptable for the readers. `ChatVerboseSsrProvider` is mounted by the
 * `(app)` providers, and the root layout — which also renders `/login` and the
 * other signed-out routes — must be able to stay clear of all of it.
 */

import { createContext, useContext, useSyncExternalStore, type ReactNode } from "react";
import { DEFAULT_UI_PREFS } from "@/lib/ui-theme";

const DEFAULT_CHAT_VERBOSE = DEFAULT_UI_PREFS.chatVerbose ?? false;

/** Cross-tab mirror. Tab B's `<html>` attribute never changes when tab A
 *  toggles, so its next reconnect would ask the server for the OTHER mode and
 *  write holes into a journal recorded under this one. */
export const VERBOSITY_CHANNEL = "unc-chat-verbosity";

export function applyChatVerboseAttribute(verbose: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.chatVerbose = verbose ? "true" : "false";
}

function readDomChatVerbose(): boolean {
  if (typeof document === "undefined") return DEFAULT_CHAT_VERBOSE;
  const v = document.documentElement.dataset.chatVerbose;
  // Only an explicit "true" counts. A missing attribute means SSR did not stamp
  // one, which is a bug rather than a preference — falling back to the shipped
  // default is the safe read, not "assume verbose".
  return v === undefined ? DEFAULT_CHAT_VERBOSE : v === "true";
}

function subscribeDomChatVerbose(onChange: () => void): () => void {
  if (typeof document === "undefined") return () => undefined;
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-chat-verbose"],
  });
  const channel =
    typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(VERBOSITY_CHANNEL);
  if (channel) {
    channel.onmessage = (ev: MessageEvent<boolean>) => {
      if (typeof ev.data !== "boolean") return;
      // Mirror onto the attribute; the observer above turns that into the
      // store update, so there is one path into React state, not two.
      applyChatVerboseAttribute(ev.data);
    };
  }
  return () => {
    observer.disconnect();
    channel?.close();
  };
}

/**
 * The value the server stamped onto `<html data-chat-verbose>` for THIS render.
 *
 * `useSyncExternalStore` uses `getServerSnapshot` for the hydration pass on the
 * client too, not only on the server — so a constant default there means every
 * concise user's first committed render reports "verbose". That render opens
 * the journal snapshot under "verbose", which drops the stored journal as a
 * mode mismatch and re-stamps it, and the correction that follows drops it
 * again: instant hydration is defeated on every load, and the stamp can end up
 * disagreeing with the mode the socket is actually sending. Threading the SSR
 * value through means hydration and the DOM say the same thing from the start.
 */
const ChatVerboseSsrContext = createContext<boolean>(DEFAULT_CHAT_VERBOSE);

export function ChatVerboseSsrProvider({
  value,
  children,
}: {
  value: boolean;
  children: ReactNode;
}) {
  return <ChatVerboseSsrContext.Provider value={value}>{children}</ChatVerboseSsrContext.Provider>;
}

/** Reactively read task-chat verbosity (mirrors `<html data-chat-verbose>`). */
export function useChatVerbose(): boolean {
  const ssr = useContext(ChatVerboseSsrContext);
  return useSyncExternalStore(subscribeDomChatVerbose, readDomChatVerbose, () => ssr);
}
