import { assertKbsKeyReady } from "./key-pending";
import { and, eq, sql } from "drizzle-orm";
import { pgTable, text, timestamp } from "drizzle-orm/pg-core";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  computeLast4,
  sealSecret,
  createHpkeSuite,
  decodeBase64Url,
  encodeBase64Url,
  utf8,
  base64UrlSchema,
  gitTokenBinding,
  runtimeEnvBinding,
  mcpSecretBinding,
  type SecretBinding,
} from "@/lib/sealed-secret";
import {
  accountKeys,
  accounts,
  secrets,
  projects,
  accountIntegrations,
  runtimes,
  type SecretScope,
} from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { LocalKbsBroker } from "./key-broker";
import { unwrapPrivateKey } from "./hpke-node";
import { requireMasterKey } from "./master-key";
import { putSealedSecret, SECRET_NAMES } from "./secrets-store";

const columnSchema = z.object({ table_name: z.string(), column_name: z.string() });

export async function legacySecretColumns(db: AppDbOrTx): Promise<Set<string>> {
  const result = await db.execute(sql`
    SELECT table_name, column_name FROM information_schema.columns
    WHERE table_schema = 'public'
      AND ((table_name = 'projects' AND column_name = 'git_token')
        OR (table_name = 'account_integrations' AND column_name IN ('bearer_token', 'static_headers'))
        OR (table_name = 'integration_oauth_tokens' AND column_name IN ('access_token', 'refresh_token'))
        OR (table_name = 'runtimes' AND column_name = 'env'))
  `);
  return new Set(
    z
      .array(columnSchema)
      .parse(result.rows)
      .map((row) => `${row.table_name}.${row.column_name}`),
  );
}

const sourceSchema = z.object({
  id: z.string(),
  account_id: z.string(),
  value: z.string().nullable(),
});
const mapSourceSchema = z.object({
  id: z.string(),
  account_id: z.string(),
  value: z.record(z.string(), z.string()).nullable(),
});
const runtimeSchema = z.object({
  id: z.string(),
  owner_id: z.string(),
  scoped_account_id: z.string().nullable(),
});

interface SourceLocation {
  table: string;
  id: string;
  column: string;
}
interface DesiredSecret extends SourceLocation {
  scope: SecretScope;
  scopeId: string;
  name: string;
  accountId: string;
  plaintext: string;
}
interface SourceOwner extends SourceLocation {
  accountId: string;
}

/** Errors name the source location and never include a credential or database error detail. */
export class SecretBackfillError extends Error {
  constructor(location: SourceLocation) {
    super(`Secret backfill failed: ${location.table} row ${location.id} column ${location.column}`);
    this.name = "SecretBackfillError";
  }
}
function sourceError(location: SourceLocation): Error {
  return new SecretBackfillError(location);
}
function parseSourceRows<T>(
  schema: z.ZodType<T>,
  rows: object[],
  table: string,
  column: string,
): T[] {
  return rows.map((row) => {
    const parsedId = z.object({ id: z.string() }).safeParse(row);
    const id = parsedId.success ? parsedId.data.id : "invalid-id";
    try {
      return schema.parse(row);
    } catch {
      throw sourceError({ table, id, column });
    }
  });
}

function identity(scope: SecretScope, scopeId: string, name: string): string {
  return JSON.stringify([scope, scopeId, name]);
}

export interface BackfillOptions {
  seal?: typeof sealLegacySecret;
}

