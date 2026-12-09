import { and, eq, gte, lte, sql } from "drizzle-orm";
import { calculateJwkThumbprint, importJWK, jwtVerify } from "jose";
import { z } from "zod";
import { kbsTrustAnchorSchema } from "@/lib/kbs-trust-anchor";
import { kbsUrlSchema } from "@/lib/kbs-account-key";
import { accounts, runtimes, runtimeLaunchKeys } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { isKbsKeyPending } from "./key-pending";
import { runtimeKeySetDigest } from "./runtime-key-set";

const trusteeEarTeePubKeySchema = kbsTrustAnchorSchema
  .extend({ alg: z.literal("ECDH-ES+A256KW").optional() })
  .strict();

const earSchema = z.object({
  exp: z.number().int().positive(),
  submods: z.object({
    cpu0: z.object({
      "ear.status": z.literal("affirming"),
      "ear.trustworthiness-vector": z.object({
        hardware: z.literal(2),
        executables: z.literal(3),
        configuration: z.literal(2),
      }),
      "ear.veraison.annotated-evidence": z.object({
        init_data_claims: z.object({
          "unc.account": z.string(),
          "unc.runtime_id": z.string(),
          "unc.kbs_url": z.string(),
          "unc.runtime_image": z.string(),
          "unc.toolchain": z.string(),
        }),
        runtime_data_claims: z.object({ "tee-pubkey": trusteeEarTeePubKeySchema }),
      }),
    }),
  }),
});
export interface TrusteeIdentity {
  mode: "trustee";
  runtimeId: string;
  accountId: string;
  teePublicKey: z.infer<typeof kbsTrustAnchorSchema>;
  exp: number;
  authority: { url: string; type: "trustee"; anchor: z.infer<typeof kbsTrustAnchorSchema> };
  launchImageDigest: string;
  fingerprint: string;
}
export function sameTeeKey(
  a: TrusteeIdentity["teePublicKey"],
  b: TrusteeIdentity["teePublicKey"],
): boolean {
  return a.x === b.x && a.y === b.y;
}
export function sameTrusteeIdentity(a: TrusteeIdentity, b: TrusteeIdentity): boolean {
  return (
    a.runtimeId === b.runtimeId &&
    a.accountId === b.accountId &&
    sameTeeKey(a.teePublicKey, b.teePublicKey) &&
    a.authority.url === b.authority.url &&
    sameTeeKey(a.authority.anchor, b.authority.anchor) &&
    a.launchImageDigest === b.launchImageDigest &&
    a.fingerprint === b.fingerprint
  );
}

/** Uses only the runtime account's pinned anchor, never a token-selected endpoint or key. */
export async function verifyTrusteeAdmission(
  db: AppDbOrTx,
  runtimeId: string,
  token: string,
  teePublicKey: TrusteeIdentity["teePublicKey"],
): Promise<TrusteeIdentity> {
  const [runtime] = await db.select().from(runtimes).where(eq(runtimes.id, runtimeId));
  if (!runtime?.launchImageDigest) throw new Error("trustee_admission_refused");
  const id = runtime.accountId;
  const [account] = await db.select().from(accounts).where(eq(accounts.id, id));
  if (
    account?.kbsAuthorityType !== "trustee" ||
    !account.kbsUrl ||
    !account.kbsTrustAnchor ||
    (await isKbsKeyPending(db, id))
  )
    throw new Error("trustee_admission_refused");
  const anchor = kbsTrustAnchorSchema.parse(account.kbsTrustAnchor);
  const url = kbsUrlSchema.parse(account.kbsUrl);
  if (url !== account.kbsUrl) throw new Error("trustee_admission_refused");
  const { payload } = await jwtVerify(token, await importJWK(anchor, "ES256"), {
    algorithms: ["ES256"],
    clockTolerance: 30,
  });
  const claims = earSchema.parse(payload);
  const evidence = claims.submods.cpu0["ear.veraison.annotated-evidence"];
  const init = evidence.init_data_claims;
  if (
    init["unc.account"] !== id ||
    init["unc.runtime_id"] !== runtimeId ||
    init["unc.kbs_url"] !== url ||
    init["unc.runtime_image"] !== runtime.launchImageDigest ||
    init["unc.toolchain"] !== runtime.launchImageDigest ||
    !sameTeeKey(evidence.runtime_data_claims["tee-pubkey"], teePublicKey)
  )
    throw new Error("trustee_admission_refused");
  const thumbprint = await calculateJwkThumbprint(kbsTrustAnchorSchema.parse(teePublicKey));
  const [launch] = await db
    .select({ runtimeId: runtimeLaunchKeys.runtimeId })
    .from(runtimeLaunchKeys)
    .where(
      and(
        eq(runtimeLaunchKeys.runtimeId, runtimeId),
        eq(runtimeLaunchKeys.teeKeyThumbprint, thumbprint),
        // Relies on initial/refresh/4001 attestations re-signing launch statements and AS token lifetimes well below 15 minutes.
        gte(runtimeLaunchKeys.signedAt, sql`now() - interval '15 minutes'`),
        lte(runtimeLaunchKeys.signedAt, sql`now()`),
      ),
    );
  const fingerprint = await runtimeKeySetDigest(db, runtimeId);
  if (!launch || fingerprint === null) throw new Error("trustee_admission_refused");
  return {
    mode: "trustee",
    runtimeId,
    accountId: id,
    teePublicKey,
    exp: claims.exp,
    authority: { url, type: "trustee", anchor },
    launchImageDigest: runtime.launchImageDigest,
    fingerprint,
  };
}
