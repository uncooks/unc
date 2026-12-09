import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { hostedKbsSchema } from "@/lib/kbs-account-key";
import { subdomainsEnabled } from "@/lib/tenant-host";
import { HOSTED_KBS_AUTHORITY, sameKbsTrustAnchor } from "@/lib/hosted-kbs-anchor";
import { validateAdditionalAuthOrigins } from "@/server/auth/trusted-origins";
import { readGitlabComOAuthCredentials } from "@/server/integrations/gitlab-instance/config";
import { requireSigningSecret } from "@/server/lib/signing-secret";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import { uncCloudSeamOrigin } from "@/server/unc-cloud/origin";
import { parseTrustedProxyCidrs } from "@/server/runtime/ws-admission";
import { accountSubdomainsEnv } from "@/server/routing/url-policy";
import path from "path";
import { z } from "zod";

const optionalEnv = (value: string | undefined) => (value === "" ? undefined : value);
const nonblankEnv = (value: string | undefined) => (value?.trim() ? value : undefined);

const envBoolean = (fallback: boolean) =>
  z
    .enum(["true", "false", "1", "0"])
    .optional()
    .transform((value) => (value === undefined ? fallback : value === "true" || value === "1"));
const storageEndpoint = z
  .url()
  .refine((value) => {
    const url = new URL(value);
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  })
  .optional();

