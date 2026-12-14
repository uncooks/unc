"use client";

import { createContext, useCallback, useContext, useState, type ReactNode } from "react";

import type { DiffScope } from "@/components/diff-review/diff-review";

/**
 * Identifies a single open diff drawer.
 *
 * Two kinds, because a diff reaches the drawer two ways. A `commit` entry is a
 * commit artifact: it opens on the manifest and expands into the review
 * surface. A `scope` entry has no artifact at all — the sidebar's Changes
 * section pointing at an agent's working tree — so it opens on the review
 * surface directly.
 *
 * `taskId` scopes the lookups so a drawer renders regardless of which task the
 * user is currently viewing.
 */
interface DiffDrawerCommon {
  projectId: string;
  taskId: string;
  /**
   * Whether the drawer is showing at review width.
   *
   * Per-entry, not per-provider: pushing a second commit from inside the first
   * would otherwise inherit the first one's expansion, and collapsing either
   * would collapse both.
   */
  expanded: boolean;
  /** Which scope the review surface is showing. */
  scope: DiffScope;
}

export interface CommitDrawerEntry extends DiffDrawerCommon {
  kind: "commit";
  artifactId: string;
}

export interface ScopeDrawerEntry extends DiffDrawerCommon {
  kind: "scope";
  /**
   * Whose working tree scope `uncommitted` reads. The sidebar's Changes list
   * follows the chat's agent filter, and a worker's dirty files live in the
   * worker's worktree; the router ignores this for the other scopes.
   */
  agentId?: number;
  /** The agent's branch, for the header line. */
  branch?: string;
  /** File to select on open. */
  path?: string;
}

export type DiffDrawerEntry = CommitDrawerEntry | ScopeDrawerEntry;

/** What a caller supplies; the rest is the drawer's own state. */
export type OpenCommitInput = Pick<CommitDrawerEntry, "projectId" | "taskId" | "artifactId"> &
  Partial<Pick<CommitDrawerEntry, "expanded" | "scope">>;

export type OpenScopeInput = Pick<ScopeDrawerEntry, "projectId" | "taskId" | "scope"> &
  Partial<Pick<ScopeDrawerEntry, "agentId" | "branch" | "path">>;

interface DiffDrawerContextValue {
  stack: DiffDrawerEntry[];
  openCommit: (entry: OpenCommitInput) => void;
  openScope: (entry: OpenScopeInput) => void;
  /** Close one entry by its position, so dismissing a lower drawer does not pop the top. */
  closeAt: (index: number) => void;
  closeTop: () => void;
  updateAt: (index: number, patch: Partial<DiffDrawerEntry>) => void;
}

const DiffDrawerContext = createContext<DiffDrawerContextValue | null>(null);

export function useDiffDrawerContext(): DiffDrawerContextValue | null {
  return useContext(DiffDrawerContext);
}

/**
 * Provider for the global diff drawer. Lets the right sidebar and the task chat
 * transcript dispatch a commit click — or a Changes click — into one shared
 * stack, which is rendered by `DiffDrawerStack` at app layout.
 *
 * Drawers stack so a commit opened from inside another drawer (rare) closes
 * top-down, the same shape as `MemoryLinkProvider` and `UncLinkProvider`.
 */
export function DiffDrawerProvider({ children }: { children: ReactNode }) {
  const [stack, setStack] = useState<DiffDrawerEntry[]>([]);

  const openCommit = useCallback((entry: OpenCommitInput) => {
    setStack((s) => [...s, { kind: "commit", expanded: false, scope: "commit", ...entry }]);
  }, []);

  // A scope entry has no manifest to collapse to, so it opens at review width.
  const openScope = useCallback((entry: OpenScopeInput) => {
    setStack((s) => [...s, { kind: "scope", expanded: true, ...entry }]);
  }, []);

  const closeAt = useCallback((index: number) => {
    setStack((s) => s.filter((_, i) => i !== index));
  }, []);

  const closeTop = useCallback(() => {
    setStack((s) => s.slice(0, -1));
  }, []);

  const updateAt = useCallback((index: number, patch: Partial<DiffDrawerEntry>) => {
    setStack((s) => s.map((e, i) => (i === index ? ({ ...e, ...patch } as DiffDrawerEntry) : e)));
  }, []);

  return (
    <DiffDrawerContext.Provider
      value={{ stack, openCommit, openScope, closeAt, closeTop, updateAt }}
    >
      {children}
    </DiffDrawerContext.Provider>
  );
}
