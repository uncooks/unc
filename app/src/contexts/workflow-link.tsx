"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";

export interface WorkflowLinkTarget {
  workflowId: string;
  /** The workflow's project. Omitted, the drawer reads the route's project. */
  projectId?: string;
}

interface WorkflowLinkContextValue {
  stack: WorkflowLinkTarget[];
  openWorkflowLink: (workflowId: string, scope?: { projectId?: string }) => void;
  closeTop: () => void;
}

const WorkflowLinkContext = createContext<WorkflowLinkContextValue | null>(null);

export function useWorkflowLinkContext(): WorkflowLinkContextValue | null {
  return useContext(WorkflowLinkContext);
}

export function WorkflowLinkProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<WorkflowLinkTarget[]>([]);
  usePageScopedStack(() => {
    setStack([]);
  });

  const openWorkflowLink = useCallback((workflowId: string, scope?: { projectId?: string }) => {
    setStack((s) => [...s, { workflowId, projectId: scope?.projectId }]);
  }, []);

  const closeTop = useCallback(() => {
    setStack((s) => s.slice(0, -1));
  }, []);

  return (
    <WorkflowLinkContext.Provider value={{ stack, openWorkflowLink, closeTop }}>
      {children}
    </WorkflowLinkContext.Provider>
  );
}
