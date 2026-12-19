import type { GitProvider } from "@/server/db/schema";
import type { providerPublicFailureCodes } from "@/server/engine/chat-failure-copy";
import {
  GITHUB_APP_ADMINISTRATION_READ_MESSAGE,
  signedCommitsBaseMessage,
} from "@/lib/connection-label";
type ProviderPublicCode = (typeof providerPublicFailureCodes)[number];

interface WireProviderErrorOptions {
  wireDetail?: { httpStatus?: number; message?: string; providerClass?: string };
  wireProvider?: GitProvider;
  /** The runtime certified that no mutating request of the operation was sent. */
  mutationUnsent?: boolean;
}

export class GitProviderError extends Error {
  readonly statusCode: number | null;
  readonly errorClass: string | null;
  readonly wireDetail: WireProviderErrorOptions["wireDetail"];
  readonly wireProvider: GitProvider | undefined;
  readonly publicCode: ProviderPublicCode | undefined;
  readonly mutationUnsent: boolean;

  constructor(
    message: string,
    statusCode: number | null = null,
    errorClass: string | null = null,
    options?: ErrorOptions & WireProviderErrorOptions & { publicCode?: ProviderPublicCode },
  ) {
    super(message, options);
    this.name = "GitProviderError";
    this.statusCode = statusCode;
    this.errorClass = errorClass;
    this.publicCode = options?.publicCode;
    this.wireDetail = options?.wireDetail;
    this.wireProvider = options?.wireProvider;
    this.mutationUnsent = options?.mutationUnsent ?? false;
  }
}

/** A registered generation no longer accepts new credential snapshots. */
export class CredentialKeyRetiredError extends GitProviderError {
  constructor() {
    super("Credential key is retired or retirement was requested", null, "credential_key_retired");
    this.name = "CredentialKeyRetiredError";
  }
}

/** Frozen connection evidence cannot authorize a different credential revision. */
export class FrozenForgeAuthorityStaleError extends GitProviderError {
  constructor() {
    super("Frozen forge authority changed", null, "invalid");
    this.name = "FrozenForgeAuthorityStaleError";
  }
}

/** A project hook changed before an owned registration mutation could dispatch. */
export class WebhookRegistrationChangedError extends GitProviderError {
  constructor() {
    super("Project webhook changed during registration", null, "conflict");
    this.name = "WebhookRegistrationChangedError";
  }
}

/**
 * Thrown when the project row moved out from under a registration — the repo
 * was re-pointed (or another registration landed) between the snapshot this
 * call read and its write. The freshly created hook is deleted before this
 * throws — and if that delete itself fails, the hook is reported through
 * {@link reportOrphanedWebhook} rather than dropped. The caller only has to
 * tell the user to try again against the current repository.
 */
export class WebhookTargetChangedError extends Error {
  constructor() {
    super(
      "The project's repository changed while the webhook was being registered — reopen settings and register again.",
    );
    this.name = "WebhookTargetChangedError";
  }
}

/** A definitive throttle refusal. The operation's mutation did not take effect. */
export class GitProviderRateLimitedError extends GitProviderError {
  constructor(
    message: string,
    statusCode = 429,
    publicCode?: ProviderPublicCode,
    wire?: WireProviderErrorOptions,
  ) {
    super(message, statusCode, "rate_limited", { publicCode, ...wire });
    this.name = "GitProviderRateLimitedError";
  }
}

/**
 * The provider answered the merge mutation itself with a refusal, so nothing
 * merged. Adapters throw it only from the merge request: a status read before
 * or after it throws a plain `GitProviderError`, whose outcome stays unknown.
 */
export class GitProviderMergeRefusedError extends GitProviderError {
  declare readonly statusCode: number;
  /** The provider's own explanation from the response body, when it sent one. */
  readonly providerMessage: string | null;

  constructor(
    message: string,
    statusCode: number,
    providerMessage: string | null,
    publicCode?: ProviderPublicCode,
    wire?: WireProviderErrorOptions,
  ) {
    super(message, statusCode, null, { publicCode, ...wire });
    this.name = "GitProviderMergeRefusedError";
    this.providerMessage = providerMessage;
  }
}

/**
 * The merge was refused because another push moved the target branch while it
 * was in flight. Nothing merged; the same merge may be sent again.
 */
export class GitProviderMergeRacedError extends GitProviderMergeRefusedError {
  constructor(
    message: string,
    statusCode: number,
    providerMessage: string | null,
    publicCode?: ProviderPublicCode,
    wire?: WireProviderErrorOptions,
  ) {
    super(message, statusCode, providerMessage, publicCode, wire);
    this.name = "GitProviderMergeRacedError";
  }
}

/**
 * The provider's own read before the merge found the pull request targeting
 * another branch than the one the merge was authorized into. No merge was sent.
 */
