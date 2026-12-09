import { normalizePublicOrigin } from "@/server/lib/public-origin";

/** Only literal loopback test authorities may use the private transport rule. */
export function uncCloudSeamOrigin(value: string | undefined): string | null {
  if (!value || !/^https:\/\/(127\.0\.0\.1|localhost):[1-9][0-9]*\/?$/.test(value)) return null;
  return normalizePublicOrigin(value);
}
