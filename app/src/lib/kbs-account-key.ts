import { compactVerify, importJWK } from "jose";
import { z } from "zod";
import { publicKeySchema } from "./sealed-secret";
import { kbsTrustAnchorSchema } from "./kbs-trust-anchor";
export { kbsTrustAnchorSchema } from "./kbs-trust-anchor";
import {
  HOSTED_KBS_AUTHORITY,
  sameKbsTrustAnchor,
  type HostedKbsAuthority,
} from "./hosted-kbs-anchor";

export const kbsUrlSchema = z
  .url()
  .refine((value) => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  }, "KBS URL must use HTTPS without credentials, query or fragment")
  .transform((value) => new URL(value).toString().replace(/\/+$/, ""));
export const hostedKbsSchema = z
  .object({ url: kbsUrlSchema, trustAnchor: kbsTrustAnchorSchema })
  .strict();
export const accountKeyPayloadSchema = z
  .object({
    accountId: z.string().min(1).max(128),
    kid: z.uuid(),
    publicKey: publicKeySchema,
  })
  .strict();
export const accountKeyBundleSchema = accountKeyPayloadSchema
  .extend({ signature: z.string().min(1).max(16384) })
  .strict();
export type AccountKeyBundle = z.infer<typeof accountKeyBundleSchema>;
export const sealingKeySchema = accountKeyPayloadSchema.extend({
  authority: z
    .object({
      type: z.literal("trustee"),
      url: kbsUrlSchema,
      trustAnchor: kbsTrustAnchorSchema,
      signature: z.string().min(1).max(16384),
    })
    .strict()
    .optional(),
});
export type SealingKey = z.infer<typeof sealingKeySchema>;

export async function verifyAccountKeyBundle(
  bundle: AccountKeyBundle,
  expected: { accountId: string },
  anchor: z.infer<typeof kbsTrustAnchorSchema>,
): Promise<AccountKeyBundle> {
  bundle = accountKeyBundleSchema.parse(bundle);
  const key = await importJWK(kbsTrustAnchorSchema.parse(anchor), "ES256");
  const { payload, protectedHeader } = await compactVerify(bundle.signature, key, {
    algorithms: ["ES256"],
  });
  const claims = accountKeyPayloadSchema.parse(
    JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(payload)),
  );
  if (
    protectedHeader.typ !== "unc-account-key" ||
    claims.accountId !== expected.accountId ||
    claims.accountId !== bundle.accountId ||
    claims.kid !== bundle.kid ||
    claims.publicKey !== bundle.publicKey
  )
    throw new Error("Invalid account key signature binding");
  return bundle;
}

/** Verify provenance before using a remote account key as a sealing recipient. */
export async function getVerifiedSealingKey(
  key: SealingKey,
  expected: { accountId: string },
  hostedAuthority: HostedKbsAuthority | null = HOSTED_KBS_AUTHORITY,
): Promise<SealingKey> {
  key = sealingKeySchema.parse(key);
  if (key.accountId !== expected.accountId)
    throw new Error("Account key belongs to another account");
  if (key.authority) {
    const trustAnchor =
      hostedAuthority && key.authority.url === hostedAuthority.url
        ? hostedAuthority.trustAnchor
        : key.authority.trustAnchor;
    if (!sameKbsTrustAnchor(key.authority.trustAnchor, trustAnchor))
      throw new Error("Hosted KBS trust anchor does not match the published authority");
    await verifyAccountKeyBundle(
      {
        accountId: key.accountId,
        kid: key.kid,
        publicKey: key.publicKey,
        signature: key.authority.signature,
      },
      expected,
      trustAnchor,
    );
  }
  return key;
}
