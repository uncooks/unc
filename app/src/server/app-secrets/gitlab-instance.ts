import { decryptAppSecret, encryptAppSecret, type AppSecretRef } from "./aead";

export function gitlabInstanceSecretRef(integrationId: string): AppSecretRef {
  return {
    table: "account_integrations",
    column: "config.clientSecretCiphertext",
    rowId: integrationId,
  };
}

export function encryptGitlabInstanceSecret(integrationId: string, value: string): string {
  return encryptAppSecret(gitlabInstanceSecretRef(integrationId), value);
}

export function decryptGitlabInstanceSecret(integrationId: string, envelope: string): string {
  return decryptAppSecret(gitlabInstanceSecretRef(integrationId), envelope);
}
