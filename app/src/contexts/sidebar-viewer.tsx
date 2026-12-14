"use client";

import { createContext, useContext } from "react";

/** The signed-in user's id, so deep rows (`TaskRow`) and the source rail's
 *  marks can tell "someone else's" from "mine" without every pane threading
 *  `userId` further down. */
export const SidebarViewerContext = createContext<string>("");

export function useSidebarViewer(): string {
  return useContext(SidebarViewerContext);
}
