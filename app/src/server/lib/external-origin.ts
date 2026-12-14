import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { BlockList, isIP } from "node:net";

import { E2E_HEALTH_ORIGIN, getE2eHealthOriginMode } from "../e2e/health-origin-override";

import { resolvePublicOrigin } from "./public-origin";

/** Canonical origin, including loopback for local git-provider webhooks. */
export function resolveExternalPublicOrigin(): string {
  return resolvePublicOrigin();
}

const LOOPBACK_LITERAL_ADDRESSES = new BlockList();
LOOPBACK_LITERAL_ADDRESSES.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK_LITERAL_ADDRESSES.addAddress("::1", "ipv6");

const UNSPECIFIED_LITERAL_ADDRESSES = new BlockList();
UNSPECIFIED_LITERAL_ADDRESSES.addAddress("0.0.0.0", "ipv4");
UNSPECIFIED_LITERAL_ADDRESSES.addAddress("::", "ipv6");

export function isLoopbackHostname(value: string): boolean {
  const hostname = value.replace(/^\[|\]$/g, "").toLowerCase();
  const withoutFinalDots = hostname.replace(/\.+$/, "");
  if (withoutFinalDots === "localhost" || withoutFinalDots.endsWith(".localhost")) return true;
  const family = isIP(hostname);
  return family !== 0 && LOOPBACK_LITERAL_ADDRESSES.check(hostname, family === 4 ? "ipv4" : "ipv6");
}

/** Parse, validate, and serialize one externally usable origin. */
function normalizeUsableExternalOrigin(value: string): string | null {
  if (value === "" || value !== value.trim()) return null;

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (url.hostname === "" || url.username !== "" || url.password !== "") return null;
  if (url.pathname !== "/" || url.search !== "" || url.hash !== "") return null;

  // URL canonicalizes dot segments before exposing pathname and reports an
  // empty search/hash for a bare `?`/`#`. Inspect the raw suffix as well so
  // `/a/..`, `/.`, backslash paths, and empty query/fragment delimiters cannot
  // masquerade as a root-only origin.
  const schemeEnd = value.indexOf("://");
  if (schemeEnd < 0) return null;
  const afterScheme = value.slice(schemeEnd + 3);
  const delimiterIndexes = ["/", "\\", "?", "#"]
    .map((delimiter) => afterScheme.indexOf(delimiter))
    .filter((index) => index >= 0);
  const firstDelimiter = delimiterIndexes.length > 0 ? Math.min(...delimiterIndexes) : -1;
  const rawSuffix = firstDelimiter < 0 ? "" : afterScheme.slice(firstDelimiter);
  if (rawSuffix !== "" && rawSuffix !== "/") return null;

  // Preserve normal URL canonicalization (host casing and default ports) while
  // returning the single canonical slashless serialization.
  if (url.href !== `${url.origin}/`) return null;

  const hostname = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (hostname.replace(/\.+$/, "") === "" || isLoopbackHostname(hostname)) return null;
  const family = isIP(hostname);
  if (
    family !== 0 &&
    UNSPECIFIED_LITERAL_ADDRESSES.check(hostname, family === 4 ? "ipv4" : "ipv6")
  ) {
    return null;
  }

  return url.origin;
}

/** Whether `value` is a strict, externally usable http(s) origin. */
export function isUsableExternalOrigin(value: string): boolean {
  return normalizeUsableExternalOrigin(value) !== null;
}

/**
 * The configured public origin in canonical form, or `null` when it is absent,
 * malformed, non-origin-shaped, or points at a loopback/unspecified address.
 */
export function resolveUsableExternalPublicOrigin(): string | null {
  // The capstone E2E seam (`e2e.setHealthOriginOverride`) stands in for an
  // https deployment, which a loopback test server cannot be. It is live only
  // when both E2E sentinels are set; every other process reads real config.
  const override =
    e2eFixturesEnabled() && process.env.UNC_SLACK_FAKE === "1" ? getE2eHealthOriginMode() : null;
  if (override === "healthy") return E2E_HEALTH_ORIGIN;
  if (override === "unusable") return null;
  try {
    return normalizeUsableExternalOrigin(resolveExternalPublicOrigin());
  } catch {
    return null;
  }
}
