import {
  schemaCheckFor,
  runtimeSchemaCheckFor,
  registerSchemaCheck,
} from "@better-auth/core/db/internal";
import type { DBAdapter, DBAdapterInstance, DBTransactionAdapter } from "better-auth/types";
import { z } from "zod";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { UNC_CLOUD_PROVIDER } from "@/server/unc-cloud/credential";
import { writeUncCloudLink } from "@/server/unc-cloud/link-write";
import { findManyWithSingleUseOAuthState } from "./single-use-oauth-state";
import { APIError } from "better-auth/api";
import { eq } from "drizzle-orm";
import { users, credentialAccounts } from "@/server/db/schema";
import { authExtensionAccessGate } from "./extensions";
import { allowAuthOperation } from "./auth-operation";
import { readVerifiedForgeOAuth, recordInsertedForgeUser } from "./forge-oauth-context";
import { AppSecretError, decryptAppSecret, encryptAppSecret } from "@/server/app-secrets";
import {
  CREDENTIAL_ACCOUNT_TOKEN_COLUMNS,
  credentialAccountTokenRef,
  type CredentialAccountIdentity,
} from "@/server/app-secrets/credential-accounts";

const tokenFieldsSchema = z.object({
  accessToken: z.string().nullable().optional(),
  refreshToken: z.string().nullable().optional(),
  idToken: z.string().nullable().optional(),
});
const tokenKeys = tokenFieldsSchema.keyof().options;
const identityFields = ["userId", "providerId", "accountId"] as const;
const identitySchema = z.looseObject({
  userId: z.string(),
  providerId: z.string(),
  accountId: z.string(),
});
const identityPatchSchema = z.looseObject({
  userId: z.string().optional(),
  providerId: z.string().optional(),
  accountId: z.string().optional(),
});
const writeTargetSchema = z.looseObject({ id: z.string(), ...identitySchema.shape });
const joinedAccountSchema = z.union([
  z.looseObject(tokenFieldsSchema.shape),
  z.array(z.looseObject(tokenFieldsSchema.shape)),
  z.null(),
]);

function parsedTokens(
  parsed: ReturnType<typeof tokenFieldsSchema.safeParse>,
): z.infer<typeof tokenFieldsSchema> {
  if (!parsed.success) throw new AppSecretError("Invalid auth account token fields");
  return parsed.data;
}

function parsedIdentity(
  parsed: ReturnType<typeof identitySchema.safeParse>,
): CredentialAccountIdentity | null {
  return parsed.success
    ? {
        userId: parsed.data.userId,
        providerId: parsed.data.providerId,
        accountId: parsed.data.accountId,
      }
    : null;
}

/** Token AAD binds user, provider and forge account, so a ciphertext only opens in its own row. */
function transformTokens<T>(
  data: T,
  identity: CredentialAccountIdentity | null,
  transform: typeof encryptAppSecret,
): T {
  const parsed = parsedTokens(tokenFieldsSchema.safeParse(data));
  const patch: z.infer<typeof tokenFieldsSchema> = {};
  for (const key of tokenKeys) {
    const value = parsed[key];
    if (typeof value === "string") {
      if (!identity) throw new AppSecretError("Auth account tokens need the account identity");
      patch[key] = transform(
        credentialAccountTokenRef(CREDENTIAL_ACCOUNT_TOKEN_COLUMNS[key], identity),
        value,
      );
    }
  }
  return Object.assign({}, data, patch);
}

function decryptTokens<T>(row: T): T {
  return transformTokens(row, parsedIdentity(identitySchema.safeParse(row)), decryptAppSecret);
}

function encodeCreate<T>(model: string, data: T): T {
  return model === "account"
    ? transformTokens(data, parsedIdentity(identitySchema.safeParse(data)), encryptAppSecret)
    : data;
}

function decodeResult<T>(model: string, data: T): T {
  if (data === null) return data;
  const result = model === "account" ? decryptTokens(data) : data;
  if (typeof result !== "object" || !("account" in result)) return result;
  if (result.account === undefined) return result;
  const joined = joinedAccountSchema.safeParse(result.account);
  if (!joined.success) throw new AppSecretError("Invalid joined auth account");
  const account = Array.isArray(joined.data)
    ? joined.data.map((row) => decryptTokens(row))
    : joined.data === null
      ? null
      : decryptTokens(joined.data);
  return Object.assign({}, result, { account });
}

/** A projection that reads tokens also reads the identity that opens them. */
function projectIdentity(
  model: string,
  select: string[] | undefined,
): { select: string[] | undefined; added: string[] } {
  if (model !== "account" || !select?.some((field) => tokenKeys.some((key) => key === field)))
    return { select, added: [] };
  const added = identityFields.filter((field) => !select.includes(field));
  return { select: [...select, ...added], added };
}

function withoutFields<T>(row: T, fields: string[]): T {
  if (fields.length === 0 || typeof row !== "object" || row === null) return row;
  const copy = { ...row };
  for (const field of fields) Reflect.deleteProperty(copy, field);
  return copy;
}

