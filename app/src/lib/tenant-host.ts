import { GLOBAL_ROUTE_SEGMENTS } from "@/lib/global-route-segments";
import { isReservedAccountSlug, MAX_ACCOUNT_SLUG_LENGTH, SLUG_REGEX } from "@/lib/slug-regex";

export { GLOBAL_ROUTE_SEGMENTS };

export interface UrlPolicy {
  canonicalOrigin: string;
  subdomains: boolean;
}

export interface TenantHost {
  policy: UrlPolicy;
  tenantSlug: string | null;
}

export interface EntityTarget {
  accountSlug: string;
  canonicalPath: string;
}

const DNS_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

function supportsTenantHostnames(hostname: string): boolean {
  // URL canonicalizes IPv4 spellings before exposing hostname; IPv6 contains
  // brackets/colons, which fail DNS label validation.
  return (
    hostname.includes(".") &&
    !/^[0-9.]+$/.test(hostname) &&
    hostname.split(".").every((label) => DNS_LABEL.test(label))
  );
}

export function subdomainsEnabled(config: {
  UNC_ACCOUNT_SUBDOMAINS: boolean;
  UNC_PUBLIC_URL: string;
}): boolean {
  if (!config.UNC_ACCOUNT_SUBDOMAINS) return false;
  if (!supportsTenantHostnames(new URL(config.UNC_PUBLIC_URL).hostname)) {
    throw new Error("UNC_ACCOUNT_SUBDOMAINS requires UNC_PUBLIC_URL with a dotted DNS hostname");
  }
  return true;
}

export function isSubdomainEligibleSlug(slug: string): boolean {
  return (
    slug.length <= MAX_ACCOUNT_SLUG_LENGTH && SLUG_REGEX.test(slug) && !isReservedAccountSlug(slug)
  );
}

export function parseTenantHost(
  hostHeader: string | null | undefined,
  policy: UrlPolicy,
): string | null {
  if (!policy.subdomains || !hostHeader) return null;
  const [whole, hostname, port] = /^([a-z0-9.-]+)(?::([0-9]{1,5}))?$/i.exec(hostHeader) ?? [];
  if (whole !== hostHeader || !hostname) return null;
  const canonical = new URL(policy.canonicalOrigin);
  const defaultPort = canonical.protocol === "https:" ? 443 : 80;
  if ((port ? Number(port) : defaultPort) !== Number(canonical.port || defaultPort)) return null;
  const suffix = `.${canonical.hostname}`;
  const lower = hostname.toLowerCase();
  if (!lower.endsWith(suffix)) return null;
  const label = lower.slice(0, -suffix.length);
  return isSubdomainEligibleSlug(label) ? label : null;
}

/** Detect account-shaped hosts that must not reach the app while subdomains are disabled. */
export function isDisabledTenantHost(
  hostHeader: string | null | undefined,
  policy: UrlPolicy,
): boolean {
  return (
    !policy.subdomains &&
    supportsTenantHostnames(new URL(policy.canonicalOrigin).hostname) &&
    parseTenantHost(hostHeader, { ...policy, subdomains: true }) !== null
  );
}

/** Construct the public origin for an eligible account label. */
export function tenantOrigin(canonicalOrigin: string, slug: string): string {
  const url = new URL(canonicalOrigin);
  url.hostname = `${slug}.${url.hostname}`;
  return url.origin;
}

export function isTenantOrigin(origin: string, policy: UrlPolicy): boolean {
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      url.protocol === new URL(policy.canonicalOrigin).protocol &&
      parseTenantHost(url.host, policy) !== null
    );
  } catch {
    return false;
  }
}

function isGlobalPath(path: string): boolean {
  const segment = /^\/([^/?#]+)/.exec(path)?.[1];
  return segment !== undefined && (segment.includes(".") || GLOBAL_ROUTE_SEGMENTS.has(segment));
}

export function toCanonicalPath(browserPath: string, tenantSlug: string | null): string {
  if (!tenantSlug || !/^\/[^/?#]/.test(browserPath) || isGlobalPath(browserPath)) {
    return browserPath;
  }
  return `/${tenantSlug}${browserPath}`;
}

function shortPathFor({ accountSlug, canonicalPath }: EntityTarget): string | null {
  const prefix = `/${accountSlug}`;
  if (!isSubdomainEligibleSlug(accountSlug) || !canonicalPath.startsWith(prefix)) return null;
  const rest = canonicalPath.slice(prefix.length);
  if (rest && !/^[/?#]/.test(rest)) return null;
  const short = rest.startsWith("/") ? rest : `/${rest}`;
  return short.startsWith("//") || isGlobalPath(short) ? null : short;
}

export function hrefFor(target: EntityTarget, { policy, tenantSlug }: TenantHost): string {
  if (!policy.subdomains || !tenantSlug) return target.canonicalPath;
  const short = shortPathFor(target);
  if (short === null) return policy.canonicalOrigin + target.canonicalPath;
  return target.accountSlug === tenantSlug
    ? short
    : tenantOrigin(policy.canonicalOrigin, target.accountSlug) + short;
}

export function externalUrlFor(
  target: EntityTarget,
  policy: UrlPolicy,
  usableOrigin: string,
): string {
  const short = policy.subdomains ? shortPathFor(target) : null;
  if (short === null || !supportsTenantHostnames(new URL(usableOrigin).hostname)) {
    return usableOrigin + target.canonicalPath;
  }
  return tenantOrigin(usableOrigin, target.accountSlug) + short;
}

/** Read the canonical pathname from either spelling; callers own query/fragment policy. */
export function parseAppUrl(
  value: string | URL,
  policy: UrlPolicy,
): { origin: string; canonicalPath: string } | null {
  try {
    const url = new URL(value);
    if (url.username || url.password || url.protocol !== new URL(policy.canonicalOrigin).protocol)
      return null;
    if (url.origin === policy.canonicalOrigin) {
      return { origin: url.origin, canonicalPath: url.pathname };
    }
    const tenantSlug = parseTenantHost(url.host, policy);
    if (!tenantSlug) return null;
    return {
      origin: url.origin,
      canonicalPath: toCanonicalPath(url.pathname, tenantSlug),
    };
  } catch {
    return null;
  }
}
