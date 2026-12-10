"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";

/**
 * The one chat transcript currently on screen, as far as the app chrome is
 * concerned. `ChatTranscript` owns its own sticky-to-bottom state, so anything
 * outside it that wants to move the chat has to ask the transcript rather than
 * write `scrollTop` behind its back — otherwise a programmatic jump to the top
 * is undone by the next content growth.
 */
export interface ChatScroller {
  /** Not at the top → go to the top (and unstick). At the top → back to the bottom. */
  toggleTopBottom: () => void;
  /**
   * Show the transcript from `el` to its end. When that tail fits the viewport
   * the transcript goes to the bottom and keeps following; otherwise `el` lands
   * just under the top edge and the transcript stops following.
   */
  revealFrom: (el: HTMLElement) => void;
}

interface ChatScrollValue {
  scroller: ChatScroller | null;
  register: (scroller: ChatScroller) => () => void;
}

const ChatScrollContext = createContext<ChatScrollValue | null>(null);

export function ChatScrollProvider({ children }: { children: ReactNode }) {
  const [scroller, setScroller] = useState<ChatScroller | null>(null);

  // Stable across renders so a transcript registers once and stays registered —
  // the identity of `register` is what `useRegisterChatScroller` keys its effect on.
  const register = useCallback((next: ChatScroller) => {
    setScroller(next);
    // Only clear if we are still the registered one: a remount registers the
    // new transcript BEFORE the old one's cleanup runs, and a blind reset
    // there would leave the chrome thinking there is no chat.
    return () => {
      setScroller((current) => (current === next ? null : current));
    };
  }, []);

  const value = useMemo<ChatScrollValue>(() => ({ scroller, register }), [scroller, register]);

  return <ChatScrollContext.Provider value={value}>{children}</ChatScrollContext.Provider>;
}

/** The live transcript's scroller, or null when no chat is mounted. */
export function useChatScroller(): ChatScroller | null {
  return useContext(ChatScrollContext)?.scroller ?? null;
}

/** Publish this transcript as the app's current chat for as long as it is mounted. */
export function useRegisterChatScroller(scroller: ChatScroller): void {
  const ctx = useContext(ChatScrollContext);
  const register = ctx?.register;
  useEffect(() => {
    if (!register) return;
    return register(scroller);
  }, [register, scroller]);
}