type Where = Parameters<DBAdapter["update"]>[0]["where"];
const cloudWriteFields = z.object({
  providerId: z.literal(UNC_CLOUD_PROVIDER),
  userId: z.string().optional(),
  accountId: z.string().optional(),
});

function cloudWriteTarget(where: Where): string | undefined {
  const conditions = Array.isArray(where) ? where : [];
  const [condition] = conditions;
  if (
    conditions.length === 1 &&
    condition?.field === "id" &&
    (!condition.operator || condition.operator === "eq") &&
    typeof condition.value === "string"
  )
    return condition.value;
  return undefined;
}

/**
 * Token writes resolve their single target row first so ciphertext is bound to that row's identity.
 * Credential owner checks pin the checked rows through the subsequent write.
 */
async function boundAccountWrite<P extends object | undefined, R>(
  adapter: DBTransactionAdapter,
  model: string,
  where: Where,
  payload: P,
  write: (where: Where, payload: P) => Promise<R>,
  unmatched: R,
  db?: AppDbOrTx,
): Promise<R> {
  if (model !== "account") return write(where, payload);
  const gated = db !== undefined && authExtensionAccessGate() !== undefined;
  if (payload === undefined && !gated) return write(where, payload);
  const tokens = parsedTokens(tokenFieldsSchema.safeParse(payload ?? {}));
  const identityPatch = identityPatchSchema.safeParse(payload ?? {});
  if (!identityPatch.success) throw new AppSecretError("Invalid auth account identity fields");
  const touchesIdentity = identityFields.some((field) => identityPatch.data[field] !== undefined);
  const needsBinding = touchesIdentity || tokenKeys.some((key) => typeof tokens[key] === "string");
  if (!gated && !needsBinding) return write(where, payload);
  const targets = await adapter.findMany({
    model,
    where,
    select: ["id", ...identityFields],
    ...(needsBinding ? { limit: 2 } : {}),
  });
  if (gated) {
    for (const target of targets) {
      const row = writeTargetSchema.parse(target);
      await requireCredentialAccess(db, row, "credential-update");
    }
  }
  if (!needsBinding) {
    if (!targets.length) return unmatched;
    return write(
      [
        ...where,
        {
          field: "id",
          operator: "in",
          value: targets.map((target) => writeTargetSchema.parse(target).id),
        },
      ],
      payload,
    );
  }
  const [target, extra] = targets;
  if (target === undefined) return unmatched;
  if (extra !== undefined)
    throw new AppSecretError("Auth account token writes must target one account");
  const row = writeTargetSchema.safeParse(target);
  if (!row.success) throw new AppSecretError("Auth account write target lacks its identity");
  const identity = parsedIdentity(identitySchema.safeParse(row.data));
  for (const field of identityFields) {
    const value = identityPatch.data[field];
    if (value !== undefined && value !== row.data[field])
      throw new AppSecretError("Auth account identity is immutable");
  }
  return write(
    [...where, { field: "id", value: row.data.id }],
    transformTokens(payload, identity, encryptAppSecret),
  );
}

function refuseCredential(): never {
  throw APIError.from("FORBIDDEN", { code: "FORBIDDEN", message: "Credential access denied" });
}

function refuseSignup(): never {
  throw APIError.from("FORBIDDEN", { code: "no_linked_user", message: "no_linked_user" });
}

async function requireCredentialAccess(
  db: AppDbOrTx,
  identity: CredentialAccountIdentity,
  operation: "credential-create" | "credential-update",
): Promise<void> {
  if (
    !(await allowAuthOperation(db, identity.userId, operation, {
      providerId: identity.providerId,
      providerAccountId: identity.accountId,
    }))
  )
    refuseCredential();
}

/** Fences the admitted zero-credential decision and the account INSERT against concurrent writes. */
async function lockAdmittedCredential(tx: AppDbOrTx, identity: CredentialAccountIdentity) {
  const admission = readVerifiedForgeOAuth();
  if (
    !admission?.admitted ||
    admission.action === "sign-in" ||
    admission.userId !== identity.userId ||
    admission.providerId !== identity.providerId ||
    admission.providerAccountId !== identity.accountId
  )
    refuseSignup();
  const [target] = await tx
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, identity.userId))
    .for("update");
  if (!target) refuseSignup();
  const [existing] = await tx
    .select({ id: credentialAccounts.id })
    .from(credentialAccounts)
    .where(eq(credentialAccounts.userId, identity.userId))
    .limit(1);
  if (existing) refuseSignup();
}

type AdapterForExecutor = (executor: AppDbOrTx) => DBTransactionAdapter;

function preserveSchemaCheck<T extends object>(source: object, wrapped: T): T {
  const check = schemaCheckFor(source);
  if (check)
    registerSchemaCheck(wrapped, check, { runtimeEnabled: !!runtimeSchemaCheckFor(source) });
  return wrapped;
}

