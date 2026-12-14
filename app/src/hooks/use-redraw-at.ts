"use client";

import { useEffect, useState } from "react";

/**
 * Re-render when the earliest future deadline passes, for output that changes
 * with the clock alone (no new data arrives at that moment). Past deadlines are
 * ignored; after one fires the next future deadline is scheduled.
 */
export function useRedrawAt(deadlines: readonly Date[]): void {
  const [passed, setPassed] = useState<number | null>(null);
  const key = deadlines.map((deadline) => deadline.getTime()).join(",");
  useEffect(() => {
    const now = Date.now();
    const next = key
      .split(",")
      .filter((value) => value.length > 0)
      .map(Number)
      .filter((time) => time > now)
      .sort((left, right) => left - right)[0];
    if (next === undefined) return;
    const timer = setTimeout(
      () => {
        setPassed(next);
      },
      next - now + 1,
    );
    return () => {
      clearTimeout(timer);
    };
  }, [key, passed]);
}
