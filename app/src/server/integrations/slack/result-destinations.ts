import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";

/** The public HTTPS origin Result links point at, or null when none is usable. */
export function resultPublicOrigin(): string | null {
  const origin = resolveUsableExternalPublicOrigin();
  return origin && new URL(origin).protocol === "https:" ? origin : null;
}