/** Wrap the transaction child too: Drizzle constructs a fresh adapter for each transaction. */
export function encryptAuthTransactionAdapter(
  adapter: DBTransactionAdapter,
  db?: AppDbOrTx,
  adapterForExecutor?: AdapterForExecutor,
): DBTransactionAdapter {
  return preserveSchemaCheck(adapter, {
    ...adapter,
    create: async <T extends object, R = T>(input: {
      model: string;
      data: Omit<T, "id">;
      select?: string[];
      forceAllowId?: boolean;
    }): Promise<R> => {
      const admission = readVerifiedForgeOAuth();
      const creatingAdmittedUser =
        input.model === "user" && admission?.action === "create-user" && admission.admitted;
      const create = async (writer: DBTransactionAdapter) => {
        const projected = projectIdentity(input.model, input.select);
        const addedId =
          creatingAdmittedUser && projected.select && !projected.select.includes("id");
        const select = addedId && projected.select ? [...projected.select, "id"] : projected.select;
        const result = await writer.create<T, R>({
          ...input,
          ...(select ? { select } : {}),
          data: encodeCreate(input.model, input.data),
        });
        if (creatingAdmittedUser) {
          const row = z.object({ id: z.string().min(1) }).parse(result);
          recordInsertedForgeUser(row.id);
        }
        return withoutFields(
          decodeResult(input.model, result),
          addedId ? [...projected.added, "id"] : projected.added,
        );
      };
      if (db && input.model === "account") {
        if (admission?.admitted) {
          if (!adapterForExecutor) return refuseSignup();
          const identity = identitySchema.parse(input.data);
          return db.transaction(async (tx) => {
            await lockAdmittedCredential(tx, identity);
            await requireCredentialAccess(tx, identity, "credential-create");
            return create(adapterForExecutor(tx));
          });
        }
        if (authExtensionAccessGate())
          await requireCredentialAccess(db, identitySchema.parse(input.data), "credential-create");
        const cloud = cloudWriteFields.safeParse(input.data);
        if (cloud.success)
          return (await writeUncCloudLink(db, {
            kind: "create",
            userId: cloud.data.userId,
            accountId: cloud.data.accountId,
          })) as R;
      }
      return create(adapter);
    },
    update: async <T>(input: Parameters<DBAdapter["update"]>[0]) => {
      if (db && input.model === "account" && cloudWriteFields.safeParse(input.update).success) {
        const write = async () =>
          (await writeUncCloudLink(db, {
            kind: "update",
            id: cloudWriteTarget(input.where),
          })) as T;
        return authExtensionAccessGate()
          ? boundAccountWrite(adapter, input.model, input.where, input.update, write, null, db)
          : write();
      }
      return decodeResult(
        input.model,
        await boundAccountWrite(
          adapter,
          input.model,
          input.where,
          input.update,
          (where, update) => adapter.update<T>({ ...input, where, update }),
          null,
          db,
        ),
      );
    },
    updateMany: async (input) =>
      boundAccountWrite(
        adapter,
        input.model,
        input.where,
        input.update,
        (where, update) => adapter.updateMany({ ...input, where, update }),
        0,
        db,
      ),
    findOne: async <T>(input: Parameters<DBAdapter["findOne"]>[0]) => {
      const { select, added } = projectIdentity(input.model, input.select);
      return withoutFields(
        decodeResult(input.model, await adapter.findOne<T>({ ...input, select })),
        added,
      );
    },
    findMany: async <T>(input: Parameters<DBAdapter["findMany"]>[0]) => {
      const { select, added } = projectIdentity(input.model, input.select);
      return (await findManyWithSingleUseOAuthState<T>(adapter, { ...input, select })).map((row) =>
        withoutFields(decodeResult(input.model, row), added),
      );
    },
    consumeOne: async <T>(input: Parameters<DBAdapter["consumeOne"]>[0]) =>
      decodeResult(input.model, await adapter.consumeOne<T>(input)),
    incrementOne: async <T>(input: Parameters<DBAdapter["incrementOne"]>[0]) =>
      decodeResult(
        input.model,
        await boundAccountWrite(
          adapter,
          input.model,
          input.where,
          input.set,
          (where, set) => adapter.incrementOne<T>({ ...input, where, ...(set ? { set } : {}) }),
          null,
          db,
        ),
      ),
  });
}

export function encryptAuthAdapter(
  adapter: DBAdapter,
  db?: AppDbOrTx,
  adapterForExecutor?: AdapterForExecutor,
): DBAdapter {
  return preserveSchemaCheck(adapter, {
    ...encryptAuthTransactionAdapter(adapter, db, adapterForExecutor),
    transaction: async (callback) =>
      adapter.transaction((child) =>
        callback(
          preserveSchemaCheck(
            adapter,
            encryptAuthTransactionAdapter(
              child,
              adapterForExecutor ? db : undefined,
              adapterForExecutor,
            ),
          ),
        ),
      ),
  });
}

export function withEncryptedAuthTokens(
  factory: DBAdapterInstance,
  db?: AppDbOrTx,
  factoryForExecutor?: (executor: AppDbOrTx) => DBAdapterInstance,
): DBAdapterInstance {
  return (options) =>
    encryptAuthAdapter(
      factory(options),
      db,
      factoryForExecutor ? (executor) => factoryForExecutor(executor)(options) : undefined,
    );
}
