import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import { jsonValueSchema } from "@/lib/json-value";
import { encryptGithubAppSecret } from "@/server/app-secrets";
import type { GithubAppSettingValue } from "@/server/db/json-types";
import { bumpAuthConfigRevision } from "@/server/auth/auth-config-revision";
import { instanceSettings } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { GithubAppApiError, type FetchImpl } from "./client";
import { GITHUB_API_ORIGIN, GITHUB_WEB_ORIGIN, githubAppUrls, type GithubAppUrls } from "./urls";

/** GitHub login: alphanumerics and single hyphens, 1-39 characters. */
export const githubLoginSchema = z
  .string()
  .trim()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/, "Invalid GitHub organization");

export const githubAppOwnerSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("user") }),
  z.object({ type: z.literal("organization"), login: githubLoginSchema }),
]);

export const githubAppManifestInputSchema = githubAppOwnerSchema.and(
  z.object({ public: z.boolean().default(true) }),
);

export type GithubAppOwner = z.infer<typeof githubAppOwnerSchema>;

/** GitHub App names are at most 34 characters. */
const APP_NAME_MAX = 34;

export const GITHUB_APP_DEFAULT_PERMISSIONS: Readonly<Record<string, "read" | "write">> = {
  contents: "write",
  pull_requests: "write",
  issues: "write",
  metadata: "read",
  administration: "read",
  checks: "read",
  actions: "read",
  workflows: "write",
  deployments: "read",
  statuses: "read",
  emails: "read",
};

/** `installation` and `installation_repositories` are delivered to every App without subscription. */
export const GITHUB_APP_DEFAULT_EVENTS = [
  "issues",
  "issue_comment",
  "pull_request",
  "pull_request_review",
  "pull_request_review_comment",
  "check_run",
  "workflow_job",
  "push",
  "release",
  "create",
  "deployment",
  "deployment_status",
  "status",
  "check_suite",
  "workflow_run",
] as const;

export function defaultGithubAppName(owner: GithubAppOwner, origin: string): string {
  const label =
    owner.type === "organization" ? owner.login : (new URL(origin).hostname.split(".")[0] ?? "");
  return `unc-${label}`.slice(0, APP_NAME_MAX).replace(/-+$/, "");
}

export interface GithubAppManifest {
  name: string;
  url: string;
  hook_attributes: { url: string; active: boolean };
  redirect_url: string;
  callback_urls: string[];
  setup_url: string;
  setup_on_update: boolean;
  request_oauth_on_install: boolean;
  public: boolean;
  default_permissions: Record<string, "read" | "write">;
  default_events: string[];
}

export function buildGithubAppManifest(
  owner: GithubAppOwner & { public?: boolean },
  urls: GithubAppUrls = githubAppUrls(),
): GithubAppManifest {
  return {
    name: defaultGithubAppName(owner, urls.origin),
    url: urls.origin,
    // GitHub cannot deliver to a non-https origin, so local instances register an inactive hook.
    hook_attributes: { url: urls.webhook, active: urls.origin.startsWith("https://") },
    redirect_url: urls.manifestCallback,
    callback_urls: urls.oauthCallbacks,
    setup_url: urls.setup,
    setup_on_update: true,
    request_oauth_on_install: false,
    public: owner.public ?? true,
    default_permissions: {
      ...GITHUB_APP_DEFAULT_PERMISSIONS,
      ...(owner.type === "organization" ? { members: "read" as const } : {}),
    },
    default_events: [...GITHUB_APP_DEFAULT_EVENTS],
  };
}

export function githubAppManifestActionUrl(owner: GithubAppOwner, state: string): string {
  const base =
    owner.type === "organization"
      ? `${GITHUB_WEB_ORIGIN}/organizations/${encodeURIComponent(owner.login)}/settings/apps/new`
      : `${GITHUB_WEB_ORIGIN}/settings/apps/new`;
  return `${base}?state=${encodeURIComponent(state)}`;
}

/* ——— Signed state ——— */

export const MANIFEST_STATE_TTL_SECONDS = 30 * 60;
const STATE_LABEL = "unc/github-app-manifest-state/v1";

const statePayloadSchema = z
  .object({
    v: z.literal(1),
    uid: z.string().min(1),
    sid: z.string().regex(/^[0-9a-f]{64}$/),
    nonce: z.string().min(16),
    exp: z.number().int(),
    public: z.boolean().default(false),
  })
  .strict();

function stateMac(payload: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(`${STATE_LABEL}\0${payload}`).digest();
}

