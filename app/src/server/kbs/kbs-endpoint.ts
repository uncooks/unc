import { claimRuntimeAdmissionRow } from "@/server/runtime/runtime-row-lock";
import { createHmac, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";
import type { JsonValue } from "@/lib/json-value";
import { eq } from "drizzle-orm";
import { errors as joseErrors } from "jose";
import { z } from "zod";
import { base64UrlSchema, publicKeySchema } from "@/lib/sealed-secret";
import { getAdmissionDb, type AppDb } from "@/server/db/client";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { accounts, runtimes } from "@/server/db/schema";
import {
  withAdmissionTransaction,
  AdmissionBudgetExpiredError,
} from "@/server/runtime/admission-db";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { verifyApiKey } from "@/server/runtime/api-key-hash";
import {
  sharedSourceAdmission,
  resetSharedSourceAdmissionForTests,
} from "@/server/runtime/source-admission";
import type { RuntimeSignalContext } from "@/server/runtime/connection";
import { apiKeyHashDigest, signAdmissionToken, verifyAdmissionToken } from "./admission-token";
import { LocalKbsBroker } from "./key-broker";
import { KbsUnavailableError, requireMasterKey } from "./master-key";
import { runtimeKeySetDigest } from "./runtime-key-set";
import { StaleAdmissionError } from "./admission-errors";

type AdmissionContext = Pick<RuntimeSignalContext, "admissionDeadline" | "isSocketValid">;
const runtimeIdSchema = z.string().min(1).max(128);
const authSchema = z
  .object({
    version: z.literal("0.1.0"),
    tee: z.literal("unc-software"),
    "extra-params": z.object({ runtimeId: runtimeIdSchema }).strict(),
  })
  .strict();
export const kbsAttestSchema = z
  .object({
    "tee-pubkey": z
      .object({
        kty: z.literal("OKP"),
        crv: z.literal("X25519"),
        x: publicKeySchema,
      })
      .strict(),
    "tee-evidence": z
      .object({
        runtimeId: runtimeIdSchema,
        apiKey: z.string().min(1).max(2048),
        nonce: base64UrlSchema(32),
      })
      .strict(),
  })
  .strict();
const cookieSchema = z
  .object({
    runtimeId: runtimeIdSchema,
    nonce: base64UrlSchema(32),
    exp: z.number().int().positive(),
  })
  .strict();
type KbsSession = z.infer<typeof cookieSchema>;
type AttestBody = z.infer<typeof kbsAttestSchema>;
type KbsErrorCode =
  | "remote_kbs_account"
  | "session_expired"
  | "unauthorized"
  | "stale_admission"
  | "kbs_unavailable"
  | "busy"
  | "throttled"
  | "invalid_request"
  | "internal_server_error";
class KbsHttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: KbsErrorCode,
  ) {
    super(code);
  }
}

function cookieMac(payload: string): Buffer {
  const master = requireMasterKey();
  const key = Buffer.from(hkdfSync("sha256", master, Buffer.alloc(0), "unc/kbs-session/v1", 32));
  try {
    return createHmac("sha256", key).update(payload).digest();
  } finally {
    key.fill(0);
    master.fill(0);
  }
}

export function mintKbsSession(runtimeId: string): { cookie: string; nonce: string } {
  const session: KbsSession = {
    runtimeId,
    nonce: randomBytes(32).toString("base64url"),
    exp: Math.floor(Date.now() / 1000) + 60,
  };
  const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
  return { cookie: payload + "." + cookieMac(payload).toString("base64url"), nonce: session.nonce };
}

export function verifyKbsSession(cookie: string | undefined): KbsSession {
  if (!cookie || cookie.length > 1024) throw new KbsHttpError(401, "session_expired");
  const parts = cookie.split(".");
  const payload = parts[0];
  const mac = parts[1];
  if (parts.length !== 2 || !payload || !mac) throw new KbsHttpError(401, "session_expired");
  const decoded = base64UrlSchema(32).safeParse(mac);
  if (!decoded.success) throw new KbsHttpError(401, "session_expired");
  if (!timingSafeEqual(cookieMac(payload), Buffer.from(mac, "base64url")))
    throw new KbsHttpError(401, "session_expired");
  let session: KbsSession;
  try {
    session = cookieSchema.parse(JSON.parse(Buffer.from(payload, "base64url").toString("utf8")));
  } catch {
    throw new KbsHttpError(401, "session_expired");
  }
  if (session.exp <= Math.floor(Date.now() / 1000)) throw new KbsHttpError(401, "session_expired");
  // Software evidence carries the API key each time. Quote attesters require one-use nonces.
  return session;
}

