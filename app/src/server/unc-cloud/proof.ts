import { createHmac } from "node:crypto";

/** HMAC of the nonce and claimed client/origin, using the committed client secret. */
export function uncCloudInstanceProof(
  clientSecret: string,
  nonce: string,
  clientId: string,
  origin: string,
): string {
  return createHmac("sha256", clientSecret)
    .update(`${nonce}\n${clientId}\n${origin}`)
    .digest("base64url");
}
