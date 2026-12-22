import { createSendWitness, isLockContention } from "@/server/task-state/effects/lock-contention";
import { CoverageChangedError } from "../coverage-changed-error";
import { createPrivateKey } from "node:crypto";
import { SignJWT } from "jose";
import { z } from "zod";
import { jsonValueSchema, type JsonValue } from "@/lib/json-value";
import { forgeE2eAppFetch } from "@/server/e2e/forge-network";
import { readBoundedRequestBody } from "@/server/api/bounded-body";
import { forgeOAuthFetchOptions, forgeOAuthTestOrigin } from "@/server/auth/forge-oauth-endpoints";
import { fencedSend, type SendFence, type PublicFetchOptions } from "@/server/network/public-fetch";
import type { GithubAppCredentials } from "./config";
import { GITHUB_API_ORIGIN } from "./urls";

/** GitHub refuses an App JWT whose lifetime exceeds 10 minutes. */
export const GITHUB_APP_JWT_BACKDATE_SECONDS = 60;
export const GITHUB_APP_JWT_LIFETIME_SECONDS = 600;
/** A 401 with a server clock further than this from ours re-signs once with the offset. */
export const GITHUB_APP_CLOCK_SKEW_RETRY_SECONDS = 30;
const REQUEST_TIMEOUT_MS = 15_000;
/**
 * Response cap for every GitHub REST call the App makes. A token response
 * scoped to hundreds of repositories carries full repository objects and
 * passes 1 MiB, as does a 100-item list page.
 */
export const GITHUB_APP_MAX_BODY_BYTES = 4 * 1024 * 1024;

/** `publicFetch` limits for a GitHub REST call: forge destination rules with the App body cap. */
export function githubAppFetchOptions(input: string): PublicFetchOptions {
  return { ...forgeOAuthFetchOptions("github", input), maxBodyBytes: GITHUB_APP_MAX_BODY_BYTES };
}

export type FetchImpl = (input: string, init: RequestInit) => Promise<Response>;

export class GithubAppNotConfiguredError extends Error {
  constructor() {
    super("GitHub App is not configured");
    this.name = "GithubAppNotConfiguredError";
  }
}

