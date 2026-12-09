import { sql } from "drizzle-orm";
import { z } from "zod";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { appSecretFingerprint, decryptAppSecret, encryptAppSecret } from "./aead";
import { APP_SECRET_COLUMNS, appSecretColumnRefFromParts, appSecretIdentitySql } from "./columns";

interface SourceLocation {
  table: string;
  id: string;
  column: string;
}

export class AppSecretBackfillError extends Error {
  constructor(location: SourceLocation) {
    super(
      `App secret backfill failed: ${location.table} row ${location.id} column ${location.column}`,
    );
    this.name = "AppSecretBackfillError";
  }
}

export interface AppSecretBackfillOptions {
  encrypt?: typeof encryptAppSecret;
}

async function existingColumns(db: AppDbOrTx): Promise<Set<string>> {
  const result = await db.execute(
    sql`SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public'`,
  );
  return new Set(
    z
      .array(z.object({ table_name: z.string(), column_name: z.string() }))
      .parse(result.rows)
      .map((row) => `${row.table_name}.${row.column_name}`),
  );
}

export async function detectLegacyAppSecrets(db: AppDbOrTx): Promise<boolean> {
  const columns = await existingColumns(db);
  if (
    APP_SECRET_COLUMNS.some(
      (spec) =>
        spec.legacyColumn !== undefined && columns.has(`${spec.table}.${spec.legacyColumn}`),
    )
  )
    return true;
  return false;
}

const sourceRowSchema = z.object({
  id: z.string(),
  identity: z.array(z.string()),
  value: z.string().nullable(),
  ciphertext: z.string().nullable(),
  fingerprint: z.string().nullable(),
});

/** Reconcile every source value inside the caller's maintenance transaction. */
export async function backfillAppSecrets(
  tx: AppDbOrTx,
  options: AppSecretBackfillOptions = {},
): Promise<void> {
  const columns = await existingColumns(tx);
  const encrypt = options.encrypt ?? encryptAppSecret;
  for (const spec of APP_SECRET_COLUMNS) {
    if (spec.legacyColumn === undefined || !columns.has(`${spec.table}.${spec.legacyColumn}`))
      continue;
    const result = await tx.execute(sql`
      SELECT ${sql.identifier(spec.primaryKeyColumn)} AS id,
        ${appSecretIdentitySql(spec.cutoverIdentityColumns ?? spec.identityColumns)} AS identity,
        ${sql.identifier(spec.legacyColumn)} AS value, ${sql.identifier(spec.ciphertextColumn)} AS ciphertext,
        ${spec.fingerprintColumn ? sql.identifier(spec.fingerprintColumn) : sql`NULL::text`} AS fingerprint
      FROM ${sql.identifier(spec.table)} ORDER BY ${sql.identifier(spec.primaryKeyColumn)} FOR UPDATE
    `);
    for (const raw of result.rows) {
      const id = z.object({ id: z.string() }).safeParse(raw);
      const location = {
        table: spec.table,
        id: id.success ? id.data.id : "invalid-id",
        column: spec.legacyColumn,
      };
      try {
        const row = sourceRowSchema.parse(raw);
        const ref = appSecretColumnRefFromParts(spec, row.identity);
        const ciphertext =
          row.value === null
            ? null
            : row.ciphertext !== null && decryptAppSecret(ref, row.ciphertext) === row.value
              ? row.ciphertext
              : encrypt(ref, row.value);
        const fingerprint =
          spec.fingerprintColumn && row.value !== null ? appSecretFingerprint(row.value) : null;
        if (ciphertext === row.ciphertext && fingerprint === row.fingerprint) continue;
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Offline encryption runs under the migration session lock before app startup.
        await tx.execute(sql`
          UPDATE ${sql.identifier(spec.table)} SET ${sql.identifier(spec.ciphertextColumn)} = ${ciphertext}
          ${spec.fingerprintColumn ? sql`, ${sql.identifier(spec.fingerprintColumn)} = ${fingerprint}` : sql``}
          WHERE ${sql.identifier(spec.primaryKeyColumn)} = ${row.id}
        `);
      } catch {
        throw new AppSecretBackfillError(location);
      }
    }
  }
}