/** Runs inside the runner's single backfill transaction, with all app instances stopped. */
export async function backfillLegacySecrets(
  tx: AppDbOrTx,
  options: BackfillOptions = {},
): Promise<void> {
  const columns = await legacySecretColumns(tx);
  if (columns.size === 0) return;
  const hasColumn = (table: string, column: string) => columns.has(`${table}.${column}`);
  // JSON projection supports the migration expansion prefix as well as remote-custody schemas.
  const remoteAccountIds = new Set(
    (
      await tx
        .select({ id: accounts.id })
        .from(accounts)
        .where(sql`(to_jsonb(${accounts})->>'kbs_url') IS NOT NULL`)
    ).map((account) => account.id),
  );
  const localSourceRows = <T>(rows: T[]): T[] =>
    rows.filter((row) => {
      const owner = z.object({ account_id: z.string() }).safeParse(row);
      return !owner.success || !remoteAccountIds.has(owner.data.account_id);
    });
  const desired = new Map<string, DesiredSecret>();
  const owners = new Map<string, SourceOwner>();
  const addOwner = (scope: SecretScope, id: string, owner: SourceOwner) => {
    if (remoteAccountIds.has(owner.accountId)) return;
    owners.set(JSON.stringify([scope, id]), owner);
  };
  const add = (input: DesiredSecret) => {
    if (remoteAccountIds.has(input.accountId)) return;
    desired.set(identity(input.scope, input.scopeId, input.name), input);
  };

  // Pin before reading env, including user-owned runtimes with an empty env map.
  const unpinned = await tx.execute(sql`
    SELECT id, owner_id, scoped_account_id FROM runtimes
    WHERE owner_type = 'user' ORDER BY id FOR UPDATE
  `);
  for (const runtime of z.array(runtimeSchema).parse(unpinned.rows)) {
    if (runtime.scoped_account_id && remoteAccountIds.has(runtime.scoped_account_id)) continue;
    const membership = await tx.execute(sql`
      SELECT organization_id FROM members WHERE user_id = ${runtime.owner_id}
      ORDER BY created_at ASC, organization_id ASC LIMIT 1
    `);
    const account = z.array(z.object({ organization_id: z.string() })).parse(membership.rows)[0];
    if (!account)
      throw sourceError({ table: "runtimes", id: runtime.id, column: "scoped_account_id" });
    if (runtime.scoped_account_id === null && remoteAccountIds.has(account.organization_id))
      continue;
    if (runtime.scoped_account_id === null) {
      await assertKbsKeyReady(tx, account.organization_id);
      await tx.execute(
        sql`UPDATE runtimes SET scoped_account_id = ${account.organization_id} WHERE id = ${runtime.id}`,
      );
    }
  }

  const broker = new LocalKbsBroker(tx);
  const publicKeys = new Map<string, { kid: string; publicKey: string }>();
  for (const account of await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(sql`(to_jsonb(${accounts})->>'kbs_url') IS NULL`)
    .orderBy(accounts.id)) {
    publicKeys.set(account.id, await broker.provisionAccount(tx, account.id));
  }

  if (hasColumn("projects", "git_token")) {
    const result = await tx.execute(sql`SELECT id, account_id, git_token AS value FROM projects`);
    for (const row of parseSourceRows(
      sourceSchema,
      localSourceRows(result.rows),
      "projects",
      "git_token",
    )) {
      const location = {
        table: "projects",
        id: row.id,
        column: "git_token",
        accountId: row.account_id,
      };
      addOwner("project", row.id, location);
      if (row.value !== null)
        add({
          ...location,
          scope: "project",
          scopeId: row.id,
          name: SECRET_NAMES.gitToken,
          plaintext: row.value,
        });
    }
  }
  for (const column of ["bearer_token", "static_headers"] as const) {
    if (!hasColumn("account_integrations", column)) continue;
    const result = await tx.execute(
      sql`SELECT id, account_id, ${sql.identifier(column)} AS value FROM account_integrations`,
    );
    if (column === "bearer_token") {
      for (const row of parseSourceRows(
        sourceSchema,
        localSourceRows(result.rows),
        "account_integrations",
        column,
      )) {
        const location = {
          table: "account_integrations",
          id: row.id,
          column,
          accountId: row.account_id,
        };
        addOwner("account", row.id, location);
        if (row.value !== null)
          add({
            ...location,
            scope: "account",
            scopeId: row.id,
            name: SECRET_NAMES.mcpBearerToken,
            plaintext: row.value,
          });
      }
    } else {
      for (const row of parseSourceRows(
        mapSourceSchema,
        localSourceRows(result.rows),
        "account_integrations",
        column,
      )) {
        const location = {
          table: "account_integrations",
          id: row.id,
          column,
          accountId: row.account_id,
        };
        addOwner("account", row.id, location);
        for (const [name, value] of Object.entries(row.value ?? {})) {
          add({
            ...location,
            scope: "account",
            scopeId: row.id,
            name: `${SECRET_NAMES.mcpHeaderPrefix}${name}`,
            plaintext: value,
          });
        }
      }
    }
  }
  for (const [column, name] of [
    ["access_token", SECRET_NAMES.mcpOauthAccessToken],
    ["refresh_token", SECRET_NAMES.mcpOauthRefreshToken],
  ] as const) {
    if (!hasColumn("integration_oauth_tokens", column)) continue;
    const result = await tx.execute(sql`
      SELECT o.id, o.account_integration_id AS scope_id, i.account_id, o.${sql.identifier(column)} AS value
      FROM integration_oauth_tokens o JOIN account_integrations i ON i.id = o.account_integration_id
    `);
    for (const row of parseSourceRows(
      sourceSchema.extend({ scope_id: z.string() }),
      localSourceRows(result.rows),
      "integration_oauth_tokens",
      column,
    )) {
      const location = {
        table: "integration_oauth_tokens",
        id: row.id,
        column,
        accountId: row.account_id,
      };
      if (row.value !== null)
        add({ ...location, scope: "account", scopeId: row.scope_id, name, plaintext: row.value });
    }
  }
  if (hasColumn("runtimes", "env")) {
    const result = await tx.execute(sql`
      SELECT id, CASE WHEN owner_type = 'account' THEN owner_id ELSE scoped_account_id END AS account_id, env AS value FROM runtimes
    `);
    for (const row of parseSourceRows(
      mapSourceSchema,
      localSourceRows(result.rows),
      "runtimes",
      "env",
    )) {
      const location = { table: "runtimes", id: row.id, column: "env", accountId: row.account_id };
      addOwner("runtime", row.id, location);
      for (const [name, value] of Object.entries(row.value ?? {})) {
        add({ ...location, scope: "runtime", scopeId: row.id, name, plaintext: value });
      }
    }
  }

  const migrated = (scope: SecretScope, name: string): boolean => {
    if (scope === "project")
      return name === SECRET_NAMES.gitToken && hasColumn("projects", "git_token");
    if (scope === "runtime") return hasColumn("runtimes", "env");
    return (
      (name === SECRET_NAMES.mcpBearerToken && hasColumn("account_integrations", "bearer_token")) ||
      (name.startsWith(SECRET_NAMES.mcpHeaderPrefix) &&
        hasColumn("account_integrations", "static_headers")) ||
      (name === SECRET_NAMES.mcpOauthAccessToken &&
        hasColumn("integration_oauth_tokens", "access_token")) ||
      (name === SECRET_NAMES.mcpOauthRefreshToken &&
        hasColumn("integration_oauth_tokens", "refresh_token"))
    );
  };
  if (publicKeys.size === 0) return;
  const master = requireMasterKey();
  const privateKeys = new Map<string, Uint8Array<ArrayBuffer>>();
  try {
    const keys = await tx
      .select({
        key: {
          id: accountKeys.id,
          accountId: accountKeys.accountId,
          publicKey: accountKeys.publicKey,
          privateKeyWrapped: accountKeys.privateKeyWrapped,
          status: accountKeys.status,
        },
      })
      .from(accountKeys)
      .innerJoin(accounts, eq(accounts.id, accountKeys.accountId))
      .where(sql`(to_jsonb(${accounts})->>'kbs_url') IS NULL`)
      .then((rows) => rows.map((row) => row.key));
    const keyAccounts = new Map(keys.map((key) => [key.id, key.accountId]));
    for (const key of keys) {
      if (key.privateKeyWrapped === null) continue;
      try {
        privateKeys.set(
          key.id,
          unwrapPrivateKey(master, key.accountId, key.id, key.privateKeyWrapped),
        );
      } catch {
        throw sourceError({ table: "account_keys", id: key.id, column: "private_key_wrapped" });
      }
    }
    const existing = await tx.select().from(historicalSecrets);
    for (const row of existing) {
      if (remoteAccountIds.has(row.accountId)) continue;
      if (!migrated(row.scope, row.name)) continue;
      const id = identity(row.scope, row.scopeId, row.name);
      const input = desired.get(id);
      const owner = owners.get(JSON.stringify([row.scope, row.scopeId]));
      const location = input ?? owner ?? { table: "secrets", id: row.id, column: "kid" };
      if (
        keyAccounts.get(row.kid) !== row.accountId ||
        (owner && owner.accountId !== row.accountId) ||
        (input && input.accountId !== row.accountId)
      ) {
        throw sourceError(location);
      }
      if (!input) {
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Offline backfill uses the historical schema under the migration session lock.
        await tx.delete(historicalSecrets).where(eq(historicalSecrets.id, row.id));
        continue;
      }
      const privateKey = privateKeys.get(row.kid);
      if (!privateKey) throw sourceError(input);
      try {
        const [enc, ct, extra] = row.ciphertext.split(".");
        if (extra !== undefined) throw sourceError(input);
        const envelope = legacyEnvelopeSchema.parse({ kid: row.kid, enc, ct });
        if ((await openLegacySecret(privateKey, envelope)) === input.plaintext) {
          // Keep the envelope stable on retry, including its original timestamps.
          if (row.last4 !== computeLast4(input.plaintext)) {
            // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Offline backfill uses the historical schema under the migration session lock.
            await tx
              .update(historicalSecrets)
              .set({ last4: computeLast4(input.plaintext) })
              .where(
                and(
                  eq(historicalSecrets.id, row.id),
                  eq(historicalSecrets.accountId, input.accountId),
                ),
              );
          }
          desired.delete(id);
        }
      } catch {
        throw sourceError(input);
      }
    }
    for (const input of desired.values()) {
      try {
        const key = publicKeys.get(input.accountId);
        if (!key) throw sourceError(input);
        const envelope = await (options.seal ?? sealLegacySecret)(
          key.publicKey,
          key.kid,
          input.plaintext,
        );
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Offline backfill uses the historical schema under the migration session lock.
        await tx
          .insert(historicalSecrets)
          .values({
            id: randomUUID(),
            accountId: input.accountId,
            scope: input.scope,
            scopeId: input.scopeId,
            name: input.name,
            kid: envelope.kid,
            ciphertext: `${envelope.enc}.${envelope.ct}`,
            last4: computeLast4(input.plaintext),
          })
          .onConflictDoUpdate({
            target: [historicalSecrets.scope, historicalSecrets.scopeId, historicalSecrets.name],
            set: {
              kid: envelope.kid,
              ciphertext: `${envelope.enc}.${envelope.ct}`,
              last4: computeLast4(input.plaintext),
              updatedAt: new Date(),
            },
          });
      } catch {
        throw sourceError(input);
      }
    }
  } finally {
    master.fill(0);
    for (const key of privateKeys.values()) key.fill(0);
  }
}