const serverEnvSchema = z
  .object({
    UNC_REDIS_URL: z
      .url()
      .refine((value) => /^rediss?:\/\//.test(value))
      .optional(),
    UNC_REDIS_PREFIX: z
      .string()
      .regex(/^[a-zA-Z0-9:_-]{1,128}$/)
      .default("unc"),
    UNC_MAX_AGENT_FILE_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER)
      .default(1073741824),
    FILE_STORAGE_BACKEND: z.enum(["local", "s3"]).default("local"),
    FILE_STORAGE_PROXY_PREVIEWS: envBoolean(false),
    S3_ENDPOINT: storageEndpoint,
    S3_PUBLIC_ENDPOINT: storageEndpoint,
    S3_BUCKET: z.string().min(1).optional(),
    S3_REGION: z.string().min(1).optional(),
    S3_FORCE_PATH_STYLE: envBoolean(true),
    AWS_ACCESS_KEY_ID: z.string().min(1).optional(),
    AWS_SECRET_ACCESS_KEY: z.string().min(1).optional(),
    S3_DOWNLOAD_URL_TTL_SECONDS: z.coerce.number().int().min(1).max(3600).default(300),
    S3_PREVIEW_URL_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(3600),
    DATABASE_URL: z.url().optional(),
    GITLAB_COM_OAUTH_CLIENT_ID: z.string().optional(),
    GITLAB_COM_OAUTH_CLIENT_SECRET: z.string().optional(),
    /** Validated by server/kbs/master-key.ts independently of this schema. */
    LOCAL_KBS_MASTER_KEY: z.string().optional(),
    UNC_HOSTED_KBS: z
      .string()
      .optional()
      .transform((value) => (value ? hostedKbsSchema.parse(JSON.parse(value)) : undefined))
      .refine(
        (value) =>
          !value ||
          !HOSTED_KBS_AUTHORITY ||
          (value.url === HOSTED_KBS_AUTHORITY.url &&
            sameKbsTrustAnchor(value.trustAnchor, HOSTED_KBS_AUTHORITY.trustAnchor)),
        "UNC_HOSTED_KBS must match the published hosted authority",
      ),
    UNC_HARDENED_LAUNCH_KEY: z.string().optional(),
    BETTER_AUTH_SECRET: z.string().min(32, "BETTER_AUTH_SECRET must be at least 32 characters"),
    UNC_PUBLIC_URL: z.string(),
    UNC_ACCOUNT_SUBDOMAINS: accountSubdomainsEnv,
    NODE_ENV: z.enum(["development", "test", "production"]).optional(),
    UNC_CLOUD_ACCESS: z.string().optional(),
    UNC_CLOUD_URL: z
      .string()
      .refine(
        (value) => e2eFixturesEnabled() && uncCloudSeamOrigin(value) !== null,
        "Test-only override: set E2E_DB and use an HTTPS origin on 127.0.0.1 or localhost with an explicit port",
      )
      .optional(),
    DO_NOT_TRACK: z.string().optional(),
    UNC_TELEMETRY_ENDPOINT: z.string().optional(),
    UNC_DEPLOY_MODE: z.string().optional(),
    KUBERNETES_SERVICE_HOST: z.string().optional(),
    UPLOADS_DIR: z
      .string()
      .optional()
      // Resolved at runtime. Unannotated, Turbopack traces the whole project for this call.
      .transform((val) =>
        path.resolve(/* turbopackIgnore: true */ process.cwd(), val ?? "./uploads"),
      ),
    UPLOADS_MAX_FILE_BYTES: z.coerce
      .number()
      .int()
      .positive()
      .optional()
      .transform((val) => val ?? 25 * 1024 * 1024),
    /**
     * Base URL the **runtime** uses to download upload files via `AttachUploads`.
     * This is a server-to-server URL, not the browser-facing public URL.
     *
     * When the runtime is co-located with the control plane (same machine),
     * set this to `http://127.0.0.1:<port>` to bypass hairpin-NAT issues that
     * prevent the runtime from reaching its own public hostname.
     *
     * Delivery code falls back to `UNC_PUBLIC_URL` when unset.
     */
    RUNTIME_UPLOAD_ORIGIN: z.url().optional(),
    /**
     * Base hostname for preview subdomains, e.g. `app.example.com`.
     * When set, agent dev-server previews are served from `<agentId>.<PREVIEW_BASE_HOST>`.
     * Requires wildcard DNS (`*.<PREVIEW_BASE_HOST>`) and a wildcard TLS cert in
     * production.  For local development `*.localhost` resolves without extra DNS.
     * When unset, derive the preview hostname from UNC_PUBLIC_URL.
     */
    PREVIEW_BASE_HOST: z.string().optional(),
    /**
     * HS256 secret for signing preview session tokens and tunnel tokens.
     * Falls back to BETTER_AUTH_SECRET when not set (min 32 chars, which satisfies
     * the 16-char minimum required here).
     */
    PREVIEW_JWT_SECRET: z.string().min(16).optional(),
    /**
     * Comma-separated CIDRs or addresses of reverse proxies in front of the
     * control plane. HTTP requests (including auth) and `/ws/runtime` upgrades
     * from one of them are attributed to the rightmost `X-Forwarded-For`
     * address outside the list. Unset: the TCP peer.
     */
    UNC_TRUSTED_PROXY_CIDRS: z
      .string()
      .optional()
      .transform((value, ctx) => {
        try {
          return parseTrustedProxyCidrs(value);
        } catch (err) {
          ctx.addIssue({
            code: "custom",
            message: err instanceof Error ? err.message : String(err),
          });
          return z.NEVER;
        }
      }),
    /**
     * VAPID public key (base64url) for Web Push — generated via
     * `npx web-push generate-vapid-keys`. Exposed to the client via the
     * `pushSubscriptions.getPublicKey` tRPC procedure.
     * All three VAPID_* vars must be set together; if any is absent, push
     * delivery is silently disabled (isPushConfigured() returns false).
     */
    UNC_PUSH_DECLARATIVE: z.enum(["0", "1"]).default("0"),
    VAPID_PUBLIC_KEY: z.string().min(1).optional(),
    /**
     * VAPID private key (base64url) for Web Push. Server-only; never sent
     * to the client.
     */
    VAPID_PRIVATE_KEY: z.string().min(1).optional(),
    /**
     * VAPID subject — must be a mailto: or https: URI identifying the push
     * sender (e.g. "mailto:admin@example.com"). Validated at startup so a
     * misconfigured value fails loudly rather than at first push send.
     */
    VAPID_SUBJECT: z
      .string()
      .refine((v) => v.startsWith("mailto:") || v.startsWith("https://"), {
        message: "VAPID_SUBJECT must start with 'mailto:' or 'https://'",
      })
      .optional(),
    /**
     * Email backend: `none` (default; email-dependent features stay off),
     * `log` (dev/e2e), `smtp`, or a name registered through
     * `registerEmailBackend` before `assertEmailBackend()` runs in server.ts.
     */
    EMAIL_BACKEND: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,63}$/)
      .default("none"),
    /** Sender address, e.g. `unc <unc@example.com>`. Required unless EMAIL_BACKEND=none. */
    EMAIL_FROM: z.string().min(3).optional(),
    SMTP_HOST: z.string().min(1).optional(),
    SMTP_PORT: z.coerce.number().int().min(1).max(65535).default(587),
    /** Implicit TLS. Unset: true on port 465, STARTTLS otherwise. */
    SMTP_SECURE: z.enum(["true", "false", "1", "0"]).optional(),
    SMTP_USER: z.string().min(1).optional(),
    SMTP_PASSWORD: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.EMAIL_BACKEND !== "none" && !env.EMAIL_FROM)
      ctx.addIssue({ code: "custom", path: ["EMAIL_FROM"], message: "Required to send email" });
    if (env.EMAIL_BACKEND === "smtp" && !env.SMTP_HOST)
      ctx.addIssue({ code: "custom", path: ["SMTP_HOST"], message: "Required for SMTP email" });
    if (env.SMTP_USER && !env.SMTP_PASSWORD)
      ctx.addIssue({ code: "custom", path: ["SMTP_PASSWORD"], message: "Required with SMTP_USER" });
    if (env.UNC_REDIS_URL && env.FILE_STORAGE_BACKEND !== "s3") {
      ctx.addIssue({
        code: "custom",
        path: ["FILE_STORAGE_BACKEND"],
        message: "UNC_REDIS_URL requires FILE_STORAGE_BACKEND=s3",
      });
    }
    if (env.FILE_STORAGE_BACKEND !== "s3") return;
    for (const key of [
      "S3_ENDPOINT",
      "S3_PUBLIC_ENDPOINT",
      "S3_BUCKET",
      "S3_REGION",
      "AWS_ACCESS_KEY_ID",
      "AWS_SECRET_ACCESS_KEY",
    ] as const) {
      if (!env[key])
        ctx.addIssue({ code: "custom", path: [key], message: "Required for S3 storage" });
    }
  });

