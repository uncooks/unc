import type { AppSecretRef } from "./aead";
import { appSecretRowIdentity } from "./columns";

export const CREDENTIAL_ACCOUNT_TOKEN_COLUMNS = {
  accessToken: "access_token_ciphertext",
  refreshToken: "refresh_token_ciphertext",
  idToken: "id_token_ciphertext",
} as const;

export type CredentialAccountTokenColumn =
  (typeof CREDENTIAL_ACCOUNT_TOKEN_COLUMNS)[keyof typeof CREDENTIAL_ACCOUNT_TOKEN_COLUMNS];

export interface CredentialAccountIdentity {
  userId: string;
  providerId: string;
  accountId: string;
}

/** Binds a token ciphertext to its owner and forge account, so it cannot open in another row. */
export function credentialAccountTokenRef(
  column: CredentialAccountTokenColumn,
  identity: CredentialAccountIdentity,
): AppSecretRef {
  return {
    table: "credential_accounts",
    column,
    rowId: appSecretRowIdentity([identity.userId, identity.providerId, identity.accountId]),
  };
}