export async function attestRuntime(db: AppDb, body: AttestBody, ctx: AdmissionContext) {
  const evidence = body["tee-evidence"];
  const [verified] = await withAdmissionTransaction(db, ctx, (tx) =>
    tx.select().from(runtimes).where(eq(runtimes.id, evidence.runtimeId)).limit(1),
  );
  if (!verified || !(await verifyApiKey(verified.apiKeyHash, evidence.apiKey)))
    throw new KbsHttpError(401, "unauthorized");
  return withAdmissionTransaction(db, ctx, async (tx) => {
    await lockRuntimeAuthorityGates(tx, [evidence.runtimeId], "update", { noWait: true });
    const runtime = await claimRuntimeAdmissionRow(tx, evidence.runtimeId);
    if (!runtime || runtime.apiKeyHash !== verified.apiKeyHash)
      throw new KbsHttpError(401, "unauthorized");
    const { accountId } = runtime;
    await assertLocalAccount(tx, accountId);
    await new LocalKbsBroker(tx).provisionAccount(tx, accountId);
    const fingerprint = await runtimeKeySetDigest(tx, runtime.id);
    if (fingerprint === null) throw new KbsHttpError(401, "unauthorized");
    const token = await signAdmissionToken({
      runtimeId: runtime.id,
      accountId,
      runtimePublicKey: body["tee-pubkey"].x,
      fingerprint,
      apiKeyHash: runtime.apiKeyHash,
    });
    return { token, accountId };
  });
}

export async function releaseRuntimeKeys(
  db: AppDb,
  token: string,
  accountId: string,
  ctx: AdmissionContext,
) {
  let claims;
  try {
    claims = await verifyAdmissionToken(token);
  } catch (error) {
    if (error instanceof KbsUnavailableError) throw error;
    const stale = error instanceof joseErrors.JWTExpired || error instanceof StaleAdmissionError;
    throw new KbsHttpError(stale ? 409 : 401, stale ? "stale_admission" : "unauthorized");
  }
  if (claims.account_id !== accountId) throw new KbsHttpError(401, "unauthorized");
  return withAdmissionTransaction(db, ctx, async (tx) => {
    await lockRuntimeAuthorityGates(tx, [claims.runtime_id], "update", { noWait: true });
    const runtime = await claimRuntimeAdmissionRow(tx, claims.runtime_id);
    if (
      !runtime ||
      runtime.accountId !== accountId ||
      claims.akh !== apiKeyHashDigest(runtime.apiKeyHash)
    )
      throw new KbsHttpError(409, "stale_admission");
    await assertLocalAccount(tx, accountId);
    if (claims.fp !== (await runtimeKeySetDigest(tx, claims.runtime_id)))
      throw new KbsHttpError(409, "stale_admission");
    const keys = await new LocalKbsBroker(tx).release(accountId, {
      kind: "runtime",
      runtimePublicKey: claims.cnf.x25519,
    });
    return {
      accountId,
      keys: keys.map(({ accountId: omittedAccountId, ...key }) => {
        void omittedAccountId;
        return key;
      }),
    };
  });
}

interface KbsProcessState {
  active: number;
}
const endpointGlobal = globalThis as typeof globalThis & { uncKbsEndpoint?: KbsProcessState };
const endpointState = (endpointGlobal.uncKbsEndpoint ??= { active: 0 });
const noStore = { "Cache-Control": "private, no-store" };

async function readBody(request: Request, deadline: number): Promise<string> {
  const length = request.headers.get("content-length");
  if (length && (!/^\d+$/.test(length) || Number(length) > 16384))
    throw new KbsHttpError(413, "invalid_request");
  const reader = request.body?.getReader();
  if (!reader) throw new KbsHttpError(401, "unauthorized");
  let timer: ReturnType<typeof setTimeout> | undefined;
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => {
    void reader.cancel().catch(() => undefined);
  };
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => {
          abort();
          reject(new KbsHttpError(503, "busy"));
        },
        Math.max(0, deadline - performance.now()),
      );
    });
    await Promise.race([
      timeout,
      (async () => {
        for (;;) {
          if (request.signal.aborted) throw new KbsHttpError(503, "busy");
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 16384) {
            abort();
            throw new KbsHttpError(413, "invalid_request");
          }
          chunks.push(value);
        }
      })(),
    ]);
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    if (timer) clearTimeout(timer);
    request.signal.removeEventListener("abort", abort);
  }
}

