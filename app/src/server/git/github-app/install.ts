import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, gt, lt, sql } from "drizzle-orm";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import { jsonValueSchema } from "@/lib/json-value";
import {
  ForgeLinkMissingError,
  ForgeLinkNeedsReauthError,
  getForgeUserAccessToken,
} from "@/server/auth/forge-user-token";
import type { AppDb } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import { accounts, githubAppInstallStates, members } from "@/server/db/schema";
import type { ForgeTokenMinter } from "../forge-token-minter";
import type { FetchImpl } from "./client";
import { loadGithubAppCredentials } from "./config";
import {
  InstallationSyncError,
  syncInstallation,
  type SyncInstallationInput,
} from "./installation-sync";
import {
  GithubUserTokenRejectedError,
  githubOperationSignal,
  listUserInstallationIds,
  listUserInstallations,
} from "./installations";
import { GITHUB_WEB_ORIGIN } from "./urls";

export const INSTALL_STATE_TTL_SECONDS = 30 * 60;
const STATE_LABEL = "unc/github-app-install-state/v1";

/** Codes carried back to the browser as `githubApp=<code>`. */
export type GithubAppReturnCode =
  | "installed"
  | "install_requested"
  | "linked"
  | "link_failed"
  | "invalid_state"
  | "forbidden"
  | "not_configured"
  | "invalid_installation"
  | "link_required"
  | "link_reauth"
  | "installation_not_accessible"
  | "verification_failed"
  | "bound_elsewhere"
  | "sync_conflict";

const statePayloadSchema = z
  .object({
    v: z.literal(1),
    aid: z.string().min(1),
    uid: z.string().min(1),
    sid: z.string().regex(/^[0-9a-f]{64}$/),
    nonce: z.string().min(16),
    exp: z.number().int(),
  })
  .strict();

type InstallStatePayload = z.infer<typeof statePayloadSchema>;

function stateMac(payload: string, secret: string): Buffer {
  return createHmac("sha256", secret).update(`${STATE_LABEL}\0${payload}`).digest();
}

