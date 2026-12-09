import { sql, type SQL } from "drizzle-orm";
import type { AppSecretRef } from "./aead";

/** Owner and forge identity of a `credential_accounts` row; none of them changes after insert. */
export const CREDENTIAL_ACCOUNT_IDENTITY_COLUMNS = [
  "user_id",
  "provider_id",
  "account_id",
] as const;

export interface AppSecretColumnSpec {
  table: string;
  legacyColumn?: string;
  ciphertextColumn: string;
  primaryKeyColumn: string;
  /** Columns whose values form the AAD row identity, in order. */
  identityColumns: readonly string[];
  /** Identity the historical plaintext cutover encrypts under; a later binding stage re-encrypts it. */
  cutoverIdentityColumns?: readonly string[];
  fingerprintColumn?: string;
}

export const WEBHOOK_SUBSCRIPTION_SECRET_COLUMN: AppSecretColumnSpec = {
  table: "project_subscriptions",
  legacyColumn: "secret",
  ciphertextColumn: "secret_ciphertext",
  primaryKeyColumn: "id",
  identityColumns: ["id"],
};

export const WEBHOOK_DESTINATION_AUTH_COLUMN: AppSecretColumnSpec = {
  table: "project_webhook_destinations",
  legacyColumn: "auth_header_value",
  ciphertextColumn: "auth_header_value_encrypted",
  primaryKeyColumn: "id",
  identityColumns: ["id"],
};

export const IDENTITY_CLAIM_TOKEN_COLUMN: AppSecretColumnSpec = {
  table: "external_identity_claims",
  ciphertextColumn: "token_ciphertext",
  primaryKeyColumn: "id",
  identityColumns: ["id"],
};

export const APP_SECRET_COLUMNS: readonly AppSecretColumnSpec[] = [
  IDENTITY_CLAIM_TOKEN_COLUMN,
  WEBHOOK_SUBSCRIPTION_SECRET_COLUMN,
  WEBHOOK_DESTINATION_AUTH_COLUMN,
  {
    table: "slack_installation_secrets",
    legacyColumn: "bot_token",
    ciphertextColumn: "bot_token_ciphertext",
    primaryKeyColumn: "account_integration_id",
    identityColumns: ["account_integration_id"],
    fingerprintColumn: "bot_token_fingerprint",
  },
  {
    table: "slack_installation_secrets",
    legacyColumn: "signing_secret",
    ciphertextColumn: "signing_secret_ciphertext",
    primaryKeyColumn: "account_integration_id",
    identityColumns: ["account_integration_id"],
  },
  {
    table: "projects",
    legacyColumn: "webhook_secret",
    ciphertextColumn: "webhook_secret_ciphertext",
    primaryKeyColumn: "id",
    identityColumns: ["id"],
  },
  {
    table: "credential_accounts",
    legacyColumn: "access_token",
    ciphertextColumn: "access_token_ciphertext",
    primaryKeyColumn: "id",
    identityColumns: CREDENTIAL_ACCOUNT_IDENTITY_COLUMNS,
    cutoverIdentityColumns: [],
  },
  {
    table: "credential_accounts",
    legacyColumn: "refresh_token",
    ciphertextColumn: "refresh_token_ciphertext",
    primaryKeyColumn: "id",
    identityColumns: CREDENTIAL_ACCOUNT_IDENTITY_COLUMNS,
    cutoverIdentityColumns: [],
  },
  {
    table: "credential_accounts",
    legacyColumn: "id_token",
    ciphertextColumn: "id_token_ciphertext",
    primaryKeyColumn: "id",
    identityColumns: CREDENTIAL_ACCOUNT_IDENTITY_COLUMNS,
    cutoverIdentityColumns: [],
  },
  {
    table: "user_push_subscriptions",
    legacyColumn: "auth",
    ciphertextColumn: "auth_ciphertext",
    primaryKeyColumn: "id",
    identityColumns: ["endpoint"],
  },
  {
    table: "mcp_oauth_pending",
    legacyColumn: "code_verifier",
    ciphertextColumn: "code_verifier_ciphertext",
    primaryKeyColumn: "state",
    identityColumns: ["state"],
  },
];

/** One identity value is used as-is; several are JSON-encoded so their boundaries stay unambiguous. */
export function appSecretRowIdentity(parts: readonly string[]): string {
  if (parts.length === 0) return "";
  if (parts.length === 1) return parts[0] ?? "";
  return JSON.stringify(parts);
}

export function appSecretColumnRefFromParts(
  spec: AppSecretColumnSpec,
  parts: readonly string[],
): AppSecretRef {
  return { table: spec.table, column: spec.ciphertextColumn, rowId: appSecretRowIdentity(parts) };
}

/** Selects the identity values as one text[] for appSecretColumnRefFromParts. */
export function appSecretIdentitySql(columns: readonly string[]): SQL {
  return sql`ARRAY[${sql.join(
    columns.map((column) => sql`${sql.identifier(column)}::text`),
    sql`, `,
  )}]::text[]`;
}

/** For columns identified by a single value. */
export function appSecretColumnRef(spec: AppSecretColumnSpec, identity: string): AppSecretRef {
  if (spec.identityColumns.length !== 1)
    throw new Error(`${spec.table}.${spec.ciphertextColumn} needs a multi-part identity`);
  return appSecretColumnRefFromParts(spec, [identity]);
}
