import { and, eq } from "drizzle-orm";
import { decryptAppSecret, encryptAppSecret } from "@/server/app-secrets";
import {
  CREDENTIAL_ACCOUNT_TOKEN_COLUMNS,
  credentialAccountTokenRef,
  type CredentialAccountIdentity,
} from "@/server/app-secrets/credential-accounts";
import { credentialAccounts } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

export const UNC_CLOUD_PROVIDER = "unc_cloud";
type TokenField = keyof typeof CREDENTIAL_ACCOUNT_TOKEN_COLUMNS;
export type CloudCredential = typeof credentialAccounts.$inferSelect;

export function cloudCredentialByUser(userId: string) {
  return and(
    eq(credentialAccounts.providerId, UNC_CLOUD_PROVIDER),
    eq(credentialAccounts.userId, userId),
  );
}

export async function readCloudCredential(db: AppDbOrTx, userId: string, lock = false) {
  const query = db.select().from(credentialAccounts).where(cloudCredentialByUser(userId));
  const [row] = await (lock ? query.for("update") : query);
  return row ?? null;
}

export function encryptCloudCredentialToken(
  field: TokenField,
  row: CredentialAccountIdentity,
  token: string,
) {
  return encryptAppSecret(
    credentialAccountTokenRef(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS[field], row),
    token,
  );
}

export function decryptCloudCredentialToken(
  field: TokenField,
  row: CloudCredential,
): string | null {
  const token = row[field];
  return token
    ? decryptAppSecret(
        credentialAccountTokenRef(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS[field], row),
        token,
      )
    : null;
}

export function normalizeCloudScopes(scope: string): string[] {
  return [...new Set(scope.split(/[\s,]+/).filter(Boolean))].sort();
}
