"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";
import { usePageScopedStack } from "@/hooks/use-page-scoped-stack";

/** One hit of a recorded search page, in the project it came from. */
export interface RecordedMemorySearchHit {
  projectId: string;
  seq: number;
  description: string;
  staged: boolean;
  /** The staged hit's `memory_stages.id`, so its preview reads that stage. */
  stageId?: string;
}

export interface MemorySearchState {
  agentId: number;
  kind?: string;
  query?: string;
  limit?: number;
  skip?: number;
  /** The transcript's project: a replay searches it and its hits open there. */
  hostProjectId?: string;
  /** The page the agent received; shown as-is instead of a replay. */
  recorded?: RecordedMemorySearchHit[];
  /** A named linked project whose page was not recorded; nothing is replayed. */
  unrecordedProjectSlug?: string;
}

export interface MemoryLinkTarget {
  seq: number;
  projectId?: string;
  /** Preview this staged version instead of the shared memory. */
  stageId?: string;
}

export interface MemoryLinkScope {
  projectId?: string;
  stageId?: string;
}

/** The stack after opening `seq`: the provider's push, keeping the scope's stage. */
export function pushMemoryLinkTarget(
  stack: readonly MemoryLinkTarget[],
  seq: number,
  scope?: MemoryLinkScope,
): MemoryLinkTarget[] {
  return [
    ...stack,
    {
      seq,
      projectId: scope?.projectId,
      ...(scope?.stageId !== undefined ? { stageId: scope.stageId } : {}),
    },
  ];
}

interface MemoryLinkContextValue {
  stack: MemoryLinkTarget[];
  searchState: MemorySearchState | null;
  openMemoryLink: (seq: number, scope?: MemoryLinkScope) => void;
  openMemorySearch: (state: MemorySearchState) => void;
  closeTop: () => void;
}

const MemoryLinkContext = createContext<MemoryLinkContextValue | null>(null);

export function useMemoryLinkContext(): MemoryLinkContextValue | null {
  return useContext(MemoryLinkContext);
}

export function MemoryLinkProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<MemoryLinkTarget[]>([]);
  const [searchState, setSearchState] = useState<MemorySearchState | null>(null);
  usePageScopedStack(() => {
    setStack([]);
    setSearchState(null);
  });

  const openMemoryLink = useCallback((seq: number, scope?: MemoryLinkScope) => {
    setStack((s) => pushMemoryLinkTarget(s, seq, scope));
  }, []);

  const openMemorySearch = useCallback((state: MemorySearchState) => {
    setSearchState(state);
  }, []);

  const closeTop = useCallback(() => {
    setStack((s) => {
      if (s.length > 0) return s.slice(0, -1);
      setSearchState(null);
      return s;
    });
  }, []);

  return (
    <MemoryLinkContext.Provider
      value={{ stack, searchState, openMemoryLink, openMemorySearch, closeTop }}
    >
      {children}
    </MemoryLinkContext.Provider>
  );
}
