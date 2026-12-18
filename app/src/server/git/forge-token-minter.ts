import { forgeE2eAppFetch } from "@/server/e2e/forge-network";
import { createHash } from "node:crypto";
import { InstallationTokenCache } from "./github-app/installation-token-cache";
import { z } from "zod";
import { jsonValueSchema } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { readGitlabComOAuthCredentials } from "@/server/integrations/gitlab-instance/config";
import { loadGitlabInstance } from "@/server/integrations/gitlab-instance/storage";
import { readPrivateForgeHosts } from "@/server/network/private-forge-host-settings";
import type { PrivateForgeHosts } from "@/server/network/private-forge-hosts";
import { fencedSend, publicFetch, type SendFence } from "@/server/network/public-fetch";
import {
  forgeOAuthEndpoints,
  forgeOAuthRedirectUri,
  forgeOAuthFetchOptions,
} from "@/server/auth/forge-oauth-endpoints";
import { getDb } from "@/server/db/client";
import {
  readWebhookSigner,
  loadGithubAppCredentials,
  type GithubAppCredentials,
} from "./github-app/config";
import {
  GithubAppClient,
  GithubAppNotConfiguredError,
  githubAppFetchOptions,
  type GithubAppClientDeps,
  type GithubAppHookDeliveryPage,
  type GithubAppInstallation,
  type GithubAppMetadata,
  type InstallationToken,
  type InstallationTokenOptions,
} from "./github-app/client";

/** `credential_accounts.provider_id` of a forge link. */
export type ForgeOAuthProvider = "github" | "gitlab" | `gitlab:${string}`;

export interface ForgeUserToken {
  /** The OAuth client that issued this token. */
  clientId: string;
  accessToken: string;
  refreshToken: string | null;
  accessTokenExpiresAt: Date | null;
  refreshTokenExpiresAt: Date | null;
  /** Raw response scope; null when the response omits it. */
  scope: string | null;
}

/** The secret and endpoints remain inside the minter that resolved this handle. */
export interface ResolvedForgeOAuthClient {
  readonly provider: ForgeOAuthProvider;
  /** Public OAuth client identifier. */
  readonly clientId: string;
}

interface OAuthClientCredentials {
  clientId: string;
  clientSecret: string;
  tokenUrl: string;
  redirectUri: string;
  fetchOptions: ReturnType<typeof forgeOAuthFetchOptions>;
}

export class ForgeProviderNotConfiguredError extends Error {
  constructor() {
    super("Forge OAuth provider is not configured");
    this.name = "ForgeProviderNotConfiguredError";
  }
}

/** Fixed messages and typed flags only. Provider bodies and transport errors stay out. */
export class ForgeOAuthTokenError extends Error {
  constructor(
    readonly reason: "request_failed" | "invalid_response" | "rejected",
    readonly reauthRequired = false,
    readonly status: number | null = null,
  ) {
    super(`Forge OAuth token request failed: ${reason}`);
    this.name = "ForgeOAuthTokenError";
  }
}

/**
 * The only way the control plane obtains forge tokens it did not receive from
 * a user's browser. Implementations hold the App key or OAuth client secrets;
 * callers receive short-lived tokens only. The in-app implementation below
 * reads them from `instance_settings` or env; a separate minting service can
 * implement the same interface.
 */
