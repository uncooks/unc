import type { JsonValue } from "@/lib/json-value";
import { randomUUID } from "node:crypto";
import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import { bumpAuthConfigRevision } from "@/server/auth/auth-config-revision";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type { UncCloudSettingValue } from "@/server/db/json-types";
import { credentialAccounts, instanceSettings, uncCloudSync } from "@/server/db/schema";
import { dbNow } from "@/server/db/sql-clock";
import type { Tx } from "@/server/task-state/tx";
import { dialOutAllowed, uncCloudPublicOrigin, uncCloudUrl } from "./access";
import { DialOutDeniedError } from "./fetch";
import {
  assertUncCloudClientEnabled,
  uncCloudBasicAuthorization,
  uncCloudClientFetch,
  uncCloudVersionMetadata,
  UncCloudClientDisabledError,
} from "./client-fetch";
import {
  invalidClientErrorSchema,
  registrationExpiredErrorSchema,
  registrationRequestSchema,
  registrationResponseSchema,
  registrationRevokedErrorSchema,
  replaceOriginRequestSchema,
  replaceOriginResponseSchema,
  UNC_CLOUD_BASE_SCOPES,
  UNC_CLOUD_PATHS,
  verifyRegistrationResponseSchema,
} from "./protocol";
import {
  decryptUncCloudSettingSecret,
  encryptUncCloudSettingSecret,
  lockUncCloudSettingsForUpdate,
  readUncCloudSettings,
  uncCloudRegistrationBundle,
  writeUncCloudSettings,
  type UncCloudRegistrationBundle,
} from "./settings";
import { seedUncCloudSync, uncCloudSyncKey } from "./sync-row";

export const REGISTRATION_LEASE_MS = 60_000;
type InvalidReason = NonNullable<UncCloudSettingValue["registration_invalid_reason"]>;

/** @public Outcome of registration or reconciliation. */
export type UncCloudRegistrationResult =
  | { state: "active"; bundle: UncCloudRegistrationBundle }
  | { state: "registration_pending" | "registration_invalid" | "access" | "public_url" };

/** @public An explicit Re-register cannot replace a bundle while a lease holder settles it. */
export class UncCloudRegistrationInProgressError extends Error {
  constructor() {
    super("registration in progress");
    this.name = "UncCloudRegistrationInProgressError";
  }
}

/** @public Optional test transport uses the same client and dial-out checks as production. */
export interface UncCloudRegistrationOptions {
  transport?: NonNullable<Parameters<typeof uncCloudClientFetch>[3]>["transport"];
}

class LostRegistrationLease extends Error {}
const pending = { state: "registration_pending" } as const;
const invalid = { state: "registration_invalid" } as const;
const failed = { state: "registration_failed" } as const;
const registrationClock = sql`date_trunc('milliseconds', clock_timestamp())`;
const leaseExpiry = sql`${registrationClock} + make_interval(secs => ${REGISTRATION_LEASE_MS / 1_000})`;

async function acquireLease(db: AppDb): Promise<string | null> {
  assertUncCloudClientEnabled();
  await seedUncCloudSync(db);
  const token = randomUUID();
  const [row] = await db
    .update(uncCloudSync)
    .set({
      registrationLeaseToken: token,
      registrationLeaseExpiresAt: leaseExpiry,
    })
    .where(
      and(
        uncCloudSyncKey,
        or(
          isNull(uncCloudSync.registrationLeaseToken),
          lte(uncCloudSync.registrationLeaseExpiresAt, registrationClock),
        ),
      ),
    )
    .returning({ id: uncCloudSync.id });
  return row ? token : null;
}

function leaseOwned(token: string) {
  return and(uncCloudSyncKey, eq(uncCloudSync.registrationLeaseToken, token));
}

async function releaseLease(db: AppDbOrTx, token: string): Promise<void> {
  await db
    .update(uncCloudSync)
    .set({
      registrationLeaseToken: null,
      registrationLeaseExpiresAt: null,
    })
    .where(leaseOwned(token));
}

type RegistrationFence = Pick<UncCloudSettingValue, "client_id" | "pending_url">;

async function settle<T>(
  db: AppDb,
  token: string,
  expected: RegistrationFence,
  write: (tx: Tx, current: UncCloudSettingValue, at: Date) => Promise<T>,
  terminal = false,
): Promise<T> {
  assertUncCloudClientEnabled();
  return db.transaction(async (tx) => {
    const current = await lockUncCloudSettingsForUpdate(tx);
    const [lease] = await tx
      .select({
        expiresAt: uncCloudSync.registrationLeaseExpiresAt,
      })
      .from(uncCloudSync)
      .where(leaseOwned(token))
      .for("update");
    // Read the DB clock after both locks: lock waiting counts toward expiration.
    const {
      rows: [clock],
    } = await tx.execute<{ at: string }>(sql`SELECT ${registrationClock} AS at`);
    const at = new Date(clock?.at ?? "");
    if (
      !lease?.expiresAt ||
      !(lease.expiresAt > at) ||
      current.client_id !== expected.client_id ||
      current.pending_url !== expected.pending_url
    )
      throw new LostRegistrationLease();
    const result = await write(tx, current, at);
    if (terminal) await releaseLease(tx, token);
    return result;
  });
}