export function installSessionHash(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

/**
 * Deletes the account's expired states, stores a fresh nonce and returns the
 * GitHub install URL carrying the signed state.
 */
export async function startGithubAppInstall(
  db: AppDb,
  input: { accountId: string; userId: string; sessionId: string; slug: string },
  options: { nowMs?: number; secret?: string } = {},
): Promise<string> {
  const nowMs = options.nowMs ?? Date.now();
  const nonce = randomBytes(24).toString("base64url");
  const sid = installSessionHash(input.sessionId);
  const exp = Math.floor(nowMs / 1000) + INSTALL_STATE_TTL_SECONDS;
  await db.transaction(async (tx) => {
    await tx
      .delete(githubAppInstallStates)
      .where(
        and(
          eq(githubAppInstallStates.accountId, input.accountId),
          lt(githubAppInstallStates.expiresAt, new Date(nowMs)),
        ),
      );
    await tx.insert(githubAppInstallStates).values({
      nonce,
      accountId: input.accountId,
      userId: input.userId,
      sessionHash: sid,
      expiresAt: new Date(exp * 1000),
    });
  });
  const payload: InstallStatePayload = {
    v: 1,
    aid: input.accountId,
    uid: input.userId,
    sid,
    nonce,
    exp,
  };
  const encoded = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const secret = options.secret ?? serverEnv().BETTER_AUTH_SECRET;
  const state = `${encoded}.${stateMac(encoded, secret).toString("base64url")}`;
  return `${GITHUB_WEB_ORIGIN}/apps/${encodeURIComponent(input.slug)}/installations/new?state=${encodeURIComponent(state)}`;
}

/** The payload of an untampered, unexpired state bound to this session, else null. */
export function verifyInstallState(
  state: string,
  binding: { userId: string; sessionId: string },
  options: { nowMs?: number; secret?: string } = {},
): InstallStatePayload | null {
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
  const expectedSid = Buffer.from(installSessionHash(binding.sessionId), "hex");
  const givenSid = Buffer.from(decoded.data.sid, "hex");
  if (
    decoded.data.exp <= nowSeconds ||
    decoded.data.uid !== binding.userId ||
    givenSid.length !== expectedSid.length ||
    !timingSafeEqual(givenSid, expectedSid)
  ) {
    return null;
  }
  return decoded.data;
}

export interface GithubAppSetupCallbackInput {
  db: AppDb;
  session: { userId: string; sessionId: string } | null;
  installationId: string | null;
  setupAction: string | null;
  state: string | null;
  github?: { minter?: ForgeTokenMinter; fetch?: FetchImpl; apiOrigin?: string };
  /** Test seams forwarded to the bind sync. */
  syncHooks?: SyncInstallationInput["hooks"];
  nowMs?: number;
  onVerifiedReturn?: (path: string, accountId: string) => Promise<string>;
}

function returnPath(code: GithubAppReturnCode, accountSlug: string | null, login?: string) {
  const query = new URLSearchParams();
  if (accountSlug) {
    query.set("accountSlug", accountSlug);
    query.set("settings", "org-integrations");
  }
  query.set("githubApp", code);
  if (login) query.set("githubAppLogin", login);
  return `/home?${query.toString()}`;
}

async function isAccountAdmin(
  db: Pick<AppDb, "select">,
  userId: string,
  accountId: string,
): Promise<boolean> {
  const [row] = await db
    .select({ role: members.role })
    .from(members)
    .where(and(eq(members.userId, userId), eq(members.organizationId, accountId)))
    .limit(1);
  return row?.role === "admin" || row?.role === "owner";
}

/**
 * GitHub's setup URL return. Every refusal writes no installation row.
 * Returns the in-app path to redirect to.
 */
export async function handleGithubAppSetupCallback(
  input: GithubAppSetupCallbackInput,
): Promise<string> {
  if (input.state === null) {
    logSetupReason("missing_state");
    const path = githubAppConnectPath(input.installationId);
    if (!input.session) {
      logSetupReason("no_session");
      // Re-enter after login so onboarding admission can route the same hint.
      const resume = new URLSearchParams();
      if (parseGithubInstallationId(input.installationId) !== null)
        resume.set("installation_id", String(parseGithubInstallationId(input.installationId)));
      const callback = `/api/integrations/github-app/setup${resume.size ? `?${resume.toString()}` : ""}`;
      return `/login?next=${encodeURIComponent(callback)}`;
    }
    return path;
  }
  const { session } = input;
  if (!session) {
    logSetupReason("no_session");
    return returnPath("invalid_state", null);
  }
  const payload = verifyInstallState(input.state, session, { nowMs: input.nowMs });
  if (!payload) {
    logSetupReason("bad_state");
    return returnPath("invalid_state", null);
  }
  const noncePredicate = and(
    eq(githubAppInstallStates.nonce, payload.nonce),
    eq(githubAppInstallStates.accountId, payload.aid),
    eq(githubAppInstallStates.userId, payload.uid),
    eq(githubAppInstallStates.sessionHash, payload.sid),
    gt(githubAppInstallStates.expiresAt, sql`now()`),
  );
  const pending = await input.db
    .select({ nonce: githubAppInstallStates.nonce })
    .from(githubAppInstallStates)
    .where(noncePredicate)
    .limit(1);
  if (pending.length === 0) {
    logSetupReason("nonce_missing");
    return returnPath("invalid_state", null);
  }
  const [account] = await input.db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, payload.aid))
    .limit(1);
  const slug = account?.slug ?? null;
  const finish = (path: string) => input.onVerifiedReturn?.(path, payload.aid) ?? path;
  const fail = (code: GithubAppReturnCode) => finish(returnPath(code, slug));
  if (!slug || !(await isAccountAdmin(input.db, session.userId, payload.aid))) {
    return fail("forbidden");
  }
  if (!(await loadGithubAppCredentials(input.db))) return fail("not_configured");
  if (input.setupAction === "request") return fail("install_requested");
  const installationId = parseGithubInstallationId(input.installationId);
  if (installationId === null) return fail("invalid_installation");
  try {
    const outcome = await bindVerifiedGithubInstallation(input.db, {
      accountId: payload.aid,
      userId: session.userId,
      installationId,
      github: input.github ?? {},
      hooks: input.syncHooks,
      authorize: async (tx) => {
        const consumed = await tx.delete(githubAppInstallStates).where(noncePredicate).returning();
        if (consumed.length === 0) throw new InstallNonceMissingError();
      },
    });
    logSetupReason("bound");
    return await finish(returnPath("installed", slug, outcome.targetLogin));
  } catch (error) {
    if (error instanceof InstallNonceMissingError) {
      logSetupReason("nonce_missing");
      return returnPath("invalid_state", null);
    }
    if (error instanceof GithubInstallationConnectError) return await fail(error.code);
    throw error;
  }
}

