import {
  computeLast4,
  sealedEnvelopeSchema,
  type SealedEnvelope,
  sealSecret,
  gitTokenBinding,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import type { createTrpcClient } from "./trpc-client";

type TrpcClient = ReturnType<typeof createTrpcClient>;

/** Seal synthetic fixture values through the same public-key API as the browser. */
export async function sealForAccount(
  client: TrpcClient,
  accountId: string,
  plaintext: string,
  repoUrl = "https://github.com",
): Promise<SealedSecretInput> {
  const key = await client.account.publicKey.query({ accountId });
  return {
    envelope: await sealSecret(key.publicKey, key.kid, plaintext, gitTokenBinding(repoUrl)),
    last4: computeLast4(plaintext),
  };
}

/** Reconstruct the v2 envelope from ciphertext-only storage inspection. */
export function storedSealedEnvelope(row: {
  kid: string;
  ciphertext: string;
  bindPurpose: string | null;
  bindTarget: string | null;
  bindLabel: string | null;
}): SealedEnvelope {
  const parts = row.ciphertext.split(".");
  if (parts.length !== 2) throw new Error("Expected enc.ct secret storage");
  return sealedEnvelopeSchema.parse({
    v: 2,
    kid: row.kid,
    enc: parts[0],
    ct: parts[1],
    bind: { purpose: row.bindPurpose, target: row.bindTarget, label: row.bindLabel },
  });
}