export interface ForgeTokenMinter {
  /** Live diagnostic App capabilities; optional for remote minters without metadata support. */
  getApp?(
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<GithubAppMetadata>;
  /**
   * Installation token for one GitHub App installation, optionally narrowed.
   * `signal` bounds this caller's wait only; issuance shared with other
   * callers continues.
   */
  mintInstallationToken(
    installationId: number,
    options?: InstallationTokenOptions,
    signal?: AbortSignal,
  ): Promise<InstallationToken>;
  /** `GET /app/installations/{id}` with the App JWT; null when GitHub answers 404. */
  getInstallation(
    installationId: number,
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<GithubAppInstallation | null>;
  /** One page of the App's webhook deliveries, newest first. Metadata only. */
  listAppHookDeliveries(
    cursor: string | null,
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<GithubAppHookDeliveryPage>;
  /** Ask GitHub to redeliver one App webhook delivery. */
  redeliverAppHookDelivery(
    deliveryId: number,
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<void>;
  /** Resolve config before acquiring a credential-account lock. The handle contains no serializable secrets. */
  resolveOAuthClient(
    provider: ForgeOAuthProvider,
    db?: AppDbOrTx,
  ): Promise<ResolvedForgeOAuthClient>;
  /** OAuth authorization-code exchange for a user link. */
  exchangeOAuthCode(input: {
    provider: ForgeOAuthProvider;
    code: string;
    redirectUri: string;
    codeVerifier?: string;
  }): Promise<ForgeUserToken>;
  /** Refresh of a user link's token. Refresh tokens can be single-use. */
  refreshOAuthToken(input: {
    client: ResolvedForgeOAuthClient;
    refreshToken: string;
  }): Promise<ForgeUserToken>;
}

const tokenResponseSchema = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).nullable().optional(),
  expires_in: z.number().int().nonnegative().max(2_147_483_647).nullable().optional(),
  refresh_token_expires_in: z.number().int().nonnegative().max(2_147_483_647).nullable().optional(),
  scope: z.string().nullable().optional(),
});
const tokenErrorSchema = z.object({ error: z.string() });
const reauthErrors = new Set([
  "invalid_grant",
  "invalid_token",
  "bad_refresh_token",
  "expired_token",
  "revoked_token",
]);

export interface InAppForgeTokenMinterDeps extends GithubAppClientDeps {
  db?: AppDb;
  loadCredentials?: () => Promise<GithubAppCredentials | null>;
}

/**
 * `work`, or `signal.reason` once the signal aborts first. The work itself is
 * not cancelled: other callers may share it.
 */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      reject(signal.reason as Error);
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error: Error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function fencedGithubAppFetch(input: string, init: RequestInit, sendFence: SendFence) {
  if (process.env.UNC_FORGE_FAKE === "1")
    return fencedSend(sendFence, () => {
      const fake = forgeE2eAppFetch(input, init);
      if (!fake) throw new Error("Missing GitHub App fixture");
      return fake;
    });
  return publicFetch(input, init, { ...githubAppFetchOptions(input), sendFence });
}

export class InAppForgeTokenMinter implements ForgeTokenMinter {
  private readonly oauthClients = new WeakMap<ResolvedForgeOAuthClient, OAuthClientCredentials>();
  private client: {
    identity: string;
    generation?: string;
    client: GithubAppClient;
    tokens: InstallationTokenCache;
  } | null = null;

  constructor(private readonly deps: InAppForgeTokenMinterDeps = {}) {}

  /** One client per App identity, so a learned clock offset survives across calls. */
  private async githubApp(): Promise<NonNullable<InAppForgeTokenMinter["client"]>> {
    const credentials: (GithubAppCredentials & { generation?: string }) | null = this.deps
      .loadCredentials
      ? await this.deps.loadCredentials()
      : await readWebhookSigner(this.deps.db ?? getDb());
    if (!credentials) {
      this.client = null;
      throw new GithubAppNotConfiguredError();
    }
    const identity = createHash("sha256")
      .update(
        JSON.stringify([
          credentials.generation,
          credentials.source,
          credentials.appId,
          credentials.slug,
          credentials.clientId,
          credentials.clientSecret,
          credentials.privateKey,
          credentials.webhookSecret,
        ]),
      )
      .digest("hex");
    const cached = this.client;
    if (cached?.identity === identity) {
      return cached;
    }
    const client = new GithubAppClient(credentials, {
      ...this.deps,
      apiOrigin: this.deps.apiOrigin ?? new URL(forgeOAuthEndpoints("github").userUrl).origin,
      fencedFetch: this.deps.fetch ? undefined : fencedGithubAppFetch,
      fetch:
        this.deps.fetch ??
        ((input, init) =>
          forgeE2eAppFetch(input, init) ?? publicFetch(input, init, githubAppFetchOptions(input))),
    });
    this.client = {
      identity,
      generation: credentials.generation,
      client,
      tokens: new InstallationTokenCache(),
    };
    return this.client;
  }

  async mintInstallationToken(
    installationId: number,
    options?: InstallationTokenOptions,
    signal?: AbortSignal,
  ): Promise<InstallationToken> {
    signal?.throwIfAborted();
    const app = await untilAborted(this.githubApp(), signal);
    // An aborted caller never joins or starts the shared POST.
    signal?.throwIfAborted();
    if (options?.mintFence)
      return untilAborted(app.client.mintInstallationToken(installationId, options), signal);
    const miss = options?.mintOnMiss;
    return untilAborted(
      app.tokens.mint(
        installationId,
        options ?? {},
        () =>
          app.client.mintInstallationToken(
            installationId,
            miss ? { ...options, mintOnMiss: (send) => miss(send, app.generation) } : options,
          ),
        this.deps.now,
      ),
      signal,
    );
  }

