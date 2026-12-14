"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";

export interface RoleLinkTarget {
  roleId: string;
  projectId?: string;
  taskId?: string;
}

interface RoleLinkContextValue {
  stack: RoleLinkTarget[];
  openRoleLink: (roleId: string, scope?: { projectId?: string; taskId?: string }) => void;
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

  const openRoleLink = useCallback(
    (roleId: string, scope?: { projectId?: string; taskId?: string }) => {
      setStack((s) => [...s, { roleId, projectId: scope?.projectId, taskId: scope?.taskId }]);
    },
    [],
  );

  const closeTop = useCallback(() => {
    setStack((s) => s.slice(0, -1));
  }, []);

  return (
    <RoleLinkContext.Provider value={{ stack, openRoleLink, closeTop }}>
      {children}
    </RoleLinkContext.Provider>
  );
}