export type ServerEnv = z.infer<typeof serverEnvSchema>;

function readServerEnv(): ServerEnv {
  readGitlabComOAuthCredentials();
  const result = serverEnvSchema.safeParse({
    UNC_REDIS_URL: optionalEnv(process.env.UNC_REDIS_URL),
    UNC_REDIS_PREFIX: optionalEnv(process.env.UNC_REDIS_PREFIX),
    UNC_MAX_AGENT_FILE_BYTES: optionalEnv(process.env.UNC_MAX_AGENT_FILE_BYTES),
    FILE_STORAGE_BACKEND: process.env.FILE_STORAGE_BACKEND,
    FILE_STORAGE_PROXY_PREVIEWS: process.env.FILE_STORAGE_PROXY_PREVIEWS,
    S3_ENDPOINT: optionalEnv(process.env.S3_ENDPOINT),
    S3_PUBLIC_ENDPOINT: optionalEnv(process.env.S3_PUBLIC_ENDPOINT),
    S3_BUCKET: optionalEnv(process.env.S3_BUCKET),
    S3_REGION: optionalEnv(process.env.S3_REGION),
    S3_FORCE_PATH_STYLE: process.env.S3_FORCE_PATH_STYLE,
    AWS_ACCESS_KEY_ID: optionalEnv(process.env.AWS_ACCESS_KEY_ID),
    AWS_SECRET_ACCESS_KEY: optionalEnv(process.env.AWS_SECRET_ACCESS_KEY),
    S3_DOWNLOAD_URL_TTL_SECONDS: process.env.S3_DOWNLOAD_URL_TTL_SECONDS,
    S3_PREVIEW_URL_TTL_SECONDS: process.env.S3_PREVIEW_URL_TTL_SECONDS,
    DATABASE_URL: process.env.DATABASE_URL,
    GITLAB_COM_OAUTH_CLIENT_ID: process.env.GITLAB_COM_OAUTH_CLIENT_ID,
    GITLAB_COM_OAUTH_CLIENT_SECRET: process.env.GITLAB_COM_OAUTH_CLIENT_SECRET,
    LOCAL_KBS_MASTER_KEY: process.env.LOCAL_KBS_MASTER_KEY,
    UNC_HOSTED_KBS: optionalEnv(process.env.UNC_HOSTED_KBS),
    UNC_HARDENED_LAUNCH_KEY: optionalEnv(process.env.UNC_HARDENED_LAUNCH_KEY),
    BETTER_AUTH_SECRET: requireSigningSecret(
      "BETTER_AUTH_SECRET",
      process.env.BETTER_AUTH_SECRET,
      32,
    ),
    UNC_PUBLIC_URL: resolvePublicOrigin(),
    UNC_ACCOUNT_SUBDOMAINS: process.env.UNC_ACCOUNT_SUBDOMAINS,
    NODE_ENV: process.env.NODE_ENV,
    UNC_CLOUD_ACCESS: process.env.UNC_CLOUD_ACCESS,
    UNC_CLOUD_URL: process.env.UNC_CLOUD_URL,
    DO_NOT_TRACK: nonblankEnv(process.env.DO_NOT_TRACK),
    UNC_TELEMETRY_ENDPOINT: nonblankEnv(process.env.UNC_TELEMETRY_ENDPOINT),
    UNC_DEPLOY_MODE: nonblankEnv(process.env.UNC_DEPLOY_MODE),
    KUBERNETES_SERVICE_HOST: nonblankEnv(process.env.KUBERNETES_SERVICE_HOST),
    UPLOADS_DIR: process.env.UPLOADS_DIR,
    UPLOADS_MAX_FILE_BYTES: process.env.UPLOADS_MAX_FILE_BYTES,
    RUNTIME_UPLOAD_ORIGIN: process.env.RUNTIME_UPLOAD_ORIGIN,
    PREVIEW_BASE_HOST: process.env.PREVIEW_BASE_HOST,
    PREVIEW_JWT_SECRET: process.env.PREVIEW_JWT_SECRET,
    UNC_TRUSTED_PROXY_CIDRS: process.env.UNC_TRUSTED_PROXY_CIDRS,
    UNC_PUSH_DECLARATIVE: process.env.UNC_PUSH_DECLARATIVE,
    VAPID_PUBLIC_KEY: process.env.VAPID_PUBLIC_KEY,
    VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY,
    VAPID_SUBJECT: process.env.VAPID_SUBJECT,
    EMAIL_BACKEND: optionalEnv(process.env.EMAIL_BACKEND),
    EMAIL_FROM: optionalEnv(process.env.EMAIL_FROM),
    SMTP_HOST: optionalEnv(process.env.SMTP_HOST),
    SMTP_PORT: optionalEnv(process.env.SMTP_PORT),
    SMTP_SECURE: optionalEnv(process.env.SMTP_SECURE),
    SMTP_USER: optionalEnv(process.env.SMTP_USER),
    SMTP_PASSWORD: optionalEnv(process.env.SMTP_PASSWORD),
  });
  if (!result.success) {
    const redisRequiresS3 = result.error.issues.some(
      (issue) => issue.message === "UNC_REDIS_URL requires FILE_STORAGE_BACKEND=s3",
    );
    const cloudOverride = result.error.issues.find(
      (issue) => issue.path[0] === "UNC_CLOUD_URL" && issue.code === "custom",
    );
    const fields = [...new Set(result.error.issues.map((issue) => issue.path.join(".")))];
    throw new Error(
      `${redisRequiresS3 ? "UNC_REDIS_URL requires FILE_STORAGE_BACKEND=s3. " : ""}Invalid server environment: ${fields.join(", ")}` +
        (cloudOverride ? `. UNC_CLOUD_URL: ${cloudOverride.message}` : ""),
    );
  }
  if (subdomainsEnabled(result.data)) validateAdditionalAuthOrigins(result.data.UNC_PUBLIC_URL);
  return result.data;
}

let cached: ServerEnv | null = null;

/** Validated server environment (singleton). */
export function serverEnv(): ServerEnv {
  cached ??= readServerEnv();
  return cached;
}

/** Reset cached env (tests). */
export function resetServerEnvCache(): void {
  cached = null;
}
