"use client";

import { useState } from "react";
import { usePageScope } from "@/contexts/page-scope";

/**
 * Overlay stacks belong to the page they opened on. The providers sit in the
 * app layout and outlive navigation, so an overlay left open by an action that
 * navigated (Create & open, a full-page link, an in-place task switch) would
 * cover the destination. `reset` runs during the render that sees the new
 * `PageScopeProvider` key, the same render whose search params
 * no longer name a URL-opened surface, so nothing reopens.
 */
export function usePageScopedStack(reset: () => void): void {
  const { key } = usePageScope();
  const [openedOn, setOpenedOn] = useState(key);
  if (openedOn !== key) {
    setOpenedOn(key);
    reset();
  }
}
