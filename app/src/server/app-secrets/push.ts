import { decryptAppSecret, encryptAppSecret } from "./aead";

function pushAuthRef(endpoint: string) {
  return { table: "user_push_subscriptions", column: "auth_ciphertext", rowId: endpoint };
}

export function encryptPushAuth(endpoint: string, auth: string): string {
  return encryptAppSecret(pushAuthRef(endpoint), auth);
}

export function decryptPushAuth(endpoint: string, ciphertext: string): string {
  return decryptAppSecret(pushAuthRef(endpoint), ciphertext);
}
