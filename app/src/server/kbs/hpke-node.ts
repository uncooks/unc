import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import {
  ACCOUNT_KEY_RELEASE_INFO,
  createHpkeSuite,
  decodeBase64Url,
  encodeBase64Url,
  utf8,
} from "@/lib/sealed-secret";

export async function generateAccountKeyPair(): Promise<{
  publicKey: string;
  privateKey: Uint8Array<ArrayBuffer>;
}> {
  const suite = createHpkeSuite();
  const pair = await suite.kem.generateKeyPair();
  return {
    publicKey: encodeBase64Url(await suite.kem.serializePublicKey(pair.publicKey)),
    privateKey: new Uint8Array(await suite.kem.serializePrivateKey(pair.privateKey)),
  };
}

export async function sealBytes(
  publicKey: string,
  plaintext: Uint8Array<ArrayBuffer>,
  info: string,
  aad: string,
): Promise<{ enc: string; ct: string }> {
  const suite = createHpkeSuite();
  const recipientPublicKey = await suite.kem.deserializePublicKey(decodeBase64Url(publicKey));
  const sender = await suite.createSenderContext({ recipientPublicKey, info: utf8.encode(info) });
  return {
    enc: encodeBase64Url(sender.enc),
    ct: encodeBase64Url(await sender.seal(plaintext, utf8.encode(aad))),
  };
}

export function releaseAccountKey(
  publicKey: string,
  kid: string,
  privateKey: Uint8Array<ArrayBuffer>,
) {
  return sealBytes(publicKey, privateKey, ACCOUNT_KEY_RELEASE_INFO, kid);
}

function wrapAad(accountId: string, kid: string): Buffer {
  if (accountId.includes("\0") || kid.includes("\0"))
    throw new Error("Invalid account key identity");
  return Buffer.from(`${accountId}\0${kid}`, "utf8");
}

export function wrapPrivateKey(
  masterKey: Uint8Array,
  accountId: string,
  kid: string,
  privateKey: Uint8Array,
): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("chacha20-poly1305", masterKey, nonce, { authTagLength: 16 });
  cipher.setAAD(wrapAad(accountId, kid), { plaintextLength: privateKey.length });
  return encodeBase64Url(
    Buffer.concat([nonce, cipher.update(privateKey), cipher.final(), cipher.getAuthTag()]),
  );
}

export function unwrapPrivateKey(
  masterKey: Uint8Array,
  accountId: string,
  kid: string,
  wrapped: string,
): Uint8Array<ArrayBuffer> {
  const bytes = decodeBase64Url(wrapped);
  if (bytes.length !== 60) throw new Error("Invalid wrapped account key length");
  const decipher = createDecipheriv("chacha20-poly1305", masterKey, bytes.subarray(0, 12), {
    authTagLength: 16,
  });
  decipher.setAAD(wrapAad(accountId, kid), { plaintextLength: 32 });
  decipher.setAuthTag(bytes.subarray(-16));
  const plaintext = Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
  try {
    return Uint8Array.from(plaintext);
  } finally {
    plaintext.fill(0);
  }
}
