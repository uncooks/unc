import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import { jsonValueSchema } from "@/lib/json-value";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { appSecretFingerprint, decryptAppSecret, encryptAppSecret } from "./aead";
import {
  APP_SECRET_COLUMNS,
  appSecretColumnRefFromParts,
  appSecretIdentitySql,
  type AppSecretColumnSpec,
} from "./columns";
import {
  GITHUB_APP_SECRET_FIELDS,
  UNC_CLOUD_SECRET_FIELDS,
  instanceSettingSecretRef,
} from "./instance-settings";
import { gitlabInstanceSecretRef } from "./gitlab-instance";
import { activeAppSecretKey, withAppSecretsKeyring } from "./keyring";

/** Each batch uses independent statements on either a pool or a dedicated SQL client. */
export type AppSecretRotationDb = Pick<AppDbOrTx, "execute">;

export interface AppSecretRotationLocation {
  table: string;
  column: string;
  id: string;
}

export class AppSecretRotationError extends Error {
  constructor(location: AppSecretRotationLocation) {
    super(
      `App secret rotation failed: ${location.table} row ${location.id} column ${location.column}`,
    );
    this.name = "AppSecretRotationError";
  }
}

export interface AppSecretRotationOptions {
  check?: boolean;
  batchSize?: number;
  encrypt?: typeof encryptAppSecret;
  /** Runs after encryption and before the CAS, without holding a row lock. */
  beforeCompareAndSet?: (location: AppSecretRotationLocation) => Promise<void>;
}

export interface AppSecretRotationCount {
  table: string;
  column: string;
  rotated: number;
  conflicts: number;
  remaining: number;
}

function staleColumn(spec: AppSecretColumnSpec, kid: string): SQL {
  const ciphertext = sql.identifier(spec.ciphertextColumn);
  return sql`${ciphertext} IS NOT NULL AND (
    split_part(${ciphertext}, '.', 1) IS DISTINCT FROM 'as1'
    OR split_part(${ciphertext}, '.', 2) IS DISTINCT FROM ${kid}
    ${spec.fingerprintColumn ? sql`OR split_part(${sql.identifier(spec.fingerprintColumn)}, '.', 1) IS DISTINCT FROM ${kid}` : sql``}
  )`;
}

function staleEnvelope(value: SQL, kid: string): SQL {
  return sql`(${value} IS NOT NULL AND (split_part(${value}, '.', 1) IS DISTINCT FROM 'as1'
    OR split_part(${value}, '.', 2) IS DISTINCT FROM ${kid}))`;
}

const INSTANCE_SETTING_SECRET_FIELDS = {
  github_app: GITHUB_APP_SECRET_FIELDS,
  unc_cloud: UNC_CLOUD_SECRET_FIELDS,
};

function staleInstanceSetting(key: keyof typeof INSTANCE_SETTING_SECRET_FIELDS, kid: string): SQL {
  const fields = Object.values(INSTANCE_SETTING_SECRET_FIELDS[key]).map((field) =>
    staleEnvelope(sql`value->>${field}`, kid),
  );
  return sql`key = ${key} AND (${sql.join(fields, sql` OR `)})`;
}

function staleGitlabInstance(kid: string): SQL {
  return sql`provider::text = 'gitlab_instance' AND ${staleEnvelope(sql`config->>'clientSecretCiphertext'`, kid)}`;
}