async function handleKbsRequest(
  request: Request,
  action: "auth" | "attest" | "resource",
  accountId = "",
  tag = "",
): Promise<Response> {
  const source = request.headers.get("x-unc-peer-source");
  if (!source)
    return Response.json({ error: "internal_server_error" }, { status: 500, headers: noStore });
  const reservation = sharedSourceAdmission().tryReserve(source);
  if ("status" in reservation)
    return Response.json(
      {
        error: reservation.status === 429 ? "throttled" : "busy",
      },
      {
        status: reservation.status,
        headers: { ...noStore, "Retry-After": String(reservation.retryAfterSeconds) },
      },
    );
  reservation.beginAuth();
  const deadline = performance.now() + 10000;
  const ctx: AdmissionContext = {
    admissionDeadline: deadline,
    isSocketValid: () => !request.signal.aborted && performance.now() < deadline,
  };
  let slot = false;
  try {
    let body: JsonValue | undefined;
    if (action !== "resource") {
      try {
        body = JSON.parse(await readBody(request, deadline)) as JsonValue;
      } catch (error) {
        if (error instanceof KbsHttpError) throw error;
        throw new KbsHttpError(401, "unauthorized");
      }
    }
    if (action === "auth") {
      const parsed = authSchema.safeParse(body);
      if (!parsed.success) throw new KbsHttpError(401, "unauthorized");
      const { cookie, nonce } = mintKbsSession(parsed.data["extra-params"].runtimeId);
      const secure = new URL(request.url).protocol === "https:" ? "; Secure" : "";
      return Response.json(
        { nonce, "extra-params": "" },
        {
          headers: {
            ...noStore,
            "Set-Cookie":
              "kbs-session-id=" + cookie + "; HttpOnly; Path=/api/kbs/v0; SameSite=Strict" + secure,
          },
        },
      );
    }
    let attestBody: AttestBody | undefined;
    let token = "";
    if (action === "attest") {
      const parsed = kbsAttestSchema.safeParse(body);
      if (!parsed.success) throw new KbsHttpError(401, "unauthorized");
      attestBody = parsed.data;
      const cookie = request.headers
        .get("cookie")
        ?.split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith("kbs-session-id="))
        ?.slice("kbs-session-id=".length);
      const session = verifyKbsSession(cookie);
      if (
        session.runtimeId !== attestBody["tee-evidence"].runtimeId ||
        session.nonce !== attestBody["tee-evidence"].nonce
      )
        throw new KbsHttpError(401, "unauthorized");
    } else {
      const bearer = request.headers.get("authorization");
      if (
        !bearer?.startsWith("Bearer ") ||
        bearer.length > 16391 ||
        tag !== "current" ||
        !runtimeIdSchema.safeParse(accountId).success
      )
        throw new KbsHttpError(401, "unauthorized");
      token = bearer.slice(7);
    }
    if (request.signal.aborted || performance.now() >= deadline || endpointState.active >= 2)
      throw new KbsHttpError(503, "busy");
    endpointState.active++;
    slot = true;
    await ensureE2ePgliteBeforeDb();
    const db = getAdmissionDb();
    const result = attestBody
      ? await attestRuntime(db, attestBody, ctx)
      : await releaseRuntimeKeys(db, token, accountId, ctx);
    return Response.json(result, { headers: noStore });
  } catch (error) {
    const failure =
      error instanceof KbsHttpError
        ? error
        : error instanceof KbsUnavailableError
          ? new KbsHttpError(503, "kbs_unavailable")
          : error instanceof AdmissionBudgetExpiredError
            ? new KbsHttpError(503, "busy")
            : new KbsHttpError(500, "internal_server_error");
    if (failure.code === "unauthorized" || failure.code === "session_expired")
      reservation.chargeFailure();
    // Errors may embed SQL parameters or evidence. Log only the typed public code.
    if (failure.status === 500) console.error("[kbs] request failed: internal_server_error");
    return Response.json(
      { error: failure.code },
      {
        status: failure.status,
        headers: {
          ...noStore,
          ...(failure.status === 503 ? { "Retry-After": "1" } : {}),
        },
      },
    );
  } finally {
    if (slot) endpointState.active--;
    reservation.endAuth();
    reservation.endTransport();
  }
}

export function handleKbsAuth(request: Request): Promise<Response> {
  return handleKbsRequest(request, "auth");
}
export function handleKbsAttest(request: Request): Promise<Response> {
  return handleKbsRequest(request, "attest");
}
export function handleKbsResource(
  request: Request,
  accountId: string,
  tag: string,
): Promise<Response> {
  return handleKbsRequest(request, "resource", accountId, tag);
}

/** Call after all test requests settle, with no outstanding DB or body work. */
export function resetKbsEndpointForTests(): void {
  endpointState.active = 0;
  resetSharedSourceAdmissionForTests();
}

async function assertLocalAccount(
  db: import("@/server/runtime/session-authority").AppDbOrTx,
  accountId: string,
): Promise<void> {
  const [account] = await db
    .select({ url: accounts.kbsUrl })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (account?.url) throw new KbsHttpError(403, "remote_kbs_account");
}