function registrationMetadata(origin: string) {
  return registrationRequestSchema.parse({
    redirect_uris: [`${origin}${UNC_CLOUD_PATHS.callback}`],
    client_name: "unc",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "client_secret_basic",
    scope: [...UNC_CLOUD_BASE_SCOPES, "unc.runtimes", "unc.uncover"].join(" "),
    software_id: "unc",
    ...uncCloudVersionMetadata(),
  });
}

function clearRegistration(settings: UncCloudSettingValue): UncCloudSettingValue {
  return {
    capabilities: settings.capabilities,
    capabilities_client_id: settings.capabilities_client_id,
    capabilities_fetched_at: settings.capabilities_fetched_at,
  };
}

async function armCapabilities(tx: Tx): Promise<void> {
  await tx
    .update(uncCloudSync)
    .set({ dueAt: dbNow(), retryNotBefore: null })
    .where(uncCloudSyncKey);
}

function requireBundle(settings: UncCloudSettingValue): UncCloudRegistrationBundle {
  const bundle = uncCloudRegistrationBundle(settings);
  if (!bundle) throw new Error("unc cloud registration is incomplete");
  return bundle;
}

async function readResponseBody(response: Response): Promise<JsonValue> {
  try {
    return (await response.json()) as JsonValue;
  } catch {
    return null;
  }
}

function invalidReason(status: number, body: JsonValue): InvalidReason | null {
  if (status === 401 && invalidClientErrorSchema.safeParse(body).success) return "invalid_client";
  if (status === 403 && registrationRevokedErrorSchema.safeParse(body).success) return "revoked";
  return null;
}

async function writeInvalid(
  tx: Tx,
  settings: UncCloudSettingValue,
  at: Date,
  reason: InvalidReason,
): Promise<void> {
  if (settings.registration_invalid_reason) return;
  await writeUncCloudSettings(tx, {
    ...settings,
    registration_invalid_reason: reason,
    registration_invalid_at: at.toISOString(),
  });
  await bumpAuthConfigRevision(tx);
}

/** @public Record a terminal refusal for the current client, after rolling back any credential transaction. */
export async function markRegistrationInvalid(
  db: AppDb,
  clientId: string,
  reason: InvalidReason,
): Promise<void> {
  assertUncCloudClientEnabled();
  await db.transaction(async (tx) => {
    const [invalidated] = await tx
      .update(instanceSettings)
      .set({
        value: sql`${instanceSettings.value} || jsonb_build_object(
        'registration_invalid_reason', ${reason}::text,
        'registration_invalid_at', ${registrationClock}
      )`,
        updatedAt: registrationClock,
      })
      .where(
        and(
          eq(instanceSettings.key, "unc_cloud"),
          sql`${instanceSettings.value}->>'client_id' = ${clientId}`,
          sql`${instanceSettings.value}->>'registration_invalid_reason' IS NULL`,
        ),
      )
      .returning({ key: instanceSettings.key });
    if (invalidated) await bumpAuthConfigRevision(tx);
  });
}

interface Operation {
  db: AppDb;
  token: string;
  origin: string;
  options: UncCloudRegistrationOptions;
}

async function registrationFetch(op: Operation, path: string, init: RequestInit) {
  try {
    return await uncCloudClientFetch("account", path, init, op.options);
  } catch (error) {
    if (error instanceof UncCloudClientDisabledError || error instanceof DialOutDeniedError)
      throw error;
    return null;
  }
}

async function register(op: Operation, expected: RegistrationFence, replace: boolean) {
  const response = await registrationFetch(op, UNC_CLOUD_PATHS.register, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(registrationMetadata(op.origin)),
  });
  if (!response) return null;
  const body = await readResponseBody(response);
  if (response.status !== 201) return null;
  const result = registrationResponseSchema.safeParse(body);
  if (!result.success) return null;
  try {
    uncCloudUrl(result.data.registration_client_uri);
  } catch {
    return null;
  }
  return settle(op.db, op.token, expected, async (tx, current, at) => {
    const { client_id, client_secret, registration_access_token, registration_client_uri } =
      result.data;
    const bundle: UncCloudRegistrationBundle = {
      ...(replace ? {} : clearRegistration(current)),
      registration_state: "pending",
      client_id,
      client_secret_enc: encryptUncCloudSettingSecret("client_secret_enc", client_secret),
      registration_access_token_enc: encryptUncCloudSettingSecret(
        "registration_access_token_enc",
        registration_access_token,
      ),
      registration_client_uri,
      registered_url: op.origin,
      registered_at: at.toISOString(),
    };
    await writeUncCloudSettings(tx, bundle);
    if (replace) {
      await tx.delete(credentialAccounts).where(eq(credentialAccounts.providerId, "unc_cloud"));
      await armCapabilities(tx);
    }
    await bumpAuthConfigRevision(tx);
    return bundle;
  });
}