// A status alone cannot distinguish a refusal from an interrupted reply.
async function readReply(response: Response, operation: string) {
  try {
    const body = await readBoundedRequestBody(response, {
      maxBytes: GITHUB_APP_MAX_BODY_BYTES,
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    const length = response.headers.get("content-length");
    if (
      length === null ||
      response.headers.has("content-encoding") ||
      Buffer.byteLength(body) === Number(length)
    )
      return body;
  } catch {
    // Do not retain response or stream details.
  }
  throw new GithubAppApiError(operation, response.status, 60_000);
}

function secondaryLimit(body: string): boolean {
  if (Buffer.byteLength(body) > 16 * 1024) return false;
  try {
    const result = z.object({ message: z.string() }).safeParse(JSON.parse(body));
    return result.success && /secondary rate limit/i.test(result.data.message);
  } catch {
    return false;
  }
}

// Only retain the wait duration, never the response headers or body.
function throttleDelay(response: Response, now: number): number | null {
  const { status, headers } = response;
  if (status !== 403 && status !== 429) return null;
  const exhausted = headers.get("x-ratelimit-remaining") === "0";
  const retry = headers.get("retry-after");
  if (status === 403 && !exhausted && !retry) return null;
  const date = Date.parse(headers.get("date") ?? "");
  const base = Number.isFinite(date) ? date : now;
  const reset = exhausted ? Number(headers.get("x-ratelimit-reset")) * 1000 - base : 0;
  const wait = retry && !/^\d+$/.test(retry) ? Date.parse(retry) - base : Number(retry) * 1000;
  const delay = Math.max(
    Number.isSafeInteger(reset) ? reset : 0,
    Number.isSafeInteger(wait) ? wait : 0,
  );
  return delay > 0 ? delay : 60_000;
}

/** `operation` is a fixed label. Paths can carry single-use codes, so they stay out. */
export class GithubAppApiError extends Error {
  constructor(
    readonly operation: string,
    readonly status: number,
    readonly retryAfterMs: number | null = null,
  ) {
    super(`GitHub ${operation} failed with HTTP ${String(status)}`);
    this.name = "GithubAppApiError";
  }
}

/** RS256 App JWT: `iss` = App id, `iat` backdated 60s, `exp` = iat + 600s. */
export async function createGithubAppJwt(input: {
  appId: number;
  privateKey: string;
  nowSeconds: number;
}): Promise<string> {
  const iat = Math.floor(input.nowSeconds) - GITHUB_APP_JWT_BACKDATE_SECONDS;
  return new SignJWT({})
    .setProtectedHeader({ alg: "RS256", typ: "JWT" })
    .setIssuer(String(input.appId))
    .setIssuedAt(iat)
    .setExpirationTime(iat + GITHUB_APP_JWT_LIFETIME_SECONDS)
    .sign(createPrivateKey(input.privateKey));
}

export interface GithubAppClientDeps {
  fetch?: FetchImpl;
  fencedFetch?: (input: string, init: RequestInit, fence: SendFence) => Promise<Response>;
  /** Milliseconds since the epoch. */
  now?: () => number;
  apiOrigin?: string;
}

const appMetadataSchema = z.object({
  id: z.number().int(),
  slug: z.string(),
  name: z.string(),
  client_id: z.string().optional(),
  html_url: z.url(),
  owner: z.object({ login: z.string(), type: z.string() }).nullable(),
  permissions: z.record(z.string(), z.string()),
  events: z.array(z.string()),
});

export type GithubAppMetadata = z.infer<typeof appMetadataSchema>;

const installationTokenSchema = z.object({
  token: z.string().min(1),
  expires_at: z.iso.datetime({ offset: true }),
  permissions: z.record(z.string(), z.string()).default({}),
  repository_selection: z.enum(["all", "selected"]).optional(),
  repositories: z.array(z.object({ id: z.number().int() })).optional(),
});

function assertInstallationId(installationId: number): void {
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new RangeError("installationId must be a positive integer");
  }
}

/** The `rel="next"` target of a GitHub `Link` header. */
export function parseNextLink(link: string | null): string | null {
  if (!link) return null;
  for (const part of link.split(",")) {
    const match = /^\s*<([^>]+)>\s*;\s*rel="next"\s*$/.exec(part);
    if (match?.[1]) return match[1];
  }
  return null;
}

const installationSchema = z.object({
  id: z.number().int().positive(),
  account: z.object({ login: z.string().min(1), type: z.string() }).nullable(),
  target_type: z.string().optional(),
  repository_selection: z.enum(["all", "selected"]),
  suspended_at: z.string().nullable().optional(),
  permissions: z.record(z.string(), z.string()).optional(),
});

/** The installation fields unc stores from GitHub's installation object. */
export interface GithubAppInstallation {
  id: number;
  targetLogin: string;
  targetType: "User" | "Organization";
  repositorySelection: "all" | "selected";
  suspendedAt: string | null;
  suspensionExplicit?: boolean;
  permissions?: Record<string, string>;
}

export function parseGithubAppInstallation(value: JsonValue): GithubAppInstallation {
  const parsed = installationSchema.parse(value);
  const type = parsed.account?.type ?? parsed.target_type;
  if (!parsed.account) throw new Error("GitHub installation has no target account");
  return {
    ...(parsed.suspended_at === undefined ? { suspensionExplicit: false } : {}),
    id: parsed.id,
    targetLogin: parsed.account.login,
    targetType: type === "Organization" ? "Organization" : "User",
    repositorySelection: parsed.repository_selection,
    suspendedAt: parsed.suspended_at ?? null,
    ...(parsed.permissions ? { permissions: parsed.permissions } : {}),
  };
}

const hookDeliverySchema = z.object({
  id: z.number().int().positive(),
  guid: z.string().min(1),
  delivered_at: z.string(),
  redelivery: z.boolean(),
  status_code: z.number().int(),
  event: z.string(),
  action: z.string().nullable().optional(),
  installation_id: z.number().int().nullable().optional(),
});

export type GithubAppHookDelivery = z.infer<typeof hookDeliverySchema>;

export interface GithubAppHookDeliveryPage {
  deliveries: GithubAppHookDelivery[];
  nextCursor: string | null;
}

export interface InstallationTokenOptions {
  /** Caller-specific proof: this mint cannot share a request or result. */
  mintFence?: SendFence;
  /** Ordinary scope: only the cache miss owner authorizes each physical POST. */
  mintOnMiss?: (send: () => void, generation?: string) => Promise<void>;
  /** Local cache partition only, never sent to GitHub. */
  binding?: import("./installation-binding").InstallationBinding;
  fresh?: boolean;
  repositoryIds?: readonly number[];
  permissions?: Readonly<Record<string, "read" | "write">>;
}

export interface InstallationToken {
  token: string;
  expiresAt: Date;
  permissions: Record<string, string>;
  repositorySelection: "all" | "selected" | null;
  repositoryIds: number[] | null;
}

/**
 * App-authenticated REST calls against api.github.com. Holds the clock offset
 * learned from a skewed 401 for the life of the instance.
 */
export class GithubAppClient {
  private readonly fetchImpl: FetchImpl;
  private readonly fencedFetch: GithubAppClientDeps["fencedFetch"];
  private readonly now: () => number;
  private readonly apiOrigin: string;
  private clockOffsetSeconds = 0;

  constructor(
    private readonly credentials: Pick<GithubAppCredentials, "appId" | "privateKey">,
    deps: GithubAppClientDeps = {},
  ) {
    this.fencedFetch = deps.fencedFetch;
    this.fetchImpl =
      deps.fetch ?? ((input, init) => forgeE2eAppFetch(input, init) ?? fetch(input, init));
    this.now = deps.now ?? Date.now;
    this.apiOrigin = deps.apiOrigin ?? forgeOAuthTestOrigin() ?? GITHUB_API_ORIGIN;
  }

  appJwt(): Promise<string> {
    return createGithubAppJwt({
      appId: this.credentials.appId,
      privateKey: this.credentials.privateKey,
      nowSeconds: this.now() / 1000 + this.clockOffsetSeconds,
    });
  }

  private async send(
    method: string,
    path: string,
    body: object | undefined,
    signal: AbortSignal | undefined,
    fence?: SendFence,
  ) {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const url = `${this.apiOrigin}${path}`;
    const init: RequestInit = {
      method,
      headers: {
        accept: "application/vnd.github+json",
        authorization: `Bearer ${await this.appJwt()}`,
        "x-github-api-version": "2022-11-28",
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      redirect: "error",
    };
    if (!fence) return this.fetchImpl(url, init);
    if (this.fencedFetch) return this.fencedFetch(url, init, fence);
    return fencedSend(fence, () => this.fetchImpl(url, init));
  }

  /** A 401 under clock skew is retried once with a JWT re-signed on GitHub's clock. */
  async requestAsApp(operation: string, method: string, path: string, body?: object) {
    return (await this.requestAsAppWithHeaders(operation, method, path, body)).json;
  }

  private async requestAsAppWithHeaders(
    operation: string,
    method: string,
    path: string,
    body?: object,
    signal?: AbortSignal,
    fence?: SendFence,
  ) {
    const request = async () => {
      const response = await this.send(method, path, body, signal, fence);
      const delay = throttleDelay(response, this.now());
      if (delay !== null) {
        void response.body?.cancel().catch(() => undefined);
        throw new GithubAppApiError(operation, response.status, delay);
      }
      return { response, text: await readReply(response, operation) };
    };
    let { response, text } = await request();
    if (response.status === 401) {
      const serverMs = Date.parse(response.headers.get("date") ?? "");
      if (Number.isFinite(serverMs)) {
        const offset = Math.round((serverMs - this.now()) / 1000);
        if (Math.abs(offset) > GITHUB_APP_CLOCK_SKEW_RETRY_SECONDS) {
          this.clockOffsetSeconds = offset;
          ({ response, text } = await request());
        }
      }
    }
    if (!response.ok) {
      const retryAfterMs = response.status === 403 && secondaryLimit(text) ? 60_000 : null;
      throw new GithubAppApiError(operation, response.status, retryAfterMs);
    }
    return {
      json: text.length === 0 ? null : jsonValueSchema.parse(JSON.parse(text)),
      headers: response.headers,
    };
  }

  /** `GET /app/installations/{id}`. Returns null on 404: the installation no longer exists. */
  async getInstallation(
    installationId: number,
    signal?: AbortSignal,
    fence?: SendFence,
  ): Promise<GithubAppInstallation | null> {
    assertInstallationId(installationId);
    try {
      const { json } = await this.requestAsAppWithHeaders(
        "installation lookup",
        "GET",
        `/app/installations/${String(installationId)}`,
        undefined,
        signal,
        fence,
      );
      return parseGithubAppInstallation(json);
    } catch (error) {
      if (error instanceof GithubAppApiError && error.status === 404 && error.retryAfterMs === null)
        return null;
      throw error;
    }
  }

  /** One page of `GET /app/hook/deliveries`, newest first. */
  async listHookDeliveries(
    cursor: string | null,
    signal?: AbortSignal,
    fence?: SendFence,
  ): Promise<GithubAppHookDeliveryPage> {
    const query = new URLSearchParams({ per_page: "100" });
    if (cursor) query.set("cursor", cursor);
    const { json, headers } = await this.requestAsAppWithHeaders(
      "hook deliveries",
      "GET",
      `/app/hook/deliveries?${query.toString()}`,
      undefined,
      signal,
      fence,
    );
    const next = parseNextLink(headers.get("link"));
    return {
      deliveries: z.array(hookDeliverySchema).parse(json),
      nextCursor: next ? new URL(next).searchParams.get("cursor") : null,
    };
  }

  /** `POST /app/hook/deliveries/{id}/attempts`. GitHub answers 202 and redelivers asynchronously. */
  async redeliverHookDelivery(
    deliveryId: number,
    signal?: AbortSignal,
    fence?: SendFence,
  ): Promise<void> {
    if (!Number.isSafeInteger(deliveryId) || deliveryId <= 0) {
      throw new RangeError("deliveryId must be a positive integer");
    }
    await this.requestAsAppWithHeaders(
      "hook redelivery",
      "POST",
      `/app/hook/deliveries/${String(deliveryId)}/attempts`,
      undefined,
      signal,
      fence,
    );
  }

  async getApp(signal?: AbortSignal, fence?: SendFence): Promise<GithubAppMetadata> {
    return appMetadataSchema.parse(
      (await this.requestAsAppWithHeaders("app lookup", "GET", "/app", undefined, signal, fence))
        .json,
    );
  }

  async mintInstallationToken(
    installationId: number,
    options: InstallationTokenOptions = {},
  ): Promise<InstallationToken> {
    assertInstallationId(installationId);
    const body = {
      ...(options.repositoryIds ? { repository_ids: [...options.repositoryIds] } : {}),
      ...(options.permissions ? { permissions: { ...options.permissions } } : {}),
    };
    const fence = options.mintFence ?? options.mintOnMiss;
    // publicFetch sanitizes transport errors. Recover pre-send local refusals
    // inside the shared mint so every waiter sees the same retry classification.
    let refusal: Error | undefined;
    const guard: SendFence | undefined = fence
      ? async (send) => {
          const witness = createSendWitness();
          try {
            await fence(() => {
              witness.sendStarted = true;
              send();
            });
          } catch (error) {
            if (
              !witness.sendStarted &&
              error instanceof Error &&
              (error instanceof CoverageChangedError || isLockContention(error))
            )
              refusal = error;
            throw error;
          }
        }
      : undefined;
    const response = await this.requestAsAppWithHeaders(
      "installation token",
      "POST",
      `/app/installations/${String(installationId)}/access_tokens`,
      body,
      undefined,
      guard,
    ).catch((error: Error) => {
      throw refusal ?? error;
    });
    const parsed = installationTokenSchema.parse(response.json);
    return {
      token: parsed.token,
      expiresAt: new Date(parsed.expires_at),
      permissions: parsed.permissions,
      repositorySelection: parsed.repository_selection ?? null,
      repositoryIds: parsed.repositories ? parsed.repositories.map((repo) => repo.id) : null,
    };
  }
}
