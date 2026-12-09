"use client";

import { useEffect, useState } from "react";

/**
 * The current time, read once on mount so render stays pure (`react/purity`
 * rejects `new Date()` in a render body). Pass `tickMs` for a value that
 * advances, e.g. a relative "3m ago" label; without it the time never changes
 * for the life of the component.
 */
export function useNow(tickMs?: number): Date {
  const [now, setNow] = useState(() => new Date());

  useEffect(() => {
    if (tickMs === undefined) return;
    const timer = setInterval(() => {
      setNow(new Date());
    }, tickMs);
    return () => {
      clearInterval(timer);
    };
  }, [tickMs]);

  return now;
}
