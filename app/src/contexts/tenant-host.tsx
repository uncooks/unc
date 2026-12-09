"use client";

import { createContext, useContext, useEffect, useMemo, type PropsWithChildren } from "react";
import { usePathname } from "next/navigation";
import { createEntityUrls, parseEntityPath } from "@/lib/entity-urls";
import { hrefFor, toCanonicalPath, type TenantHost } from "@/lib/tenant-host";
import { setTenantHostBridge } from "@/lib/tenant-host-bridge";

const TenantHostContext = createContext<TenantHost>({
  policy: { canonicalOrigin: "", subdomains: false },
  tenantSlug: null,
});

export function TenantHostProvider({
  policy,
  tenantSlug,
  children,
}: PropsWithChildren<TenantHost>) {
  const value = useMemo(() => ({ policy, tenantSlug }), [policy, tenantSlug]);
  useEffect(() => {
    setTenantHostBridge(value);
    return () => {
      setTenantHostBridge(null);
    };
  }, [value]);
  return <TenantHostContext.Provider value={value}>{children}</TenantHostContext.Provider>;
}

export function useTenantHost(): TenantHost {
  return useContext(TenantHostContext);
}

export function useCanonicalPathname(): string {
  const { tenantSlug } = useTenantHost();
  return toCanonicalPath(usePathname(), tenantSlug);
}

export function useEntityUrls() {
  const tenant = useTenantHost();
  return useMemo(() => createEntityUrls(tenant), [tenant]);
}

/** Turn a server-supplied canonical task path into a browser href. */
export function useCanonicalTaskHref(canonicalPath: string | null | undefined): string | null {
  const tenant = useTenantHost();
  if (!canonicalPath) return null;
  const parsed = parseEntityPath(canonicalPath.split(/[?#]/, 1)[0] ?? "");
  return parsed?.kind === "task" && canonicalPath.startsWith("/")
    ? hrefFor({ accountSlug: parsed.accountSlug, canonicalPath }, tenant)
    : canonicalPath;
}