export function parseGithubInstallationId(value: string | null): number | null {
  if (!value || !/^[1-9][0-9]{0,15}$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

/** A selection hint carries no binding authority. */
export function githubAppConnectPath(installationId: string | null, base = "/home"): string {
  const query = new URLSearchParams();
  if (base === "/home") query.set("settings", "org-integrations");
  query.set("githubApp", "connect");
  if (parseGithubInstallationId(installationId) !== null)
    query.set("installationId", String(parseGithubInstallationId(installationId)));
  return `${base}?${query.toString()}`;
}

function logSetupReason(
  reason: "missing_state" | "no_session" | "bad_state" | "nonce_missing" | "bound",
) {
  console.info("[github-app] setup", { reason });
}

class InstallNonceMissingError extends Error {}

export class GithubInstallationConnectError extends Error {
  constructor(readonly code: GithubAppReturnCode) {
    super(code);
  }
}

async function installationUserToken(
  db: AppDb,
  userId: string,
  github: SyncInstallationInput["github"],
) {
  try {
    return await getForgeUserAccessToken(db, userId, "github", {
      minRemaining: 60_000,
      ...(github.minter ? { minter: github.minter } : {}),
    });
  } catch (error) {
    throw new GithubInstallationConnectError(
      error instanceof ForgeLinkMissingError
        ? "link_required"
        : error instanceof ForgeLinkNeedsReauthError
          ? "link_reauth"
          : "verification_failed",
    );
  }
}

export async function visibleGithubInstallations(
  db: AppDb,
  userId: string,
  github: SyncInstallationInput["github"],
) {
  const token = await installationUserToken(db, userId, github);
  try {
    return await listUserInstallations(token, { ...github, signal: githubOperationSignal() });
  } catch (error) {
    throw new GithubInstallationConnectError(
      error instanceof GithubUserTokenRejectedError ? "link_reauth" : "verification_failed",
    );
  }
}

/** Both entry points prove user access before the App-token sync can bind. */
export async function bindVerifiedGithubInstallation(
  db: AppDb,
  input: {
    accountId: string;
    userId: string;
    installationId: number;
    github: SyncInstallationInput["github"];
    hooks?: SyncInstallationInput["hooks"];
    authorize?: NonNullable<SyncInstallationInput["bind"]>["authorize"];
  },
) {
  if (!(await isAccountAdmin(db, input.userId, input.accountId)))
    throw new GithubInstallationConnectError("forbidden");
  if (!(await loadGithubAppCredentials(db)))
    throw new GithubInstallationConnectError("not_configured");
  const token = await installationUserToken(db, input.userId, input.github);
  let visible: Set<number>;
  try {
    visible = await listUserInstallationIds(token, {
      ...input.github,
      signal: githubOperationSignal(),
    });
  } catch (error) {
    throw new GithubInstallationConnectError(
      error instanceof GithubUserTokenRejectedError ? "link_reauth" : "verification_failed",
    );
  }
  if (!visible.has(input.installationId))
    throw new GithubInstallationConnectError("installation_not_accessible");
  try {
    const outcome = await syncInstallation(db, {
      installationId: input.installationId,
      trigger: "bind",
      bind: {
        accountId: input.accountId,
        userId: input.userId,
        authorize: async (tx) => {
          if (!(await isAccountAdmin(tx, input.userId, input.accountId)))
            throw new GithubInstallationConnectError("forbidden");
          await input.authorize?.(tx);
        },
      },
      github: input.github,
      hooks: input.hooks,
    });
    if (outcome.kind === "bound") return outcome;
    throw new GithubInstallationConnectError(
      outcome.kind === "bound_elsewhere"
        ? "bound_elsewhere"
        : outcome.kind === "gone"
          ? "installation_not_accessible"
          : "verification_failed",
    );
  } catch (error) {
    if (error instanceof Error && isUniqueViolation(error))
      throw new GithubInstallationConnectError("bound_elsewhere");
    if (error instanceof InstallationSyncError)
      throw new GithubInstallationConnectError(
        error.reason === "conflict" ? "sync_conflict" : "verification_failed",
      );
    throw error;
  }
}
