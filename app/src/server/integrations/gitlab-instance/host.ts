import { isIP } from "node:net";

/** Canonical authority, preserving an explicit non-default TLS port. */
export function canonicalizeGitlabHost(input: string): string {
  const raw = input.trim();
  if (/[?#\\\s]/.test(raw)) throw new Error("invalid_gitlab_host");
  const url = new URL(raw.includes("://") ? raw : `https://${raw}`);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash ||
    !url.hostname ||
    url.hostname.endsWith(".")
  )
    throw new Error("invalid_gitlab_host");
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  if (
    !isIP(hostname) &&
    !hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))
  )
    throw new Error("invalid_gitlab_host");
  return url.host.toLowerCase();
}
