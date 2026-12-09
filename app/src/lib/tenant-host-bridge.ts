import type { TenantHost } from "@/lib/tenant-host";

let current: TenantHost | null = null;

/** Request policy for the browser's pre-React navigation listener. */
export function getTenantHostBridge(): TenantHost | null {
  return current;
}

export function setTenantHostBridge(value: TenantHost | null): void {
  current = value;
}
