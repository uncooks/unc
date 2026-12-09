import { withDbRetry, LOCK_TIMEOUT_CONTENTION_RETRY } from "@/server/db/retry";
import { LockContentionBusyError } from "@/server/db/lock-contention-busy";
import { publicHttpResponse } from "@/server/public-error";
import { createHash, createPrivateKey, createPublicKey, sign } from "node:crypto";
import { eq, lt, sql } from "drizzle-orm";
import { calculateJwkThumbprint } from "jose";
import { parse } from "smol-toml";
import { z } from "zod";
import { serverEnv } from "@/env/server";
import { kbsTrustAnchorSchema } from "@/lib/kbs-trust-anchor";
import { readBoundedRequestBody, BoundedBodyError } from "@/server/api/bounded-body";
import { getAdmissionDb, type AppDb } from "@/server/db/client";
import { accounts, runtimes, runtimeLaunchKeys } from "@/server/db/schema";
import { ensureE2ePgliteBeforeDb } from "@/server/db/e2e-pglite";
import { verifyApiKey } from "@/server/runtime/api-key-hash";
import { lockRuntimeAuthorityGates } from "@/server/runtime/authority-gate";
import { sharedSourceAdmission } from "@/server/runtime/source-admission";
import { isKbsKeyPending } from "./key-pending";

export const launchStatementSchema = z
  .object({
    runtimeId: z.string().min(1).max(128),
    apiKey: z.string().min(1).max(2048),
    initData: z.string().refine((s) => Buffer.byteLength(s) <= 8192),
    reportData: z.string().refine((s) => {
      const bytes = Buffer.from(s, "base64");
      return bytes.length >= 32 && bytes.length <= 64 && bytes.toString("base64") === s;
    }),
    teePublicKey: kbsTrustAnchorSchema,
  })
  .strict();
export const launchInitDataSchema = z
  .object({
    version: z.literal("0.1.0"),
    algorithm: z.literal("sha256"),
    data: z
      .object({
        "unc.account": z.string(),
        "unc.runtime_id": z.string(),
        "unc.runtime_image": z.string(),
        "unc.toolchain": z.string(),
        "unc.kbs_url": z.string(),
      })
      .strict(),
  })
  .strict();
class LaunchRefused extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    readonly reason?: string,
  ) {
    super(code);
  }
}

/** Synthetic TPMS_ATTEST and TPMT_SIGNATURE matching Trustee's stock TPM verifier. */
export function buildLaunchEvidence(
  privateKeyPem: string,
  initData: string,
  reportData: Uint8Array,
) {
  if (reportData.length < 32 || reportData.length > 64)
    throw new Error("Invalid report data length");
  const key = createPrivateKey({ key: privateKeyPem, format: "pem", type: "pkcs8" });
  if (!privateKeyPem.startsWith("-----BEGIN PRIVATE KEY-----") || key.asymmetricKeyType !== "rsa")
    throw new Error("Launch key must be PKCS#8 RSA");
  const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();
  const pcrs = Array.from({ length: 24 }, () => Buffer.alloc(32));
  pcrs[8] = hash(Buffer.concat([Buffer.alloc(32), hash(Buffer.from(initData))]));
  const message = Buffer.concat([
    Buffer.from("ff544347801800000020", "hex"),
    Buffer.from(reportData).subarray(0, 32),
    Buffer.alloc(16),
    Buffer.from([1]),
    Buffer.alloc(8),
    Buffer.from("00000001000b03ffffff0020", "hex"),
    hash(Buffer.concat(pcrs)),
  ]);
  const rawSignature = sign("RSA-SHA256", message, key);
  const size = Buffer.alloc(2);
  size.writeUInt16BE(rawSignature.length);
  const signature = Buffer.concat([Buffer.from("0014000b", "hex"), size, rawSignature]);
  return {
    ak_public: createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64"),
    tpm_quote: {
      signature: signature.toString("base64"),
      message: message.toString("base64"),
      pcrs: pcrs.map((p) => p.toString("hex")),
    },
  };
}