  async getApp(
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<GithubAppMetadata> {
    return (await this.githubApp()).client.getApp(signal, fence);
  }

  async getInstallation(
    installationId: number,
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<GithubAppInstallation | null> {
    return (await this.githubApp()).client.getInstallation(installationId, signal, fence);
  }

  async listAppHookDeliveries(
    cursor: string | null,
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<GithubAppHookDeliveryPage> {
    return (await this.githubApp()).client.listHookDeliveries(cursor, signal, fence);
  }

  async redeliverAppHookDelivery(
    deliveryId: number,
    signal?: AbortSignal,
    fence?: InstallationTokenOptions["mintFence"],
  ): Promise<void> {
    await (await this.githubApp()).client.redeliverHookDelivery(deliveryId, signal, fence);
  }

  async resolveOAuthClient(
    provider: ForgeOAuthProvider,
    db?: AppDbOrTx,
  ): Promise<ResolvedForgeOAuthClient> {
    let credentials: { clientId: string; clientSecret: string } | null;
    let host: string | undefined;
    let rules: PrivateForgeHosts = [];
    if (provider === "github") {
      credentials = await (
        this.deps.loadCredentials ?? (() => loadGithubAppCredentials(db ?? this.deps.db ?? getDb()))
      )();
    } else if (provider === "gitlab") {
      credentials = readGitlabComOAuthCredentials();
    } else {
      const executor = db ?? this.deps.db ?? getDb();
      const instance = await loadGitlabInstance(executor, provider.slice(7));
      credentials = instance
        ? { clientId: instance.applicationId, clientSecret: instance.clientSecret }
        : null;
      host = instance?.host;
      if (instance) rules = (await readPrivateForgeHosts(executor)).rules;
    }
    if (!credentials) throw new ForgeProviderNotConfiguredError();
    const client = Object.freeze({ provider, clientId: credentials.clientId });
    const tokenUrl = forgeOAuthEndpoints(provider, host).tokenUrl;
    this.oauthClients.set(client, {
      clientId: credentials.clientId,
      clientSecret: credentials.clientSecret,
      tokenUrl,
      fetchOptions: forgeOAuthFetchOptions(provider, tokenUrl, rules),
      redirectUri: forgeOAuthRedirectUri(provider),
    });
    return client;
  }

  async exchangeOAuthCode(input: {
    provider: ForgeOAuthProvider;
    code: string;
    redirectUri: string;
    codeVerifier?: string;
  }): Promise<ForgeUserToken> {
    const client = await this.resolveOAuthClient(input.provider);
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: input.code,
      redirect_uri: input.redirectUri,
    });
    if (input.codeVerifier !== undefined) body.set("code_verifier", input.codeVerifier);
    return this.requestOAuthToken(client, body);
  }

  /** HTTP only. No provider config or pooled-DB access happens here. */
  async refreshOAuthToken(input: {
    client: ResolvedForgeOAuthClient;
    refreshToken: string;
  }): Promise<ForgeUserToken> {
    const credentials = this.oauthClients.get(input.client);
    if (!credentials) throw new ForgeOAuthTokenError("request_failed");
    const body = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: input.refreshToken,
    });
    if (input.client.provider !== "github") body.set("redirect_uri", credentials.redirectUri);
    return this.requestOAuthToken(input.client, body);
  }

  private async requestOAuthToken(
    client: ResolvedForgeOAuthClient,
    body: URLSearchParams,
  ): Promise<ForgeUserToken> {
    const credentials = this.oauthClients.get(client);
    if (!credentials) throw new ForgeOAuthTokenError("request_failed");
    body.set("client_id", credentials.clientId);
    body.set("client_secret", credentials.clientSecret);
    let response: Response;
    let text: string;
    try {
      response = await (
        this.deps.fetch ?? ((input, init) => publicFetch(input, init, credentials.fetchOptions))
      )(credentials.tokenUrl, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body,
      });
      text = await response.text();
    } catch {
      throw new ForgeOAuthTokenError("request_failed");
    }
    let payload: ReturnType<typeof tokenResponseSchema.safeParse>;
    try {
      const json = jsonValueSchema.parse(JSON.parse(text));
      const rejected = tokenErrorSchema.safeParse(json);
      if (rejected.success)
        throw new ForgeOAuthTokenError(
          "rejected",
          reauthErrors.has(rejected.data.error),
          response.status,
        );
      payload = tokenResponseSchema.safeParse(json);
    } catch (error) {
      if (error instanceof ForgeOAuthTokenError) throw error;
      throw new ForgeOAuthTokenError(
        response.ok ? "invalid_response" : "rejected",
        response.status === 401,
        response.status,
      );
    }
    if (!response.ok)
      throw new ForgeOAuthTokenError("rejected", response.status === 401, response.status);
    if (!payload.success) throw new ForgeOAuthTokenError("invalid_response");
    const token = payload.data;
    const now = (this.deps.now ?? Date.now)();
    return {
      clientId: credentials.clientId,
      accessToken: token.access_token,
      refreshToken: token.refresh_token ?? null,
      accessTokenExpiresAt:
        token.expires_in == null ? null : new Date(now + token.expires_in * 1000),
      refreshTokenExpiresAt:
        token.refresh_token_expires_in == null
          ? null
          : new Date(now + token.refresh_token_expires_in * 1000),
      scope: token.scope ?? null,
    };
  }
}

let defaultMinter: ForgeTokenMinter | null = null;

/** Process default minter. */
export function getForgeTokenMinter(): ForgeTokenMinter {
  defaultMinter ??= new InAppForgeTokenMinter();
  return defaultMinter;
}
