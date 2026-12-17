"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";

export interface RoleLinkScope {
  projectId?: string;
  taskId?: string;
  /** The wire name of the agent the role was opened from; the drawer names that agent. */
  wireName?: string;
}

export interface RoleLinkTarget extends RoleLinkScope {
  roleId: string;
}

interface RoleLinkContextValue {
  stack: RoleLinkTarget[];
  openRoleLink: (roleId: string, scope?: RoleLinkScope) => void;
  closeTop: () => void;
}

const RoleLinkContext = createContext<RoleLinkContextValue | null>(null);

export function useRoleLinkContext(): RoleLinkContextValue | null {
  return useContext(RoleLinkContext);
}

export function RoleLinkProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<RoleLinkTarget[]>([]);
  usePageScopedStack(() => {
    setStack([]);
  });

  const openRoleLink = useCallback((roleId: string, scope?: RoleLinkScope) => {
    setStack((s) => [
      ...s,
      { roleId, projectId: scope?.projectId, taskId: scope?.taskId, wireName: scope?.wireName },
    ]);
  }, []);

  const closeTop = useCallback(() => {
    setStack((s) => s.slice(0, -1));
  }, []);

  return (
    <RoleLinkContext.Provider value={{ stack, openRoleLink, closeTop }}>
      {children}
    </RoleLinkContext.Provider>
  );
}
