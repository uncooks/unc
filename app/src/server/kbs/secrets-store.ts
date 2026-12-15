import { lockPatSlot, patSecretTimestamp } from "@/server/git/pat-storage";
import { armAccountKeyReseal } from "./account-key-reseal-demand";
import { lockAccountKeyGenerations } from "./account-custody";
import { SECRET_NAMES } from "./secret-names";
export { SECRET_NAMES } from "./secret-names";
import { dbNow } from "@/server/db/sql-clock";
import { randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, asc, eq, inArray, sql, type SQLWrapper } from "drizzle-orm";
import { accountKeys, projects, secrets, type SecretScope } from "@/server/db/schema";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import {
  sealedSecretInputSchema,
  sealedEnvelopeSchema,
  type SealedEnvelope,
  type SealedSecretInput,
  type SecretBinding,
} from "@/lib/sealed-secret";

export interface SecretIdentity {
  scope: SecretScope;
  scopeId: string;
  name: string;
}
export interface PutSecretInput extends SecretIdentity, SealedSecretInput {
  accountId: string;
}
export interface SecretProjection {
  name: string;
  last4: string | null;
  updatedAt: Date;
}
export async function putSealedSecret(
  tx: AppDbOrTx,
  input: PutSecretInput,
  options: { allowRetiringKey?: boolean } = {},
): Promise<void> {
  if ("$client" in tx) return tx.transaction((writer) => putSealedSecret(writer, input, options));
  if (input.scope === "project" && input.name === SECRET_NAMES.gitToken)
    await lockProjectSecretOwner(tx, input.scopeId);
  const { envelope, last4 } = sealedSecretInputSchema.parse({
    envelope: input.envelope,
    last4: input.last4,
  });
  if (!input.name || !input.scopeId)
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid secret identity" });
  await lockAccountKeyGenerations(
    tx,
    input.accountId,
    options.allowRetiringKey ? "update" : "share",
  );
  const [key] = await tx
    .select({
      status: accountKeys.status,
      retireRequestedAt: sql<string | null>`to_jsonb(${accountKeys})->>'retire_requested_at'`,
    })
    .from(accountKeys)
    .where(and(eq(accountKeys.id, envelope.kid), eq(accountKeys.accountId, input.accountId)));
  if (
    !key ||
    key.retireRequestedAt ||
    (key.status !== "active" && !(options.allowRetiringKey && key.status === "retiring"))
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: options.allowRetiringKey
        ? "Secret key must be active or retiring and belong to the account"
        : "Secret key must be active and belong to the account",
    });
  const isPat = input.scope !== "runtime" && input.name === SECRET_NAMES.gitPatToken;
  if (
    isPat &&
    (input.scope !== "account" ||
      !(await lockPatSlot(tx, input.accountId, input.scopeId, envelope.bind)))
  )
    throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid account PAT slot or binding" });
  const purpose: SecretBinding["purpose"] =
    input.scope === "runtime"
      ? "runtime-env"
      : isPat || input.scope === "project" || input.name === SECRET_NAMES.gitlabBotToken
        ? "git-token"
        : input.name.startsWith(SECRET_NAMES.mcpEnvPrefix)
          ? "mcp-env"
          : input.name === SECRET_NAMES.mcpBearerToken
            ? "mcp-bearer"
            : input.name === SECRET_NAMES.mcpOauthAccessToken
              ? "mcp-oauth-access"
              : input.name === SECRET_NAMES.mcpOauthRefreshToken
                ? "mcp-oauth-refresh"
                : "mcp-header";
  const label =
    purpose === "runtime-env"
      ? input.name
      : purpose === "mcp-env"
        ? input.name.slice(SECRET_NAMES.mcpEnvPrefix.length)
        : purpose === "mcp-header"
          ? input.name.slice(SECRET_NAMES.mcpHeaderPrefix.length).toLowerCase()
          : "";
  if (envelope.bind.purpose !== purpose)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Invalid secret binding: sealed for purpose ${envelope.bind.purpose}, expected ${purpose}. Re-enter the secret.`,
    });
  if (envelope.bind.label !== label)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: `Invalid secret binding: sealed for label "${envelope.bind.label}", expected "${label}". Re-enter the secret.`,
    });
  if (purpose === "runtime-env" && envelope.bind.target !== "")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Invalid secret binding: a runtime environment secret must not be sealed for a destination. Re-enter the secret.",
    });
  const [written] = await tx
    .insert(secrets)
    .values({
      id: randomUUID(),
      accountId: input.accountId,
      scope: input.scope,
      scopeId: input.scopeId,
      name: input.name,
      kid: envelope.kid,
      bindPurpose: envelope.bind.purpose,
      bindTarget: envelope.bind.target,
      bindLabel: envelope.bind.label,
      ciphertext: `${envelope.enc}.${envelope.ct}`,
      last4,
    })
    .onConflictDoUpdate({
      target: [secrets.scope, secrets.scopeId, secrets.name],
      set: {
        kid: envelope.kid,
        bindPurpose: envelope.bind.purpose,
        bindTarget: envelope.bind.target,
        bindLabel: envelope.bind.label,
        ciphertext: `${envelope.enc}.${envelope.ct}`,
        last4,
        // A stored credential's id and timestamp identify every token replacement.
        updatedAt: sql`greatest(date_trunc('milliseconds', ${secrets.updatedAt}) + interval '1 millisecond', ${dbNow()})`,
      },
      setWhere: eq(secrets.accountId, input.accountId),
    })
    .returning();
  if (!written)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Secret scope belongs to another account",
    });
  if (options.allowRetiringKey && key.status === "retiring")
    await armAccountKeyReseal(tx, input.accountId);
  if (
    (input.scope === "project" && input.name === SECRET_NAMES.gitToken) ||
    (input.scope === "account" && input.name === SECRET_NAMES.gitlabBotToken)
  ) {
    const { bumpCredentialEpoch, clearExternalFailureCauses } =
      await import("@/server/external-failure/cause");
    const credentialKey =
      input.scope === "project" ? `pat:${written.id}` : `gitlab_bot:${input.scopeId}`;
    await bumpCredentialEpoch(tx, input.accountId, credentialKey);
    await clearExternalFailureCauses(
      tx,
      { accountId: input.accountId, credentialKey },
      "credential_replaced",
    );
  }
  if (input.scope === "project" && input.name === SECRET_NAMES.gitToken) {
    const { armProjectHookReconcile } = await import("@/server/git/github-app/project-hook-demand");
    await armProjectHookReconcile(tx, [input.scopeId]);
  }
}

export async function getEnvelopeWithIdentity(
  db: AppDbOrTx,
  identity: SecretIdentity,
  options?: { exactTimestamp: true },
): Promise<{ envelope: SealedEnvelope; secretId: string; secretUpdatedAt: string } | null> {
  const [row] = await db
    .select({
      secretId: secrets.id,
      updatedAt:
        options?.exactTimestamp ||
        (identity.scope === "account" && identity.name === SECRET_NAMES.gitPatToken)
          ? patSecretTimestamp()
          : secrets.updatedAt,
      kid: secrets.kid,
      bindPurpose: secrets.bindPurpose,
      bindTarget: secrets.bindTarget,
      bindLabel: secrets.bindLabel,
      ciphertext: secrets.ciphertext,
    })
    .from(secrets)
    .where(
      and(
        eq(secrets.scope, identity.scope),
        eq(secrets.scopeId, identity.scopeId),
        eq(secrets.name, identity.name),
      ),
    )
    .limit(1);
  if (!row) return null;
  const [enc, ct, extra] = row.ciphertext.split(".");
  if (!enc || !ct || extra !== undefined) throw new Error("Invalid stored secret envelope");
  const envelope = sealedEnvelopeSchema.parse({
    v: 2,
    kid: row.kid,
    enc,
    ct,
    bind: { purpose: row.bindPurpose, target: row.bindTarget, label: row.bindLabel },
  });
  return {
    envelope,
    secretId: row.secretId,
    secretUpdatedAt:
      typeof row.updatedAt === "string" ? row.updatedAt : row.updatedAt.toISOString(),
  };
}

export async function getEnvelope(
  db: AppDbOrTx,
  identity: SecretIdentity,
): Promise<SealedEnvelope | null> {
  return (await getEnvelopeWithIdentity(db, identity))?.envelope ?? null;
}

export async function projectHasGitToken(db: AppDbOrTx, projectId: string): Promise<boolean> {
  const [token] = await db
    .select({ name: secrets.name })
    .from(secrets)
    .where(
      and(
        eq(secrets.scope, "project"),
        eq(secrets.scopeId, projectId),
        eq(secrets.name, SECRET_NAMES.gitToken),
      ),
    )
    .limit(1);
  return Boolean(token);
}

export function listProjection(
  db: AppDbOrTx,
  scope: SecretScope,
  scopeId: string,
): Promise<SecretProjection[]> {
  return db
    .select({ name: secrets.name, last4: secrets.last4, updatedAt: secrets.updatedAt })
    .from(secrets)
    .where(and(eq(secrets.scope, scope), eq(secrets.scopeId, scopeId)))
    .orderBy(asc(secrets.name));
}

export async function listProjectionsByScopeIds(
  db: AppDbOrTx,
  scope: SecretScope,
  scopeIds: string[],
): Promise<Map<string, SecretProjection[]>> {
  const grouped = new Map<string, SecretProjection[]>();
  if (scopeIds.length === 0) return grouped;
  const rows = await db
    .select({
      scopeId: secrets.scopeId,
      name: secrets.name,
      last4: secrets.last4,
      updatedAt: secrets.updatedAt,
    })
    .from(secrets)
    .where(and(eq(secrets.scope, scope), inArray(secrets.scopeId, scopeIds)))
    .orderBy(asc(secrets.scopeId), asc(secrets.name));
  for (const row of rows) {
    const entries = grouped.get(row.scopeId) ?? [];
    entries.push({ name: row.name, last4: row.last4, updatedAt: row.updatedAt });
    grouped.set(row.scopeId, entries);
  }
  return grouped;
}

export function mcpSecretProjection(projection: Pick<SecretProjection, "name" | "last4">[]) {
  const bearer = projection.find((entry) => entry.name === SECRET_NAMES.mcpBearerToken);
  return {
    bearerToken: bearer ? { last4: bearer.last4 } : null,
    env: projection
      .filter((entry) => entry.name.startsWith(SECRET_NAMES.mcpEnvPrefix))
      .map((entry) => ({
        name: entry.name.slice(SECRET_NAMES.mcpEnvPrefix.length),
        last4: entry.last4,
      })),
    staticHeaders: projection
      .filter((entry) => entry.name.startsWith(SECRET_NAMES.mcpHeaderPrefix))
      .map((entry) => ({
        name: entry.name.slice(SECRET_NAMES.mcpHeaderPrefix.length),
        last4: entry.last4,
      })),
  };
}

export async function listEnvelopes(
  db: AppDbOrTx,
  scope: SecretScope,
  scopeId: string,
): Promise<Record<string, SealedEnvelope>> {
  return (await listEnvelopesByScopeIds(db, scope, [scopeId])).get(scopeId) ?? {};
}

/** One sealed-envelope read for a batch of owners, scoped to this call only. */
export async function listEnvelopesByScopeIds(
  db: AppDbOrTx,
  scope: SecretScope,
  scopeIds: string[],
): Promise<Map<string, Record<string, SealedEnvelope>>> {
  const grouped = new Map<string, Record<string, SealedEnvelope>>();
  if (scopeIds.length === 0) return grouped;
  const rows = await db
    .select({
      scopeId: secrets.scopeId,
      name: secrets.name,
      kid: secrets.kid,
      bindPurpose: secrets.bindPurpose,
      bindTarget: secrets.bindTarget,
      bindLabel: secrets.bindLabel,
      ciphertext: secrets.ciphertext,
    })
    .from(secrets)
    .where(and(eq(secrets.scope, scope), inArray(secrets.scopeId, scopeIds)))
    .orderBy(asc(secrets.name));
  return decodeSealedEnvelopeRows(rows);
}

type SealedEnvelopeRow = Pick<
  typeof secrets.$inferSelect,
  "scopeId" | "name" | "kid" | "bindPurpose" | "bindTarget" | "bindLabel" | "ciphertext"
>;

/** Sealed bytes only; envelope validation remains in the shared decoder. */
export function sealedEnvelopeRowsSql(scope: SecretScope, scopeId: SQLWrapper | string) {
  return sql<SealedEnvelopeRow[]>`(SELECT coalesce(jsonb_agg(jsonb_build_object(
    'scopeId', secrets.scope_id, 'name', secrets.name, 'kid', secrets.kid,
    'bindPurpose', secrets.bind_purpose, 'bindTarget', secrets.bind_target,
    'bindLabel', secrets.bind_label, 'ciphertext', secrets.ciphertext
  ) ORDER BY secrets.name), '[]'::jsonb) FROM secrets
  WHERE secrets.scope = ${scope} AND secrets.scope_id = ${scopeId})`;
}

export function decodeSealedEnvelopeRows(rows: readonly SealedEnvelopeRow[]) {
  const grouped = new Map<string, Record<string, SealedEnvelope>>();
  for (const row of rows) {
    const [enc, ct, extra] = row.ciphertext.split(".");
    if (!enc || !ct || extra !== undefined) throw new Error("Invalid stored secret envelope");
    const entries = grouped.get(row.scopeId) ?? {};
    const envelope = sealedEnvelopeSchema.parse({
      v: 2,
      kid: row.kid,
      enc,
      ct,
      bind: { purpose: row.bindPurpose, target: row.bindTarget, label: row.bindLabel },
    });
    grouped.set(row.scopeId, { ...entries, [row.name]: envelope });
  }
  return grouped;
}

export async function deleteSecrets(
  tx: AppDbOrTx,
  scope: SecretScope,
  scopeId: string,
  names?: string[],
): Promise<void> {
  if (names?.length === 0) return;
  if (scope === "project" && (!names || names.includes(SECRET_NAMES.gitToken)))
    await lockProjectSecretOwner(tx, scopeId);
  await tx
    .delete(secrets)
    .where(
      and(
        eq(secrets.scope, scope),
        eq(secrets.scopeId, scopeId),
        names ? inArray(secrets.name, names) : undefined,
      ),
    );
  if (scope === "project" && (!names || names.includes(SECRET_NAMES.gitToken))) {
    const { armProjectHookReconcile } = await import("@/server/git/github-app/project-hook-demand");
    await armProjectHookReconcile(tx, [scopeId]);
  }
}

/** A correlated EXISTS whose owning id expression belongs to the outer query. */
export function secretExistsSql(scope: SecretScope, scopeId: ReturnType<typeof sql>, name: string) {
  return sql<boolean>`EXISTS (SELECT 1 FROM secrets s WHERE s.scope = ${scope} AND s.scope_id = ${scopeId} AND s.name = ${name})`;
}

/** Project PAT writers serialize with authority checks before changing the secret. */
async function lockProjectSecretOwner(tx: AppDbOrTx, projectId: string): Promise<void> {
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for("no key update");
}
