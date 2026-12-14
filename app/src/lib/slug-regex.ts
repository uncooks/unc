import { z } from "zod";
import { GLOBAL_ROUTE_SEGMENTS } from "@/lib/global-route-segments";

/** URL-safe slug: leading letters, optional hyphen-separated segments (tasks, projects, handles, wire segments). */
export const SLUG_REGEX = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

/** Zod string matching {@link SLUG_REGEX} with a max length. */
export function slugFieldSchema(maxLen: number, message = "Invalid slug") {
  return z.string().min(1).max(maxLen).regex(SLUG_REGEX, message);
}

export const MAX_ACCOUNT_SLUG_LENGTH = 63;

/** Global app routes, apex ingress paths, and infrastructure and product hostnames. */
export const RESERVED_ACCOUNT_SLUGS: ReadonlySet<string> = new Set([
  ...[...GLOBAL_ROUTE_SEGMENTS].filter((segment) => SLUG_REGEX.test(segment)),
  "admin",
  "assets",
  "auth",
  "cdn",
  "docs",
  "in",
  "index",
  "lib",
  "mail",
  "over",
  "price",
  "static",
  "status",
  "t",
  "unc",
  "uncover",
  "www",
]);

export function isReservedAccountSlug(slug: string): boolean {
  return RESERVED_ACCOUNT_SLUGS.has(slug.toLowerCase());
}

export function accountSlugFieldSchema() {
  return z
    .string()
    .min(1, "Slug is required")
    .max(MAX_ACCOUNT_SLUG_LENGTH, `Slug must be at most ${MAX_ACCOUNT_SLUG_LENGTH} characters`)
    .regex(
      SLUG_REGEX,
      "Slug must start with a letter and use lowercase letters, digits and hyphens",
    )
    .refine((slug) => !isReservedAccountSlug(slug), { message: "This name is reserved" });
}

/** Longest project slug: the create input and the onboarding draft both cap it here. */
export const PROJECT_SLUG_MAX = 128;

export function projectSlugFieldSchema() {
  return slugFieldSchema(PROJECT_SLUG_MAX).refine((slug) => !GLOBAL_ROUTE_SEGMENTS.has(slug), {
    message: "This name is reserved",
  });
}
