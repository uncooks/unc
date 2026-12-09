import { createCipheriv, createECDH, createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import { kbsTrustAnchorSchema } from "@/lib/kbs-trust-anchor";

export const trusteePopChallengeSchema = z
  .object({
    protected: z.string(),
    encrypted_key: z.string(),
    iv: z.string(),
    ciphertext: z.string(),
    tag: z.string(),
  })
  .strict();
export type TrusteePopChallenge = z.infer<typeof trusteePopChallengeSchema>;

function u32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

/** kbs-types Response: protected header ordering is part of the authenticated bytes. */
export function sealTrusteePop(
  recipient: z.infer<typeof kbsTrustAnchorSchema>,
  plaintext: Uint8Array,
  entropy?: { ephemeralPrivateKey: Uint8Array; cek: Uint8Array; iv: Uint8Array },
): TrusteePopChallenge {
  const key = kbsTrustAnchorSchema.parse(recipient);
  const ecdh = createECDH("prime256v1");
  if (entropy) ecdh.setPrivateKey(entropy.ephemeralPrivateKey);
  else ecdh.generateKeys();
  const publicKey = ecdh.getPublicKey();
  const epk = {
    crv: "P-256",
    kty: "EC",
    x: publicKey.subarray(1, 33).toString("base64url"),
    y: publicKey.subarray(33).toString("base64url"),
  };
  const protectedHeader = Buffer.from(
    JSON.stringify({ alg: "ECDH-ES+A256KW", enc: "A256GCM", epk }),
  ).toString("base64url");
  const z = ecdh.computeSecret(
    Buffer.concat([
      Buffer.from([4]),
      Buffer.from(key.x, "base64url"),
      Buffer.from(key.y, "base64url"),
    ]),
  );
  const kek = createHash("sha256")
    .update(
      Buffer.concat([u32(1), z, u32(14), Buffer.from("ECDH-ES+A256KW"), u32(0), u32(0), u32(256)]),
    )
    .digest();
  const cek = Buffer.from(entropy?.cek ?? randomBytes(32));
  const iv = Buffer.from(entropy?.iv ?? randomBytes(12));
  try {
    const wrap = createCipheriv("id-aes256-wrap", kek, Buffer.alloc(8, 0xa6));
    const encryptedKey = Buffer.concat([wrap.update(cek), wrap.final()]);
    const cipher = createCipheriv("aes-256-gcm", cek, iv);
    cipher.setAAD(Buffer.from(protectedHeader, "ascii"));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return {
      protected: protectedHeader,
      encrypted_key: encryptedKey.toString("base64url"),
      iv: iv.toString("base64url"),
      ciphertext: ciphertext.toString("base64url"),
      tag: cipher.getAuthTag().toString("base64url"),
    };
  } finally {
    z.fill(0);
    kek.fill(0);
    cek.fill(0);
  }
}