async function rotateGitlabInstances(
  db: AppSecretRotationDb,
  kid: string,
  batchSize: number,
  options: AppSecretRotationOptions,
): Promise<AppSecretRotationCount> {
  const count = {
    table: "account_integrations",
    column: "config.clientSecretCiphertext",
    rotated: 0,
    conflicts: 0,
    remaining: 0,
  };
  if (options.check) return count;
  for (;;) {
    const result = await db.execute(sql`SELECT id, config FROM account_integrations
      WHERE ${staleGitlabInstance(kid)} ORDER BY id LIMIT ${batchSize}`);
    if (result.rows.length === 0) return count;
    for (const raw of result.rows) {
      const parsedId = z.object({ id: z.string() }).safeParse(raw);
      const location = {
        table: count.table,
        column: count.column,
        id: parsedId.success ? parsedId.data.id : "invalid-id",
      };
      try {
        const row = z
          .object({ id: z.string(), config: z.record(z.string(), jsonValueSchema) })
          .parse(raw);
        const envelope = z.string().parse(row.config.clientSecretCiphertext);
        const ref = gitlabInstanceSecretRef(row.id);
        const config = {
          ...row.config,
          clientSecretCiphertext: (options.encrypt ?? encryptAppSecret)(
            ref,
            decryptAppSecret(ref, envelope),
          ),
        };
        await options.beforeCompareAndSet?.(location);
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Online ciphertext rotation compares the whole config and preserves plaintext.
        const updated =
          await db.execute(sql`UPDATE account_integrations SET config = ${JSON.stringify(config)}::jsonb
          WHERE id = ${row.id} AND config = ${JSON.stringify(row.config)}::jsonb RETURNING id`);
        if (updated.rows.length === 0) count.conflicts++;
        else count.rotated++;
      } catch {
        throw new AppSecretRotationError(location);
      }
    }
  }
}

const columnRowSchema = z.object({
  id: z.string(),
  identity: z.array(z.string()),
  ciphertext: z.string(),
  fingerprint: z.string().nullable(),
});

async function rotateColumn(
  db: AppSecretRotationDb,
  spec: AppSecretColumnSpec,
  kid: string,
  batchSize: number,
  options: AppSecretRotationOptions,
): Promise<AppSecretRotationCount> {
  const count = {
    table: spec.table,
    column: spec.ciphertextColumn,
    rotated: 0,
    conflicts: 0,
    remaining: 0,
  };
  if (options.check) return count;
  const encrypt = options.encrypt ?? encryptAppSecret;
  for (;;) {
    const result = await db.execute(sql`
      SELECT ${sql.identifier(spec.primaryKeyColumn)} AS id,
        ${appSecretIdentitySql(spec.identityColumns)} AS identity,
        ${sql.identifier(spec.ciphertextColumn)} AS ciphertext,
        ${spec.fingerprintColumn ? sql.identifier(spec.fingerprintColumn) : sql`NULL::text`} AS fingerprint
      FROM ${sql.identifier(spec.table)} WHERE ${staleColumn(spec, kid)}
      ORDER BY ${sql.identifier(spec.primaryKeyColumn)} LIMIT ${batchSize}
    `);
    if (result.rows.length === 0) return count;
    for (const raw of result.rows) {
      const parsedId = z.object({ id: z.string() }).safeParse(raw);
      const location = {
        table: spec.table,
        column: spec.ciphertextColumn,
        id: parsedId.success ? parsedId.data.id : "invalid-id",
      };
      try {
        const row = columnRowSchema.parse(raw);
        const ref = appSecretColumnRefFromParts(spec, row.identity);
        const plaintext = decryptAppSecret(ref, row.ciphertext);
        const ciphertext = encrypt(ref, plaintext);
        const fingerprint = spec.fingerprintColumn ? appSecretFingerprint(plaintext) : null;
        await options.beforeCompareAndSet?.(location);
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Online storage-only rotation preserves plaintext and uses ciphertext CAS.
        const updated = await db.execute(sql`
          UPDATE ${sql.identifier(spec.table)} SET ${sql.identifier(spec.ciphertextColumn)} = ${ciphertext}
            ${spec.fingerprintColumn ? sql`, ${sql.identifier(spec.fingerprintColumn)} = ${fingerprint}` : sql``}
          WHERE ${sql.identifier(spec.primaryKeyColumn)} = ${row.id}
            AND ${sql.identifier(spec.ciphertextColumn)} = ${row.ciphertext}
            ${spec.fingerprintColumn ? sql`AND ${sql.identifier(spec.fingerprintColumn)} IS NOT DISTINCT FROM ${row.fingerprint}` : sql``}
          RETURNING ${sql.identifier(spec.primaryKeyColumn)}
        `);
        if (updated.rows.length === 0) count.conflicts++;
        else count.rotated++;
      } catch {
        throw new AppSecretRotationError(location);
      }
    }
  }
}

