"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import { useCanonicalPathname } from "@/contexts/tenant-host";

interface PageScopeValue {
  /** Changes once per page the user lands on. */
  key: number;
  /** The next pathname is the current page under a migrated project slug. */
  expectSlugMigration: (pathname: string) => void;
}

const PageScopeContext = createContext<PageScopeValue>({
  key: 0,
  expectSlugMigration: () => undefined,
});

/**
 * Identifies the page overlays belong to. Every pathname change is a new page
 * except the `router.replace` that follows a project slug rename, which keeps
 * the page (and an open settings modal or drawer) in place.
 *
 * The key advances during the render that sees the new pathname, before any
 * child renders, so a child reading the new search params already sees the new
 * key.
 */
export function PageScopeProvider({ children }: { children: ReactNode }) {
  const pathname = useCanonicalPathname();
  const [scope, setScope] = useState<{
    pathname: string;
    key: number;
    migrationTarget: string | null;
  }>({ pathname, key: 0, migrationTarget: null });
  let current = scope;
  if (scope.pathname !== pathname) {
    current = {
      pathname,
      key: scope.migrationTarget === pathname ? scope.key : scope.key + 1,
      migrationTarget: null,
    };
    setScope(current);
  }
  const expectSlugMigration = useCallback((target: string) => {
    setScope((s) => ({ ...s, migrationTarget: target }));
  }, []);
  const key = current.key;
  const value = useMemo(() => ({ key, expectSlugMigration }), [key, expectSlugMigration]);
  return <PageScopeContext.Provider value={value}>{children}</PageScopeContext.Provider>;
}

export function usePageScope(): PageScopeValue {
  return useContext(PageScopeContext);
}