function rejectedRegistration(
  response: Response,
  body: JsonValue,
  bundle: UncCloudRegistrationBundle,
) {
  if (
    bundle.registration_state === "pending" &&
    response.status === 410 &&
    registrationExpiredErrorSchema.safeParse(body).success
  )
    return { kind: "expired" } as const;
  const reason = invalidReason(response.status, body);
  return reason ? ({ kind: "invalid", reason } as const) : ({ kind: "pending" } as const);
}

async function replaceOrigin(op: Operation, bundle: UncCloudRegistrationBundle) {
  const staged = await settle(op.db, op.token, bundle, async (tx, current) => {
    if (current.registration_invalid_reason) return null;
    const settings = { ...current, pending_url: op.origin };
    await writeUncCloudSettings(tx, settings);
    return requireBundle(settings);
  });
  if (!staged) return { kind: "invalid_already" } as const;

  let uri: URL;
  try {
    uri = uncCloudUrl(staged.registration_client_uri);
  } catch {
    console.warn("[unc-cloud] registration management URI does not match the issuer");
    return { kind: "pending" } as const;
  }

  const secret = decryptUncCloudSettingSecret("client_secret_enc", staged.client_secret_enc);
  const rat = decryptUncCloudSettingSecret(
    "registration_access_token_enc",
    staged.registration_access_token_enc,
  );
  const request = replaceOriginRequestSchema.parse({
    ...registrationMetadata(op.origin),
    client_id: staged.client_id,
    client_secret: secret,
  });
  const response = await uncCloudClientFetch(
    "account",
    uri,
    {
      method: "PUT",
      headers: { Authorization: `Bearer ${rat}`, "Content-Type": "application/json" },
      body: JSON.stringify(request),
    },
    op.options,
  );
  const body = await readResponseBody(response);
  if (response.status !== 200) return { ...rejectedRegistration(response, body, staged), staged };
  const parsed = replaceOriginResponseSchema.safeParse(body);
  if (
    !parsed.success ||
    (parsed.data.client_id !== undefined && parsed.data.client_id !== staged.client_id) ||
    parsed.data.redirect_uris[0] !== request.redirect_uris[0]
  )
    return { kind: "pending" } as const;
  const nextUri = parsed.data.registration_client_uri;
  if (nextUri !== undefined) uncCloudUrl(nextUri);
  const updated = await settle(op.db, op.token, staged, async (tx, current) => {
    if (current.registration_invalid_reason) return null;
    const rat = parsed.data.registration_access_token;
    const next = requireBundle({
      ...current,
      registered_url: op.origin,
      pending_url: undefined,
      registration_client_uri: nextUri ?? current.registration_client_uri,
      registration_access_token_enc: rat
        ? encryptUncCloudSettingSecret("registration_access_token_enc", rat)
        : current.registration_access_token_enc,
    });
    await writeUncCloudSettings(tx, next);
    await bumpAuthConfigRevision(tx);
    return next;
  });
  return updated
    ? ({ kind: "updated", bundle: updated } as const)
    : ({ kind: "invalid_already" } as const);
}

async function verify(op: Operation, bundle: UncCloudRegistrationBundle) {
  const secret = decryptUncCloudSettingSecret("client_secret_enc", bundle.client_secret_enc);
  const response = await registrationFetch(op, UNC_CLOUD_PATHS.verify, {
    method: "POST",
    headers: { Authorization: uncCloudBasicAuthorization(bundle.client_id, secret) },
  });
  if (!response) return { kind: "pending" } as const;
  const body = await readResponseBody(response);
  if (response.status !== 200 || !verifyRegistrationResponseSchema.safeParse(body).success)
    return rejectedRegistration(response, body, bundle);
  const active = await settle(
    op.db,
    op.token,
    bundle,
    async (tx, current) => {
      if (current.registration_invalid_reason) return null;
      const next = requireBundle({ ...current, registration_state: "active" });
      await writeUncCloudSettings(tx, next);
      await armCapabilities(tx);
      await bumpAuthConfigRevision(tx);
      return next;
    },
    true,
  );
  return active
    ? ({ kind: "active", bundle: active } as const)
    : ({ kind: "invalid_already" } as const);
}