export class GitProviderMergeTargetChangedError extends GitProviderError {
  constructor(message: string, wire?: WireProviderErrorOptions) {
    super(message, null, "merge_target_changed", { ...wire, mutationUnsent: true });
    this.name = "GitProviderMergeTargetChangedError";
  }
}

/** Cause-chain depth checked by {@link isTransientNetworkError}; guards cyclic causes. */
const NETWORK_CAUSE_DEPTH = 8;

/**
 * A request that never got a provider answer: undici/Octokit connect
 * timeouts, `fetch failed`, `ECONNRESET`/`ECONNREFUSED`, or an aborted or
 * timed-out signal. The undici message looks like `Connect Timeout Error
 * (attempted address: api.github.com:443, timeout: 10000ms)`, or `fetch
 * failed` with the socket error as `cause`, so the cause chain is checked too.
 */
export function isTransientNetworkError(e: Error): boolean {
  // `cause` is declared `unknown`; only an Error cause is followed.
  let current: Error | null | undefined = e;
  for (let depth = 0; depth < NETWORK_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    if (current.name === "AbortError" || current.name === "TimeoutError") return true;
    const msg = `${current.name}: ${current.message}`.toLowerCase();
    if (msg.includes("connect timeout") || msg.includes("fetch failed")) return true;
    if (msg.includes("econnreset") || msg.includes("econnrefused")) return true;
    if (msg.includes("undici")) return true;
    current = (current as Error & { cause?: Error | null | undefined }).cause;
  }
  return false;
}

/** GitHub App installations do not administer per-project webhooks. */
export class WebhookAdminUnavailableError extends GitProviderError {
  constructor() {
    super(
      "A personal access token is required to administer this repository's webhook",
      null,
      "invalid",
    );
    this.name = "WebhookAdminUnavailableError";
  }
}

/** The installation or issued token confirms the missing branch-protection permission. */
export class GithubAppAdministrationReadRequiredError extends GitProviderError {
  constructor() {
    super(GITHUB_APP_ADMINISTRATION_READ_MESSAGE, 403, "forbidden");
    this.name = "GithubAppAdministrationReadRequiredError";
  }
}

/** GitHub refused to mint the installation token (422): the installation lacks a requested permission. */
export class GithubAppTokenRefusedError extends GitProviderError {
  constructor() {
    super("GitHub App installation token refused", 422, "invalid");
    this.name = "GithubAppTokenRefusedError";
  }
}

export class ProjectRepositoryMismatchError extends GitProviderError {
  constructor() {
    super("Project repository changed during operation", null, "invalid");
    this.name = "ProjectRepositoryMismatchError";
  }
}
export class ProviderCredentialBindingError extends GitProviderError {
  constructor() {
    super("Repository credential binding changed", null, "invalid");
    this.name = "ProviderCredentialBindingError";
  }
}
export class RepositoryIdLookupUnavailableError extends GitProviderError {
  constructor() {
    super("Runtime cannot resolve repository identity", null, "invalid");
    this.name = "RepositoryIdLookupUnavailableError";
  }
}

/** A caller must report this preparation refusal under its own exact-operation key. */
export class RepositoryIdentityPreparationError extends GitProviderError {
  readonly repositoryPreparationFailure = true;
  readonly preparationReason: "identity_unverified" | "mismatch" | "access";
  readonly preparationDisposition:
    | "access"
    | "transient"
    | "wait"
    | "unit"
    | "unknown"
    | "ambiguous";
  constructor(
    cause: Error,
    disposition: "access" | "transient" | "wait" | "unit" | "unknown" | "ambiguous" = "access",
  ) {
    super(
      "Repository identity preparation failed",
      null,
      disposition === "transient" ? "transient" : "invalid",
      { cause },
    );
    this.preparationDisposition = disposition;
    this.name = "RepositoryIdentityPreparationError";
    this.preparationReason =
      cause instanceof RepositoryIdLookupUnavailableError
        ? "identity_unverified"
        : cause instanceof ProjectRepositoryMismatchError
          ? "mismatch"
          : "access";
  }
}

export class SignedCommitsRequiredError extends GitProviderError {
  constructor(branch: string) {
    super(signedCommitsBaseMessage(branch));
  }
}

/** Both endpoints answered: one requires signatures, the other rejected credentials. */
export class SigningCredentialRefusal extends GitProviderError {
  constructor() {
    super("GitHub rejected the signing policy credential.", 401, "unauthorized");
  }
}

export class HookTeardownPending extends Error {
  /** The earliest backoff a pending target waits for; null when another caller holds it. */
  readonly notBefore: Date | null;
  constructor(notBefore: Date | null = null) {
    super("Repository webhook cleanup is still running");
    this.name = "HookTeardownPending";
    this.notBefore = notBefore;
  }
}