async function rotateInstanceSetting(
  db: AppSecretRotationDb,
  key: keyof typeof INSTANCE_SETTING_SECRET_FIELDS,
  kid: string,
  options: AppSecretRotationOptions,
): Promise<AppSecretRotationCount> {
  const count = {
    table: "instance_settings",
    column: `value.${key}`,
    rotated: 0,
    conflicts: 0,
    remaining: 0,
  };
  if (options.check) return count;
  const encrypt = options.encrypt ?? encryptAppSecret;
  // One row at most, so a lost CAS just rereads it.
  for (;;) {
    const result = await db.execute(sql`
      SELECT key, value FROM instance_settings WHERE ${staleInstanceSetting(key, kid)} LIMIT 1
    `);
    const raw = result.rows[0];
    if (!raw) return count;
    const location = { table: count.table, column: count.column, id: key };
    try {
      const row = z
        .object({ key: z.literal(key), value: z.record(z.string(), jsonValueSchema) })
        .parse(raw);
      const value = { ...row.value };
      for (const [field, property] of Object.entries(INSTANCE_SETTING_SECRET_FIELDS[key])) {
        const envelope = value[property];
        if (envelope === null || envelope === undefined) continue;
        if (typeof envelope !== "string") throw new AppSecretRotationError(location);
        const ref = instanceSettingSecretRef(row.key, field);
        value[property] = encrypt(ref, decryptAppSecret(ref, envelope));
      }
      await options.beforeCompareAndSet?.(location);
      // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Online storage-only rotation preserves plaintext and uses whole-value CAS.
      const updated = await db.execute(sql`
        UPDATE instance_settings SET value = ${JSON.stringify(value)}::jsonb
        WHERE key = ${row.key} AND value = ${JSON.stringify(row.value)}::jsonb
        RETURNING key
      `);
      if (updated.rows.length === 0) count.conflicts++;
      else count.rotated++;
    } catch {
      throw new AppSecretRotationError(location);
    }
  }
}

/** Bounded batches with no long transaction or row locks. A lost CAS is read again next batch. */
export async function rotateAppSecrets(
  db: AppSecretRotationDb,
  options: AppSecretRotationOptions = {},
) {
  const kid = withAppSecretsKeyring((keys) => activeAppSecretKey(keys).kid);
  const batchSize = z
    .number()
    .int()
    .min(1)
    .max(10_000)
    .parse(options.batchSize ?? 100);
  const passes: { count: AppSecretRotationCount; stale: SQL }[] = [];
  for (const spec of APP_SECRET_COLUMNS) {
    passes.push({
      count: await rotateColumn(db, spec, kid, batchSize, options),
      stale: staleColumn(spec, kid),
    });
  }
  for (const key of ["github_app", "unc_cloud"] as const) {
    passes.push({
      count: await rotateInstanceSetting(db, key, kid, options),
      stale: staleInstanceSetting(key, kid),
    });
  }
  passes.push({
    count: await rotateGitlabInstances(db, kid, batchSize, options),
    stale: staleGitlabInstance(kid),
  });
  // Count again after all writes. Other app instances can still write their active kid.
  for (const { count, stale } of passes) {
    const result = await db.execute(sql`
      SELECT count(*)::text AS remaining FROM ${sql.identifier(count.table)} WHERE ${stale}
    `);
    count.remaining = z
      .array(z.object({ remaining: z.string().regex(/^\d+$/) }))
      .parse(result.rows)
      .reduce((sum, row) => sum + Number(row.remaining), 0);
  }
  const counts = passes.map((pass) => pass.count);
  return { kid, counts, converged: counts.every((count) => count.remaining === 0) };
}