async function discardExpired(op: Operation, bundle: UncCloudRegistrationBundle) {
  return settle(op.db, op.token, bundle, async (tx, current) => {
    if (current.registration_state !== "pending" || current.registration_invalid_reason)
      return false;
    await writeUncCloudSettings(tx, clearRegistration(current));
    await bumpAuthConfigRevision(tx);
    return true;
  });
}

async function reconcileRegistration(
  op: Operation,
  bundle: UncCloudRegistrationBundle | null,
  retryExpired: boolean,
): Promise<UncCloudRegistrationResult> {
  for (let replacement = 0; bundle; replacement++) {
    let outcome: Awaited<ReturnType<typeof verify>> | undefined;
    if (bundle.pending_url !== undefined || bundle.registered_url !== op.origin) {
      const result = await replaceOrigin(op, bundle);
      if (result.kind === "updated") bundle = result.bundle;
      else {
        if ("staged" in result) bundle = result.staged;
        outcome = result;
      }
    }
    if (outcome === undefined) {
      if (bundle.registration_state === "active") return { state: "active", bundle };
      outcome = await verify(op, bundle);
    }
    switch (outcome.kind) {
      case "active":
        return { state: "active", bundle: outcome.bundle };
      case "pending":
        return pending;
      case "invalid_already":
        return invalid;
      case "invalid": {
        const { reason } = outcome;
        await settle(
          op.db,
          op.token,
          bundle,
          (tx, current, at) => writeInvalid(tx, current, at, reason),
          true,
        );
        return invalid;
      }
      case "expired":
        if (!retryExpired || replacement !== 0) return pending;
        if (!(await discardExpired(op, bundle))) return invalid;
        bundle = await register(op, {}, false);
        break;
    }
  }
  return pending;
}

async function runRegistration(op: Operation, mode: "ensure" | "maintenance") {
  const settings = await readUncCloudSettings(op.db);
  if (settings?.registration_invalid_reason) return invalid;
  let bundle = uncCloudRegistrationBundle(settings);
  if (!bundle) {
    if (mode === "maintenance" || settings?.client_id) return pending;
    bundle = await register(op, settings ?? {}, false);
  }
  return reconcileRegistration(op, bundle, true);
}

async function runReplacement(op: Operation) {
  const settings = await readUncCloudSettings(op.db);
  let bundle: UncCloudRegistrationBundle | null;
  try {
    bundle = await register(op, settings ?? {}, true);
  } catch (error) {
    if (error instanceof LostRegistrationLease) return failed;
    throw error;
  }
  if (!bundle) return failed;
  return reconcileRegistration(op, bundle, false);
}

async function withRegistrationLease<T>(
  db: AppDb,
  options: UncCloudRegistrationOptions,
  run: (op: Operation) => Promise<T>,
  explicitReplace = false,
): Promise<UncCloudRegistrationResult | T> {
  assertUncCloudClientEnabled();
  if (!dialOutAllowed("account")) return { state: "access" };
  const origin = uncCloudPublicOrigin();
  if (!origin) return { state: "public_url" };
  const token = await acquireLease(db);
  if (!token) {
    if (explicitReplace) throw new UncCloudRegistrationInProgressError();
    return pending;
  }
  try {
    return await run({ db, token, origin, options });
  } catch (error) {
    if (error instanceof LostRegistrationLease) return pending;
    throw error;
  } finally {
    await releaseLease(db, token);
  }
}

function logRegistrationFailure(): UncCloudRegistrationResult {
  console.warn("[unc-cloud] registration request failed");
  return pending;
}

/** @public Register if needed, or resume a committed pending bundle under the same identity. */
export async function ensureRegistration(db: AppDb, options: UncCloudRegistrationOptions = {}) {
  assertUncCloudClientEnabled();
  try {
    return await withRegistrationLease(db, options, (op) => runRegistration(op, "ensure"));
  } catch (error) {
    if (error instanceof UncCloudClientDisabledError) throw error;
    return logRegistrationFailure();
  }
}

/** Resume an existing registration during background discovery. */
export async function maintainRegistration(db: AppDb, options: UncCloudRegistrationOptions = {}) {
  assertUncCloudClientEnabled();
  if (!uncCloudRegistrationBundle(await readUncCloudSettings(db))) return null;
  return withRegistrationLease(db, options, (op) => runRegistration(op, "maintenance"));
}

/** @public Replace the instance identity and delete old links atomically before Verify. */
export function reregister(db: AppDb, options: UncCloudRegistrationOptions = {}) {
  return withRegistrationLease(db, options, runReplacement, true);
}