export async function signLaunchStatement(
  db: AppDb,
  body: z.infer<typeof launchStatementSchema>,
  pem: string,
) {
  const [verified] = await db.select().from(runtimes).where(eq(runtimes.id, body.runtimeId));
  if (!verified || !(await verifyApiKey(verified.apiKeyHash, body.apiKey)))
    throw new LaunchRefused(401, "unauthorized");
  let init;
  try {
    init = launchInitDataSchema.parse(parse(body.initData));
  } catch {
    throw new LaunchRefused(403, "launch_statement_refused", "invalid_init_data");
  }
  const teeKeyThumbprint = await calculateJwkThumbprint(body.teePublicKey);
  return withDbRetry(
    () =>
      db.transaction(async (tx) => {
        await lockRuntimeAuthorityGates(tx, [body.runtimeId], "update");
        const [runtime] = await tx
          .select()
          .from(runtimes)
          .where(eq(runtimes.id, body.runtimeId))
          .for("update");
        if (!runtime || runtime.apiKeyHash !== verified.apiKeyHash)
          throw new LaunchRefused(401, "unauthorized");
        const [account] = await tx
          .select()
          .from(accounts)
          .where(eq(accounts.id, init.data["unc.account"]));
        if (
          !account ||
          runtime.accountId !== account.id ||
          account.kbsAuthorityType !== "trustee" ||
          account.kbsUrl !== init.data["unc.kbs_url"] ||
          runtime.id !== init.data["unc.runtime_id"] ||
          !runtime.launchImageDigest ||
          runtime.launchImageDigest !== init.data["unc.runtime_image"] ||
          runtime.launchImageDigest !== init.data["unc.toolchain"]
        )
          throw new LaunchRefused(403, "launch_statement_refused", "identity_mismatch");
        if (await isKbsKeyPending(tx, account.id)) throw new LaunchRefused(403, "kbs_key_pending");
        const evidence = buildLaunchEvidence(
          pem,
          body.initData,
          Buffer.from(body.reportData, "base64"),
        );
        await tx
          .delete(runtimeLaunchKeys)
          .where(lt(runtimeLaunchKeys.signedAt, sql`now() - interval '1 hour'`));
        await tx
          .insert(runtimeLaunchKeys)
          .values({ runtimeId: runtime.id, teeKeyThumbprint })
          .onConflictDoUpdate({
            target: [runtimeLaunchKeys.runtimeId, runtimeLaunchKeys.teeKeyThumbprint],
            set: { signedAt: sql`date_trunc('milliseconds', now())` },
          });
        console.info("[kbs] Launch statement", runtime.id, account.id, runtime.launchImageDigest);
        return { evidence };
      }),
    { extraRetryableCodes: new Set(["55P03"]), ...LOCK_TIMEOUT_CONTENTION_RETRY },
  );
}

export async function handleLaunchStatement(request: Request): Promise<Response> {
  const headers = { "Cache-Control": "no-store" };
  const source = request.headers.get("x-unc-peer-source");
  if (!source) return Response.json({ error: "internal_server_error" }, { status: 500, headers });
  const reservation = sharedSourceAdmission().tryReserve(source);
  if ("status" in reservation)
    return Response.json(
      { error: "throttled" },
      {
        status: reservation.status,
        headers: { ...headers, "Retry-After": String(reservation.retryAfterSeconds) },
      },
    );
  reservation.beginAuth();
  try {
    const pem = serverEnv().UNC_HARDENED_LAUNCH_KEY;
    if (!pem) throw new LaunchRefused(503, "unconfigured");
    const body = launchStatementSchema.parse(
      JSON.parse(await readBoundedRequestBody(request, { maxBytes: 32768, timeoutMs: 10000 })),
    );
    await ensureE2ePgliteBeforeDb();
    return Response.json(await signLaunchStatement(getAdmissionDb(), body, pem), { headers });
  } catch (error) {
    if (error instanceof LockContentionBusyError) {
      const response = await publicHttpResponse(
        () => Promise.reject(error),
        "kbs-launch-statement",
      );
      response.headers.set("Cache-Control", headers["Cache-Control"]);
      return response;
    }
    if (error instanceof LaunchRefused) {
      if (error.status === 401) reservation.chargeFailure();
      return Response.json(
        { error: error.code, ...(error.reason ? { reason: error.reason } : {}) },
        { status: error.status, headers },
      );
    }
    if (
      error instanceof z.ZodError ||
      error instanceof SyntaxError ||
      error instanceof BoundedBodyError
    )
      return Response.json(
        { error: "invalid_request" },
        {
          status: error instanceof BoundedBodyError && error.reason === "too_large" ? 413 : 400,
          headers,
        },
      );
    return Response.json({ error: "internal_server_error" }, { status: 500, headers });
  } finally {
    reservation.endAuth();
    reservation.endTransport();
  }
}