// This projection matches the expand prefix, before the binding columns exist.
const historicalSecrets = pgTable("secrets", {
  id: text("id").primaryKey(),
  accountId: text("account_id").notNull(),
  scope: text("scope").$type<SecretScope>().notNull(),
  scopeId: text("scope_id").notNull(),
  name: text("name").notNull(),
  kid: text("kid").notNull(),
  ciphertext: text("ciphertext").notNull(),
  last4: text("last4"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
});
const legacyEnvelopeSchema = z
  .object({ kid: z.string().min(1), enc: base64UrlSchema(32), ct: base64UrlSchema(16, 262_156) })
  .strict();
type LegacyEnvelope = z.infer<typeof legacyEnvelopeSchema>;
/** Plaintext-era backfill writes the envelope understood by its expand prefix. */
export async function sealLegacySecret(
  publicKey: string,
  kid: string,
  plaintext: string,
): Promise<LegacyEnvelope> {
  const suite = createHpkeSuite();
  const sender = await suite.createSenderContext({
    recipientPublicKey: await suite.kem.deserializePublicKey(decodeBase64Url(publicKey)),
    info: utf8.encode("unc/sealed-secret/v1"),
  });
  const bytes = utf8.encode(plaintext);
  try {
    return {
      kid,
      enc: encodeBase64Url(sender.enc),
      ct: encodeBase64Url(await sender.seal(bytes, utf8.encode(kid))),
    };
  } finally {
    bytes.fill(0);
  }
}
async function openLegacySecret(
  privateKey: Uint8Array<ArrayBuffer>,
  envelope: LegacyEnvelope,
): Promise<string> {
  const suite = createHpkeSuite();
  const receiver = await suite.createRecipientContext({
    recipientKey: await suite.kem.deserializePrivateKey(privateKey),
    enc: decodeBase64Url(envelope.enc),
    info: utf8.encode("unc/sealed-secret/v1"),
  });
  const bytes = new Uint8Array(
    await receiver.open(decodeBase64Url(envelope.ct), utf8.encode(envelope.kid)),
  );
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } finally {
    bytes.fill(0);
  }
}

