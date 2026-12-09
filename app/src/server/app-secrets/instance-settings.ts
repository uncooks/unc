import { decryptAppSecret, encryptAppSecret, type AppSecretRef } from "./aead";

/** Secret fields of `instance_settings.github_app`, keyed by logical name. */
export const GITHUB_APP_SECRET_FIELDS = {
  clientSecret: "clientSecretCiphertext",
  privateKey: "privateKeyCiphertext",
  webhookSecret: "webhookSecretCiphertext",
} as const;

export const UNC_CLOUD_SECRET_FIELDS = {
  client_secret_enc: "client_secret_enc",
  registration_access_token_enc: "registration_access_token_enc",
} as const;

export type GithubAppSecretField = keyof typeof GITHUB_APP_SECRET_FIELDS;

/** AAD identity: the setting key is immutable and names the row. */
export function instanceSettingSecretRef(key: string, field: string): AppSecretRef {
  return { table: "instance_settings", column: `value.${field}`, rowId: key };
}

export function encryptGithubAppSecret(
  field: GithubAppSecretField,
  value: string,
  encrypt: typeof encryptAppSecret = encryptAppSecret,
): string {
  return encrypt(instanceSettingSecretRef("github_app", field), value);
}

export function decryptGithubAppSecret(field: GithubAppSecretField, envelope: string): string {
  return decryptAppSecret(instanceSettingSecretRef("github_app", field), envelope);
}
