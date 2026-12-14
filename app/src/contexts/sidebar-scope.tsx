"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { trpc } from "@/components/providers";

/**
 * Whose tasks the sidebar shows. The scope is keyed by `accountId`, because
 * membership is per account (`member.list({accountId})`). Every pane reads the
 * same per-account value, so switching modes keeps it. An account with no
 * entry defaults to `userId`; `null` means everyone.
 *
 * Provided above both the left sidebar and the page: the task setup view's
 * Archive picks the next task from the Tasks pane with this scope, and on
 * mobile the pane is unmounted while its drawer is closed.
 */
export interface SidebarScope {
  /** Scope for a project, resolved through its owning account. */
  scopeUserId: (projectId: string) => string | null;
  /** Scope for an account. The org header's chip reads and writes it. */
  scopeUserIdForAccount: (accountId: string) => string | null;
  setScopeForAccount: (accountId: string, scopeUserId: string | null) => void;
  /** Same, addressed by project. The in-pane "show everyone" affordances
   *  know a project id only. */
  setScopeForProject: (projectId: string, scopeUserId: string | null) => void;
}

/**
 * Tasks whose archive is in flight, from any entry point (the Tasks pane's ×,
 * a drop on its project's archive button, the setup view's Archive). A row stays in
 * `task.list` until the refetch drops it, so the next-task pick excludes these:
 * archiving A and then B before A's response lands must not open A.
 */
export interface PendingArchives {
  ids: ReadonlySet<string>;
  hold: (taskId: string) => void;
  settle: (taskId: string) => void;
}

const SidebarScopeContext = createContext<SidebarScope | null>(null);
const PendingArchivesContext = createContext<PendingArchives | null>(null);

export function SidebarScopeProvider({
  userId,
  children,
}: {
  userId: string;
  children: ReactNode;
}) {
  const { data: projects } = trpc.project.list.useQuery();
  // Keyed by `accountId`. An account absent from the record is at the viewer
  // default; an explicit `null` means everyone.
  const [scopeByAccount, setScopeByAccount] = useState<Record<string, string | null>>({});
  const projectAccountId = useMemo(() => {
    const m = new Map<string, string>();
    for (const p of projects ?? []) m.set(p.id, p.accountId);
    return m;
  }, [projects]);
  const setScopeForAccount = useCallback((accountId: string, next: string | null) => {
    setScopeByAccount((prev) =>
      accountId in prev && prev[accountId] === next ? prev : { ...prev, [accountId]: next },
    );
  }, []);
  const scope = useMemo<SidebarScope>(() => {
    const forAccount = (accountId: string): string | null =>
      accountId in scopeByAccount ? (scopeByAccount[accountId] ?? null) : userId;
    return {
      scopeUserIdForAccount: forAccount,
      scopeUserId: (projectId) => {
        const accountId = projectAccountId.get(projectId);
        // Before `project.list` lands there is no org to resolve against; the
        // viewer default is the same answer the resolved path would give.
        return accountId ? forAccount(accountId) : userId;
      },
      setScopeForAccount,
      setScopeForProject: (projectId, next) => {
        const accountId = projectAccountId.get(projectId);
        if (accountId) setScopeForAccount(accountId, next);
      },
    };
  }, [scopeByAccount, projectAccountId, setScopeForAccount, userId]);

  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(new Set());
  const hold = useCallback((taskId: string) => {
    setPendingIds((ids) => new Set(ids).add(taskId));
  }, []);
  const settle = useCallback((taskId: string) => {
    setPendingIds((ids) => {
      if (!ids.has(taskId)) return ids;
      const next = new Set(ids);
      next.delete(taskId);
      return next;
    });
  }, []);
  const pending = useMemo<PendingArchives>(
    () => ({ ids: pendingIds, hold, settle }),
    [pendingIds, hold, settle],
  );

  return (
    <SidebarScopeContext.Provider value={scope}>
      <PendingArchivesContext.Provider value={pending}>{children}</PendingArchivesContext.Provider>
    </SidebarScopeContext.Provider>
  );
}

export function useSidebarScope(): SidebarScope {
  const ctx = useContext(SidebarScopeContext);
  if (!ctx) throw new Error("useSidebarScope must be used within SidebarScopeProvider");
  return ctx;
}

export function usePendingArchives(): PendingArchives {
  const ctx = useContext(PendingArchivesContext);
  if (!ctx) throw new Error("usePendingArchives must be used within SidebarScopeProvider");
  return ctx;
}