/** Detects v1 storage both before and after the binding-column migration. */
export async function hasUnboundSecrets(db: AppDbOrTx): Promise<boolean> {
  const columns = await db.execute(
    sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'secrets'`,
  );
  const names = z
    .array(z.object({ column_name: z.string() }))
    .parse(columns.rows)
    .map((row) => row.column_name);
  if (names.length === 0) return false;
  const rows = names.includes("bind_purpose")
    ? await db.execute(sql`SELECT id FROM secrets WHERE bind_purpose IS NULL LIMIT 1`)
    : await db.execute(sql`SELECT id FROM secrets LIMIT 1`);
  return rows.rows.length > 0;
}

function bindDestination(build: () => SecretBinding): SecretBinding | null {
  try {
    return build();
  } catch {
    return null;
  }
}

/** Runs after all schema migrations, under the runner's maintenance lock. */
export async function upgradeSecretBindings(tx: AppDbOrTx): Promise<void> {
  const rows = await tx
    .select()
    .from(secrets)
    .where(
      and(
        sql`${secrets.bindPurpose} IS NULL`,
        sql`EXISTS (SELECT 1 FROM accounts WHERE accounts.id = ${secrets.accountId} AND (to_jsonb(accounts)->>'kbs_url') IS NULL)`,
      ),
    )
    .orderBy(secrets.id);
  if (rows.length === 0) return;
  const master = requireMasterKey();
  const privateKeys = new Map<string, Uint8Array<ArrayBuffer>>();
  try {
    const keys = await tx
      .select({
        key: {
          id: accountKeys.id,
          accountId: accountKeys.accountId,
          publicKey: accountKeys.publicKey,
          privateKeyWrapped: accountKeys.privateKeyWrapped,
          status: accountKeys.status,
        },
      })
      .from(accountKeys)
      .innerJoin(accounts, eq(accounts.id, accountKeys.accountId))
      .where(sql`(to_jsonb(${accounts})->>'kbs_url') IS NULL`)
      .then((rows) => rows.map((row) => row.key));
    const keysById = new Map(keys.map((key) => [key.id, key]));
    const active = new Map(
      keys.filter((key) => key.status === "active").map((key) => [key.accountId, key]),
    );
    for (const row of rows) {
      const location = { table: "secrets", id: row.id, column: "ciphertext" };
      try {
        let bind: SecretBinding | null = null;
        if (row.scope === "project" && row.name === SECRET_NAMES.gitToken) {
          const [owner] = await tx
            .select({ accountId: projects.accountId, repoUrl: projects.repoUrl })
            .from(projects)
            .where(eq(projects.id, row.scopeId));
          if (owner && owner.accountId !== row.accountId) throw sourceError(location);
          const repoUrl = owner?.repoUrl;
          if (repoUrl) bind = bindDestination(() => gitTokenBinding(repoUrl));
        } else if (row.scope === "runtime") {
          const [owner] = await tx
            .select({ accountId: runtimes.accountId })
            .from(runtimes)
            .where(eq(runtimes.id, row.scopeId));
          if (owner && owner.accountId !== row.accountId) throw sourceError(location);
          if (owner) bind = runtimeEnvBinding(row.name);
        } else if (row.scope === "account") {
          const [owner] = await tx
            .select({ accountId: accountIntegrations.accountId, url: accountIntegrations.url })
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, row.scopeId));
          if (owner && owner.accountId !== row.accountId) throw sourceError(location);
          const url = owner?.url;
          if (url) {
            if (row.name === SECRET_NAMES.mcpBearerToken)
              bind = bindDestination(() => mcpSecretBinding("mcp-bearer", url));
            else if (row.name === SECRET_NAMES.mcpOauthAccessToken)
              bind = bindDestination(() => mcpSecretBinding("mcp-oauth-access", url));
            else if (row.name === SECRET_NAMES.mcpOauthRefreshToken)
              bind = bindDestination(() => mcpSecretBinding("mcp-oauth-refresh", url));
            else if (row.name.startsWith(SECRET_NAMES.mcpHeaderPrefix))
              bind = bindDestination(() =>
                mcpSecretBinding(
                  "mcp-header",
                  url,
                  row.name.slice(SECRET_NAMES.mcpHeaderPrefix.length),
                ),
              );
          }
        }
        if (!bind) {
          await tx.delete(secrets).where(eq(secrets.id, row.id));
          console.warn(`Deleted unbindable secret row ${row.id} scope ${row.scope}`);
          continue;
        }
        const sourceKey = keysById.get(row.kid);
        const destinationKey = active.get(row.accountId);
        if (sourceKey?.accountId !== row.accountId || !destinationKey) throw sourceError(location);
        let privateKey = privateKeys.get(sourceKey.id);
        if (!privateKey) {
          privateKey = unwrapPrivateKey(
            master,
            sourceKey.accountId,
            sourceKey.id,
            requireLocalPrivateKey(sourceKey.privateKeyWrapped),
          );
          privateKeys.set(sourceKey.id, privateKey);
        }
        const [enc, ct, extra] = row.ciphertext.split(".");
        if (extra !== undefined) throw sourceError(location);
        const plaintext = await openLegacySecret(
          privateKey,
          legacyEnvelopeSchema.parse({ kid: row.kid, enc, ct }),
        );
        await putSealedSecret(tx, {
          accountId: row.accountId,
          scope: row.scope,
          scopeId: row.scopeId,
          name: row.name,
          envelope: await sealSecret(destinationKey.publicKey, destinationKey.id, plaintext, bind),
          last4: computeLast4(plaintext),
        });
      } catch {
        throw sourceError(location);
      }
    }
  } finally {
    master.fill(0);
    for (const key of privateKeys.values()) key.fill(0);
  }
}

function requireLocalPrivateKey(value: string | null): string {
  if (value === null) throw new Error("Account key has no local private half");
  return value;
}
