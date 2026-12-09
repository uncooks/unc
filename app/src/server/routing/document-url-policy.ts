import type { UrlPolicy } from "@/lib/tenant-host";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";
import { getUrlPolicy } from "./url-policy";

/** Honor the external-origin gate, including the integration test origin seam. */
export function getExternalDocumentUrlPolicy(): UrlPolicy | null {
  const canonicalOrigin = resolveUsableExternalPublicOrigin();
  if (canonicalOrigin === null) return null;
  return { ...getUrlPolicy(), canonicalOrigin };
}
