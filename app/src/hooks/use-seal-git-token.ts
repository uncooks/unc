"use client";

import { trpc } from "@/components/providers";
import { getVerifiedSealingKey } from "@/lib/kbs-account-key";
import { computeLast4, gitTransportTokenBinding, sealSecret } from "@/lib/sealed-secret";

/** Seal a typed token to the repository origin using the verified account key. */
export function useSealGitToken(accountId: string) {
  const utils = trpc.useUtils();
  return async (token: string, repoUrl: string) => {
    const plaintext = token.trim();
    if (!plaintext) return undefined;
    const key = await getVerifiedSealingKey(await utils.account.publicKey.fetch({ accountId }), {
      accountId,
    });
    return {
      envelope: await sealSecret(
        key.publicKey,
        key.kid,
        plaintext,
        gitTransportTokenBinding(repoUrl),
      ),
      last4: computeLast4(plaintext),
    };
  };
}
