import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { decryptAppSecret, encryptAppSecret, type AppSecretRef } from "./aead";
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

export const CREDENTIAL_TOKEN_BINDING_EXPAND_MIGRATION =
  "20261116143411_credential_token_binding_expand";
export const CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION =
  "20261116143436_credential_token_binding_contract";

/** Present only between the binding expand and contract migrations. */
const BOUND_MARKER = "token_identity_bound";

export class CredentialTokenBindingError extends Error {
  constructor(id: string, column: string) {
    super(`Credential token binding failed: credential_accounts row ${id} column ${column}`);
    this.name = "CredentialTokenBindingError";
  }
}

export interface CredentialTokenBindingOptions {
  encrypt?: typeof encryptAppSecret;
}

async function credentialAccountColumns(db: AppDbOrTx): Promise<string[]> {
  const result = await db.execute(
    sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'credential_accounts'`,
  );
  return z
    .array(z.object({ column_name: z.string() }))
    .parse(result.rows)
    .map((row) => row.column_name);
}

const anyTokenJson = sql.join(
  Object.values(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS).map(
    (column) => sql`(to_jsonb(c) ->> ${column}::text) IS NOT NULL`,
  ),
  sql` OR `,
);

/** Empty-identity token ciphertexts remain until the binding contract migration is recorded. */
export async function detectUnboundCredentialTokens(db: AppDbOrTx): Promise<boolean> {
  const columns = await credentialAccountColumns(db);
  if (columns.length === 0) return false;
  if (columns.includes(BOUND_MARKER)) {
    const rows = await db.execute(
      sql`SELECT 1 FROM credential_accounts c WHERE NOT c.token_identity_bound AND (${anyTokenJson}) LIMIT 1`,
    );
    return rows.rows.length > 0;
  }
  const journal = await db.execute(
    sql`SELECT to_regclass('drizzle.__drizzle_migrations') IS NOT NULL AS present`,
  );
  if (z.object({ present: z.boolean() }).parse(journal.rows[0]).present) {
    const done = await db.execute(
      sql`SELECT 1 FROM drizzle.__drizzle_migrations WHERE name = ${CREDENTIAL_TOKEN_BINDING_CONTRACT_MIGRATION} LIMIT 1`,
    );
    if (done.rows.length > 0) return false;
  }
  // Column-agnostic: historical schemas may predate the ciphertext columns.
  const rows = await db.execute(
    sql`SELECT 1 FROM credential_accounts c WHERE ${anyTokenJson} LIMIT 1`,
  );
  return rows.rows.length > 0;
}

const unboundRowSchema = z.object({
  id: z.string(),
  user_id: z.string(),
  provider_id: z.string(),
  account_id: z.string(),
  access_token_ciphertext: z.string().nullable(),
  refresh_token_ciphertext: z.string().nullable(),
  id_token_ciphertext: z.string().nullable(),
});

/** Re-encrypts empty-identity tokens under their row identity inside the maintenance transaction. */
export async function bindCredentialAccountTokens(
  tx: AppDbOrTx,
  options: CredentialTokenBindingOptions = {},
): Promise<void> {
  const encrypt = options.encrypt ?? encryptAppSecret;
  const result = await tx.execute(sql`
    SELECT id, user_id, provider_id, account_id,
      access_token_ciphertext, refresh_token_ciphertext, id_token_ciphertext
    FROM credential_accounts WHERE NOT token_identity_bound ORDER BY id FOR UPDATE
  `);
  for (const raw of result.rows) {
    const parsedId = z.object({ id: z.string() }).safeParse(raw);
    const id = parsedId.success ? parsedId.data.id : "invalid-id";
    let column = "row";
    try {
      const row = unboundRowSchema.parse(raw);
      const identity = {
        userId: row.user_id,
        providerId: row.provider_id,
        accountId: row.account_id,
      };
      const bound: Partial<Record<CredentialAccountTokenColumn, string | null>> = {};
      for (const name of Object.values(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS)) {
        column = name;
        const envelope = row[name];
        bound[name] =
          envelope === null
            ? null
            : encrypt(
                credentialAccountTokenRef(name, identity),
                decryptAppSecret(
                  { table: "credential_accounts", column: name, rowId: "" },
                  envelope,
                ),
              );
      }
      column = "row";
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Offline re-encryption runs under the migration session lock before app startup.
      await tx.execute(sql`
        UPDATE credential_accounts SET
          access_token_ciphertext = ${bound.access_token_ciphertext ?? null},
          refresh_token_ciphertext = ${bound.refresh_token_ciphertext ?? null},
          id_token_ciphertext = ${bound.id_token_ciphertext ?? null},
          token_identity_bound = true
        WHERE id = ${row.id}
      `);
    } catch {
      throw new CredentialTokenBindingError(id, column);
    }
  }
}