function sessionHash(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

export interface ManifestStateBinding {
  userId: string;
  sessionId: string;
}

export function signManifestState(
  binding: ManifestStateBinding,
  options: { nowMs?: number; secret?: string; public?: boolean } = {},
): string {
  const payload = Buffer.from(
    JSON.stringify({
      v: 1,
      public: options.public ?? true,
      uid: binding.userId,
      sid: sessionHash(binding.sessionId),
      nonce: randomBytes(16).toString("base64url"),
      exp: Math.floor((options.nowMs ?? Date.now()) / 1000) + MANIFEST_STATE_TTL_SECONDS,
    }),
  ).toString("base64url");
  const secret = options.secret ?? serverEnv().BETTER_AUTH_SECRET;
  return `${payload}.${stateMac(payload, secret).toString("base64url")}`;
}

/** Returns creation visibility only for a verified, unexpired user/session binding. */
export function readManifestState(
  state: string,
  binding: ManifestStateBinding,
  options: { nowMs?: number; secret?: string } = {},
): { public: boolean } | null {
  const [payload, mac, extra] = state.split(".");
  if (!payload || !mac || extra !== undefined) return null;
  const secret = options.secret ?? serverEnv().BETTER_AUTH_SECRET;
  const expected = stateMac(payload, secret);
  const given = Buffer.from(mac, "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let decoded;
  try {
    decoded = statePayloadSchema.safeParse(
      jsonValueSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8"))),
    );
  } catch {
    return null;
  }
  if (!decoded.success) return null;
  const nowSeconds = Math.floor((options.nowMs ?? Date.now()) / 1000);
  const expectedSid = Buffer.from(sessionHash(binding.sessionId), "hex");
  const givenSid = Buffer.from(decoded.data.sid, "hex");
  const valid =
    decoded.data.exp > nowSeconds &&
    decoded.data.uid === binding.userId &&
    givenSid.length === expectedSid.length &&
    timingSafeEqual(givenSid, expectedSid);
  return valid ? { public: decoded.data.public } : null;
}

/** True only for an untampered, unexpired state minted for this user and session. */
export function verifyManifestState(
  state: string,
  binding: ManifestStateBinding,
  options: { nowMs?: number; secret?: string } = {},
): boolean {
  return readManifestState(state, binding, options) !== null;
}

/* ——— Code conversion ——— */

const conversionSchema = z.object({
  id: z.number().int().positive(),
  slug: z.string().min(1),
  name: z.string().min(1),
  client_id: z.string().min(1),
  client_secret: z.string().min(1),
  webhook_secret: z.string().min(1).nullable().optional(),
  pem: z.string().min(1),
  html_url: z.url(),
  owner: z.object({ login: z.string().min(1), type: z.enum(["User", "Organization"]) }),
  permissions: z.record(z.string(), z.string()).default({}),
  events: z.array(z.string()).default([]),
});

export type GithubAppConversion = z.infer<typeof conversionSchema>;

/** `POST /app-manifests/{code}/conversions`. The code is single-use and expires after an hour. */
export async function exchangeGithubAppManifestCode(
  code: string,
  deps: { fetch?: FetchImpl; apiOrigin?: string } = {},
): Promise<GithubAppConversion> {
  if (!/^[A-Za-z0-9_-]{1,256}$/.test(code)) throw new GithubAppApiError("manifest conversion", 400);
  const fetchImpl = deps.fetch ?? ((input, init) => fetch(input, init));
  const response = await fetchImpl(
    `${deps.apiOrigin ?? GITHUB_API_ORIGIN}/app-manifests/${code}/conversions`,
    {
      method: "POST",
      headers: { accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" },
      signal: AbortSignal.timeout(15_000),
      redirect: "error",
    },
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new GithubAppApiError("manifest conversion", response.status);
  }
  return conversionSchema.parse(jsonValueSchema.parse(await response.json()));
}

/** Encrypts the secrets and inserts the row. False when a config already exists. */
export async function storeGithubAppConversion(
  db: AppDbOrTx,
  conversion: GithubAppConversion,
  createdByUserId: string,
  now: Date = new Date(),
  isPublic = false,
): Promise<boolean> {
  const value: GithubAppSettingValue = {
    public: isPublic,
    appId: conversion.id,
    slug: conversion.slug,
    name: conversion.name,
    clientId: conversion.client_id,
    ownerLogin: conversion.owner.login,
    ownerType: conversion.owner.type,
    htmlUrl: conversion.html_url,
    permissions: conversion.permissions,
    events: conversion.events,
    createdByUserId,
    createdAt: now.toISOString(),
    clientSecretCiphertext: encryptGithubAppSecret("clientSecret", conversion.client_secret),
    privateKeyCiphertext: encryptGithubAppSecret("privateKey", conversion.pem),
    webhookSecretCiphertext: conversion.webhook_secret
      ? encryptGithubAppSecret("webhookSecret", conversion.webhook_secret)
      : null,
  };
  return db.transaction(async (tx) => {
    const inserted = await tx
      .insert(instanceSettings)
      .values({ key: "github_app", value, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: instanceSettings.key })
      .returning();
    if (inserted.length === 1) await bumpAuthConfigRevision(tx);
    return inserted.length === 1;
  });
}
