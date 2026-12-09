import { createHash, hkdfSync, randomUUID } from "node:crypto";
import { SignJWT, jwtVerify } from "jose";
import { z } from "zod";
import { base64UrlSchema, publicKeySchema } from "@/lib/sealed-secret";
import { StaleAdmissionError } from "./admission-errors";
import { requireMasterKey } from "./master-key";

const issuer = "unc-local-kbs";
const commonClaims = z.object({
  iss: z.literal(issuer),
  sub: z.string().min(1),
  runtime_id: z.string().min(1),
  fp: base64UrlSchema(32),
  akh: base64UrlSchema(32),
  cnf: z.object({ x25519: publicKeySchema }).strict(),
  iat: z.number().int().nonnegative(),
  exp: z.number().int().positive(),
  jti: z.uuid(),
});
const subjectMatches = (claims: { sub: string; runtime_id: string }) =>
  claims.sub === claims.runtime_id;

export const admissionTokenClaimsSchema = commonClaims
  .extend({ account_id: z.string().min(1) })
  .strict()
  .refine(subjectMatches, "Runtime token subject mismatch");
const legacyClaims = commonClaims
  .extend({
    accounts: z.array(z.string().min(1)).refine((values) => new Set(values).size === values.length),
    own: z.enum(["account", "user"]),
  })
  .strict()
  .refine(subjectMatches);
export type AdmissionTokenClaims = z.infer<typeof admissionTokenClaimsSchema>;
export interface AdmissionTokenInput {
  runtimeId: string;
  accountId: string;
  runtimePublicKey: string;
  fingerprint: string;
  apiKeyHash: string;
}

export function apiKeyHashDigest(apiKeyHash: string): string {
  return createHash("sha256").update(apiKeyHash).digest("base64url");
}

function signingKey(): Uint8Array<ArrayBuffer> {
  const master = requireMasterKey();
  try {
    return new Uint8Array(
      hkdfSync("sha256", master, Buffer.alloc(0), "unc/admission-token/v1", 32),
    );
  } finally {
    master.fill(0);
  }
}
export async function signAdmissionToken(input: AdmissionTokenInput): Promise<string> {
  z.string().min(1).parse(input.accountId);
  publicKeySchema.parse(input.runtimePublicKey);
  base64UrlSchema(32).parse(input.fingerprint);
  const key = signingKey();
  try {
    return await new SignJWT({
      runtime_id: input.runtimeId,
      account_id: input.accountId,
      fp: input.fingerprint,
      akh: apiKeyHashDigest(input.apiKeyHash),
      cnf: { x25519: input.runtimePublicKey },
    })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(issuer)
      .setSubject(input.runtimeId)
      .setIssuedAt()
      .setExpirationTime("24h")
      .setJti(randomUUID())
      .sign(key);
  } finally {
    key.fill(0);
  }
}
export async function verifyAdmissionToken(token: string): Promise<AdmissionTokenClaims> {
  const key = signingKey();
  try {
    const { payload } = await jwtVerify(token, key, {
      algorithms: ["HS256"],
      issuer,
      maxTokenAge: "24h",
      requiredClaims: ["sub", "iat", "exp", "jti"],
    });
    if (legacyClaims.safeParse(payload).success) throw new StaleAdmissionError();
    return admissionTokenClaimsSchema.parse(payload);
  } finally {
    key.fill(0);
  }
}
