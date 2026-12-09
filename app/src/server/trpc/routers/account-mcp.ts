import {
  mcpStdioCommandSchema,
  mcpStdioPackageSchema,
  mcpStdioArgsSchema,
  mcpStdioEnvNameSchema,
} from "@/lib/mcp-stdio";
import { ownKeyRecordSchema } from "@/lib/own-key-record";
import { lockAccountNotDeleting } from "@/server/db/account-deletion-authority";
import { fanOutMcpConfig, onMcpCredentialsChanged } from "@/server/mcp/live-config";
import {
  mcpSecretBinding,
  mcpStdioSecretBinding,
  sealedSecretInputSchema,
} from "@/lib/sealed-secret";
import { requireSecretBinding } from "@/server/kbs/bindings";
import { encryptMcpCodeVerifier } from "@/server/app-secrets";

import {
  deleteSecrets,
  listProjection,
  mcpSecretProjection,
  putSealedSecret,
  SECRET_NAMES,
} from "@/server/kbs/secrets-store";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import { mcpOAuthFetch } from "@/server/mcp/oauth-http";
import { isPublicHttpUrl } from "@/server/network/public-fetch";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import crypto from "node:crypto";
import { registerClient, startAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { and, eq, lt, sql } from "drizzle-orm";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { accountIntegrations, integrationOauthTokens, mcpOauthPending } from "@/server/db/schema";
import type { AppDb } from "@/server/db/client";
import { isUniqueViolation } from "@/server/db/errors";
import { decideClientRegistration } from "@/server/mcp/oauth-client-registration";
import {
  discoverServerOAuth,
  resolveOAuthScope,
  resolveResourceUrl,
} from "@/server/mcp/oauth-discovery";
import { assertAdminOfAccount } from "@/server/trpc/access";
import { protectedProcedure, router } from "@/server/trpc/init";

const aliasSchema = z
  .string()
  .min(1)
  .max(128)
  .refine((a) => a !== "unc", { message: "alias 'unc' is reserved" })
  .refine((alias) => !["__proto__", "constructor", "prototype"].includes(alias), {
    message: "MCP alias is a reserved object key (__proto__, constructor, prototype)",
  });

const headerNameSchema = z.string().min(1).max(256);
const headerValueSchema = sealedSecretInputSchema.nullable();
const MAX_STATIC_HEADERS = 32;
/** Entry lists cross SuperJSON without treating header names as object properties. */
const headersSchema = z
  .union([
    ownKeyRecordSchema(headerNameSchema, headerValueSchema),
    z
      .array(z.tuple([headerNameSchema, headerValueSchema]))
      .max(MAX_STATIC_HEADERS)
      .transform((entries) => Object.fromEntries(entries)),
  ])
  .refine(
    (headers) => Object.keys(headers).length <= MAX_STATIC_HEADERS,
    `At most ${String(MAX_STATIC_HEADERS)} headers`,
  )
  .optional();

const envSchema = z
  .union([
    ownKeyRecordSchema(mcpStdioEnvNameSchema, sealedSecretInputSchema.nullable()),
    z
      .array(z.tuple([mcpStdioEnvNameSchema, sealedSecretInputSchema.nullable()]))
      .max(32)
      .transform((entries) => Object.fromEntries(entries)),
  ])
  .refine((env) => Object.keys(env).length <= 32, "At most 32 environment variables")
  .optional();

const stdioLaunchSchema = z.object({
  command: mcpStdioCommandSchema,
  package: mcpStdioPackageSchema,
  args: mcpStdioArgsSchema,
});

function parseStdioLaunch(input: {
  command: string | null | undefined;
  package: string | null | undefined;
  args: string[] | null;
}) {
  const result = stdioLaunchSchema.safeParse(input);
  if (!result.success)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "A valid stdio command, package and arguments are required",
    });
  return result.data;
}

const mcpMetadata = {
  id: accountIntegrations.id,
  accountId: accountIntegrations.accountId,
  provider: accountIntegrations.provider,
  displayName: accountIntegrations.displayName,
  alias: accountIntegrations.alias,
  url: accountIntegrations.url,
  mcpTransport: accountIntegrations.mcpTransport,
  mcpStdioCommand: accountIntegrations.mcpStdioCommand,
  mcpStdioPackage: accountIntegrations.mcpStdioPackage,
  mcpStdioArgs: accountIntegrations.mcpStdioArgs,
  authType: accountIntegrations.authType,
  oauthClientId: accountIntegrations.oauthClientId,
  oauthClientSource: accountIntegrations.oauthClientSource,
  oauthClientRedirectUri: accountIntegrations.oauthClientRedirectUri,
  oauthClientScope: accountIntegrations.oauthClientScope,
  oauthScopes: accountIntegrations.oauthScopes,
  accessMode: accountIntegrations.accessMode,
  accessRevision: accountIntegrations.accessRevision,
  lifecycleRevision: accountIntegrations.lifecycleRevision,
  disabledAt: accountIntegrations.disabledAt,
  disabledReason: accountIntegrations.disabledReason,
  healthCheckedAt: accountIntegrations.healthCheckedAt,
  healthError: accountIntegrations.healthError,
  createdAt: accountIntegrations.createdAt,
  updatedAt: accountIntegrations.updatedAt,
};
type McpIntegration = Pick<typeof accountIntegrations.$inferSelect, keyof typeof mcpMetadata>;

function assertMcpShape(integration: McpIntegration): asserts integration is McpIntegration & {
  alias: string;
  authType: "none" | "bearer" | "oauth";
} {
  if (
    integration.provider !== "mcp" ||
    integration.alias === null ||
    integration.authType === null
  ) {
    throw new TRPCError({ code: "NOT_FOUND" });
  }
}

async function loadMcpForAdmin(
  db: AppDb,
  userId: string,
  args: { id: string; accountId?: string },
): Promise<McpIntegration & { alias: string; authType: "none" | "bearer" | "oauth" }> {
  const [integration] = await db
    .select(mcpMetadata)
    .from(accountIntegrations)
    .where(
      and(
        eq(accountIntegrations.id, args.id),
        eq(accountIntegrations.provider, "mcp"),
        args.accountId === undefined
          ? undefined
          : eq(accountIntegrations.accountId, args.accountId),
      ),
    )
    .limit(1);
  if (!integration) throw new TRPCError({ code: "NOT_FOUND" });
  assertMcpShape(integration);
  await assertAdminOfAccount(db, userId, integration.accountId);
  return integration;
}

/** OAuth and HTTP credential operations require an HTTP destination. */
function assertHttpMcpShape(
  integration: McpIntegration,
): asserts integration is McpIntegration & { url: string } {
  if (integration.mcpTransport !== "http" || integration.url === null)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Operation requires an HTTP MCP integration",
    });
}

function rejectStdioHttpInputs(input: {
  url?: string;
  authType?: string;
  bearerToken?: z.infer<typeof sealedSecretInputSchema> | null;
  staticHeaders?: Record<string, z.infer<typeof sealedSecretInputSchema> | null>;
  oauthClientId?: string | null;
  oauthScopes?: string | null;
}): void {
  if (
    input.url !== undefined ||
    (input.authType !== undefined && input.authType !== "none") ||
    input.bearerToken !== undefined ||
    input.staticHeaders !== undefined ||
    input.oauthClientId !== undefined ||
    input.oauthScopes !== undefined
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "HTTP credentials and OAuth are unavailable for stdio MCP integrations",
    });
}

function rejectHttpStdioInputs(input: {
  command?: string;
  package?: string;
  args?: string[];
  env?: z.infer<typeof envSchema>;
}): void {
  if (
    input.command !== undefined ||
    input.package !== undefined ||
    input.args !== undefined ||
    input.env !== undefined
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Stdio fields are unavailable for HTTP MCP integrations",
    });
}

async function writeStdioEnv(
  db: AppDbOrTx,
  accountId: string,
  integrationId: string,
  launch: z.infer<typeof stdioLaunchSchema>,
  env: z.infer<typeof envSchema>,
): Promise<void> {
  for (const [name, secret] of Object.entries(env ?? {})) {
    if (secret) {
      requireSecretBinding(
        secret.envelope,
        mcpStdioSecretBinding(launch.command, launch.package, name),
      );
      await putSealedSecret(db, {
        accountId,
        scope: "account",
        scopeId: integrationId,
        name: SECRET_NAMES.mcpEnvPrefix + name,
        ...secret,
      });
    } else await deleteSecrets(db, "account", integrationId, [SECRET_NAMES.mcpEnvPrefix + name]);
  }
  const projection = await listProjection(db, "account", integrationId);
  if (projection.filter((entry) => entry.name.startsWith(SECRET_NAMES.mcpEnvPrefix)).length > 32)
    throw new TRPCError({ code: "BAD_REQUEST", message: "At most 32 environment variables" });
}

function aliasConflict(): TRPCError {
  return new TRPCError({
    code: "CONFLICT",
    message: "An MCP server with this alias already exists in this account",
  });
}

async function mcpResponse(db: AppDbOrTx, integration: McpIntegration) {
  const projection = await listProjection(db, "account", integration.id);
  assertMcpShape(integration);
  return {
    id: integration.id,
    accountId: integration.accountId,
    provider: "mcp" as const,
    displayName: integration.displayName,
    alias: integration.alias,
    url: integration.url,
    transport: integration.mcpTransport,
    command: integration.mcpStdioCommand,
    package: integration.mcpStdioPackage,
    args: integration.mcpStdioArgs,
    authType: integration.authType,
    oauthClientId: integration.oauthClientId,
    oauthScopes: integration.oauthScopes,
    accessMode: integration.accessMode,
    accessRevision: integration.accessRevision,
    lifecycleRevision: integration.lifecycleRevision,
    disabledAt: integration.disabledAt,
    disabledReason: integration.disabledReason,
    healthCheckedAt: integration.healthCheckedAt,
    healthError: integration.healthError,
    ...mcpSecretProjection(projection),
    createdAt: integration.createdAt,
    updatedAt: integration.updatedAt,
  };
}

/** Trim a submitted client id; blank/absent becomes null (stored ids are never blank). */
function normalizeClientId(value: string | null | undefined): string | null {
  const trimmed = value?.trim() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/** The MCP server's host only: its full URL may carry credentials in the path or query. */
function mcpServerHost(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "the server";
  }
}

export const accountMcpRouter = router({
  create: protectedProcedure
    .input(
      z.object({
        accountId: z.string().min(1),
        alias: aliasSchema,
        transport: z.enum(["http", "stdio"]).default("http"),
        command: mcpStdioCommandSchema.optional(),
        package: mcpStdioPackageSchema.optional(),
        args: mcpStdioArgsSchema.optional(),
        env: envSchema,
        url: z
          .url()
          .refine(
            isPublicHttpUrl,
            "MCP destination must be a public HTTP(S) endpoint without credentials",
          )
          .optional(),
        authType: z.enum(["none", "bearer", "oauth"]).default("none"),
        bearerToken: sealedSecretInputSchema.nullish(),
        oauthClientId: z.string().max(512).optional(),
        oauthScopes: z.string().max(1024).optional(),
        staticHeaders: headersSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertAdminOfAccount(ctx.db, ctx.session.user.id, input.accountId);
      if (input.transport === "stdio") {
        rejectStdioHttpInputs(input);
        const launch = parseStdioLaunch({
          command: input.command,
          package: input.package,
          args: input.args ?? [],
        });
        try {
          const result = await ctx.db.transaction(async (tx) => {
            await lockAccountNotDeleting(tx, input.accountId);
            const id = crypto.randomUUID();
            const [row] = await tx
              .insert(accountIntegrations)
              .values({
                id,
                accountId: input.accountId,
                provider: "mcp",
                displayName: input.alias,
                alias: input.alias,
                mcpTransport: "stdio",
                authType: "none",
                mcpStdioCommand: launch.command,
                mcpStdioPackage: launch.package,
                mcpStdioArgs: launch.args,
                createdBy: ctx.session.user.id,
              })
              .returning();
            if (!row) throw new Error("Failed to create MCP integration");
            await writeStdioEnv(tx, input.accountId, id, launch, input.env);
            return mcpResponse(tx, row);
          });
          await fanOutMcpConfig(ctx.db, { accountId: input.accountId });
          return result;
        } catch (error) {
          if (error instanceof Error && isUniqueViolation(error)) throw aliasConflict();
          throw error;
        }
      }
      rejectHttpStdioInputs(input);
      const httpUrl = input.url;
      if (!httpUrl)
        throw new TRPCError({ code: "BAD_REQUEST", message: "HTTP MCP URL is required" });
      const manualClientId = normalizeClientId(input.oauthClientId);
      try {
        const result = await ctx.db.transaction(async (tx) => {
          await lockAccountNotDeleting(tx, input.accountId);
          const id = crypto.randomUUID();
          await tx.insert(accountIntegrations).values({
            id,
            accountId: input.accountId,
            provider: "mcp",
            mcpTransport: "http",
            displayName: input.alias,
            alias: input.alias,
            url: httpUrl,
            authType: input.authType,
            oauthClientId: manualClientId,
            oauthClientSource: manualClientId ? "manual" : null,
            oauthScopes: input.oauthScopes ?? null,
            createdBy: ctx.session.user.id,
          });
          const [row] = await tx
            .select(mcpMetadata)
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, id));
          if (!row) throw new Error("Failed to create MCP integration");
          if (input.bearerToken)
            requireSecretBinding(
              input.bearerToken.envelope,
              mcpSecretBinding("mcp-bearer", httpUrl),
            );
          if (input.bearerToken)
            await putSealedSecret(tx, {
              accountId: input.accountId,
              scope: "account",
              scopeId: row.id,
              name: SECRET_NAMES.mcpBearerToken,
              ...input.bearerToken,
            });
          for (const [name, secret] of Object.entries(input.staticHeaders ?? {})) {
            if (secret)
              requireSecretBinding(secret.envelope, mcpSecretBinding("mcp-header", httpUrl, name));
            if (secret)
              await putSealedSecret(tx, {
                accountId: input.accountId,
                scope: "account",
                scopeId: row.id,
                name: SECRET_NAMES.mcpHeaderPrefix + name,
                ...secret,
              });
          }
          return mcpResponse(tx, row);
        });
        await fanOutMcpConfig(ctx.db, { accountId: input.accountId });
        return result;
      } catch (error) {
        if (error instanceof Error && isUniqueViolation(error)) throw aliasConflict();
        throw error;
      }
    }),
  update: protectedProcedure
    .input(
      z.object({
        id: z.string().min(1),
        accountId: z.string().min(1).optional(),
        alias: aliasSchema.optional(),
        transport: z.enum(["http", "stdio"]).optional(),
        command: mcpStdioCommandSchema.optional(),
        package: mcpStdioPackageSchema.optional(),
        args: mcpStdioArgsSchema.optional(),
        env: envSchema,
        url: z
          .url()
          .refine(
            isPublicHttpUrl,
            "MCP destination must be a public HTTP(S) endpoint without credentials",
          )
          .optional(),
        authType: z.enum(["none", "bearer", "oauth"]).optional(),
        // MINOR 8: nullish() allows explicit null to clear the token
        bearerToken: sealedSecretInputSchema.nullish(),
        // null explicitly clears a hand-entered client id (re-enabling dynamic registration)
        oauthClientId: z.string().max(512).nullish(),
        // null clears configured scopes (falls back on the server's advertised PRM scopes)
        oauthScopes: z.string().max(1024).nullish(),
        staticHeaders: headersSchema,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const server = await loadMcpForAdmin(ctx.db, ctx.session.user.id, input);
      if (input.transport !== undefined && input.transport !== server.mcpTransport)
        throw new TRPCError({ code: "BAD_REQUEST", message: "MCP transport is immutable" });
      if (server.mcpTransport === "stdio") {
        rejectStdioHttpInputs(input);
        const launch = parseStdioLaunch({
          command: input.command ?? server.mcpStdioCommand,
          package: input.package ?? server.mcpStdioPackage,
          args: input.args ?? server.mcpStdioArgs,
        });
        const identityChanged =
          launch.command !== server.mcpStdioCommand || launch.package !== server.mcpStdioPackage;
        try {
          const result = await ctx.db.transaction(async (tx) => {
            const [locked] = await tx
              .select({ revision: accountIntegrations.lifecycleRevision })
              .from(accountIntegrations)
              .where(eq(accountIntegrations.id, server.id))
              .for("update");
            if (!locked || locked.revision !== server.lifecycleRevision)
              throw new TRPCError({ code: "CONFLICT", message: "integration_lifecycle_changed" });
            if (identityChanged) {
              const projection = await listProjection(tx, "account", server.id);
              await deleteSecrets(
                tx,
                "account",
                server.id,
                projection
                  .filter((entry) => entry.name.startsWith(SECRET_NAMES.mcpEnvPrefix))
                  .map((entry) => entry.name),
              );
            }
            await writeStdioEnv(tx, server.accountId, server.id, launch, input.env);
            const [row] = await tx
              .update(accountIntegrations)
              .set({
                ...(input.alias !== undefined
                  ? { alias: input.alias, displayName: input.alias }
                  : {}),
                mcpStdioCommand: launch.command,
                mcpStdioPackage: launch.package,
                mcpStdioArgs: launch.args,
                lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
                updatedAt: new Date(),
              })
              .where(eq(accountIntegrations.id, server.id))
              .returning();
            if (!row) throw new TRPCError({ code: "NOT_FOUND" });
            return mcpResponse(tx, row);
          });
          await fanOutMcpConfig(ctx.db, { accountId: server.accountId });
          return result;
        } catch (error) {
          if (error instanceof Error && isUniqueViolation(error)) throw aliasConflict();
          throw error;
        }
      }
      rejectHttpStdioInputs(input);
      assertHttpMcpShape(server);

      const patch: Partial<typeof accountIntegrations.$inferInsert> = {};
      if (input.alias !== undefined) {
        patch.alias = input.alias;
        patch.displayName = input.alias;
      }
      if (input.url !== undefined) patch.url = input.url;
      if (input.authType !== undefined) patch.authType = input.authType;
      // The settings form always echoes the stored client id back, so only an
      // ACTUAL change counts as hand-entry: re-marking an unchanged value 'manual'
      // would freeze a dynamically-registered client and block re-registration.
      // undefined = not provided (skip); null / blank = clear (re-enables registration).
      const enteredClientId =
        input.oauthClientId === undefined ? undefined : normalizeClientId(input.oauthClientId);
      const clientIdChanged =
        enteredClientId !== undefined && enteredClientId !== server.oauthClientId;
      if (clientIdChanged) {
        patch.oauthClientId = enteredClientId;
        patch.oauthClientSource = enteredClientId ? "manual" : null;
        // Recorded registration inputs describe the replaced client — drop them.
        patch.oauthClientRedirectUri = null;
        patch.oauthClientScope = null;
      }
      if (input.oauthScopes !== undefined) patch.oauthScopes = input.oauthScopes ?? null;

      // Repointing the server at a different URL invalidates everything tied to the
      // old one: the OAuth client is registered at the OLD authorization server, and
      // the stored token was issued by it — forwarding that token to a new host would
      // leak a credential across origins. Reset both so the next connect re-registers.
      const urlChanged = input.url !== undefined && input.url !== server.url;
      if (urlChanged && !clientIdChanged) {
        patch.oauthClientId = null;
        patch.oauthClientSource = null;
        patch.oauthClientRedirectUri = null;
        patch.oauthClientScope = null;
      }
      const clearBearer =
        (urlChanged || (input.authType !== undefined && input.authType !== "bearer")) &&
        input.bearerToken === undefined;

      // A stored token is bound to BOTH the authorization server (url) and the
      // client_id it was issued to, so either changing invalidates it. Dropping it
      // in the same transaction keeps "Connected" from outliving a usable token.
      const authTypeChanged = input.authType !== undefined && input.authType !== server.authType;
      const oauthScopesChanged =
        input.oauthScopes !== undefined && (input.oauthScopes ?? null) !== server.oauthScopes;
      const tokenInvalidated =
        urlChanged || clientIdChanged || authTypeChanged || oauthScopesChanged;

      // Every supplied field may have been a no-op (e.g. the form echoing the stored
      // client id back); drizzle rejects an empty `.set({})`.
      if (
        Object.keys(patch).length === 0 &&
        input.bearerToken === undefined &&
        input.staticHeaders === undefined
      )
        return mcpResponse(ctx.db, server);

      try {
        const result = await ctx.db.transaction(async (tx) => {
          // Serialize credential replacement with callback, refresh and deletion.
          const [locked] = await tx
            .select({ revision: accountIntegrations.lifecycleRevision })
            .from(accountIntegrations)
            .where(eq(accountIntegrations.id, server.id))
            .for("update");
          if (!locked || locked.revision !== server.lifecycleRevision)
            throw new TRPCError({ code: "CONFLICT", message: "integration_lifecycle_changed" });
          if (clearBearer || input.bearerToken === null)
            await deleteSecrets(tx, "account", server.id, [SECRET_NAMES.mcpBearerToken]);
          if (urlChanged) {
            const projection = await listProjection(tx, "account", server.id);
            await deleteSecrets(
              tx,
              "account",
              server.id,
              projection
                .filter((entry) => entry.name.startsWith(SECRET_NAMES.mcpHeaderPrefix))
                .map((entry) => entry.name),
            );
          }
          if (input.bearerToken)
            requireSecretBinding(
              input.bearerToken.envelope,
              mcpSecretBinding("mcp-bearer", input.url ?? server.url),
            );
          if (input.bearerToken)
            await putSealedSecret(tx, {
              accountId: server.accountId,
              scope: "account",
              scopeId: server.id,
              name: SECRET_NAMES.mcpBearerToken,
              ...input.bearerToken,
            });
          for (const [name, secret] of Object.entries(input.staticHeaders ?? {})) {
            if (secret)
              requireSecretBinding(
                secret.envelope,
                mcpSecretBinding("mcp-header", input.url ?? server.url, name),
              );
            if (secret)
              await putSealedSecret(tx, {
                accountId: server.accountId,
                scope: "account",
                scopeId: server.id,
                name: SECRET_NAMES.mcpHeaderPrefix + name,
                ...secret,
              });
            else
              await deleteSecrets(tx, "account", server.id, [SECRET_NAMES.mcpHeaderPrefix + name]);
          }
          if (tokenInvalidated) {
            await deleteSecrets(tx, "account", server.id, [
              SECRET_NAMES.mcpOauthAccessToken,
              SECRET_NAMES.mcpOauthRefreshToken,
            ]);
            await tx
              .update(integrationOauthTokens)
              .set({
                credentialRevision: sql`${integrationOauthTokens.credentialRevision} + 1`,
                needsReauthAt: new Date(),
                expiresAt: null,
                tokenEndpoint: null,
                refreshLeaseId: null,
                refreshLeaseUntil: null,
                refreshRuntimeId: null,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(integrationOauthTokens.accountId, server.accountId),
                  eq(integrationOauthTokens.accountIntegrationId, server.id),
                ),
              );
            await tx
              .delete(mcpOauthPending)
              .where(
                and(
                  eq(mcpOauthPending.accountId, server.accountId),
                  eq(mcpOauthPending.accountIntegrationId, server.id),
                ),
              );
          }
          const [row] = await tx
            .update(accountIntegrations)
            .set({
              ...patch,
              lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(accountIntegrations.id, server.id),
                eq(accountIntegrations.accountId, server.accountId),
                eq(accountIntegrations.provider, "mcp"),
              ),
            )
            .returning();
          if (!row) throw new TRPCError({ code: "NOT_FOUND" });
          return mcpResponse(tx, row);
        });
        await onMcpCredentialsChanged(ctx.db, server.id);
        return result;
      } catch (error) {
        if (error instanceof Error && isUniqueViolation(error)) throw aliasConflict();
        throw error;
      }
    }),

  delete: protectedProcedure
    .input(z.object({ id: z.string().min(1), accountId: z.string().min(1).optional() }))
    .mutation(async ({ ctx, input }) => {
      const server = await loadMcpForAdmin(ctx.db, ctx.session.user.id, input);
      await ctx.db.transaction(async (tx) => {
        await tx
          .select({ id: accountIntegrations.id })
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, server.id))
          .for("update");
        await deleteSecrets(tx, "account", server.id);
        await tx
          .delete(accountIntegrations)
          .where(
            and(
              eq(accountIntegrations.id, server.id),
              eq(accountIntegrations.accountId, server.accountId),
              eq(accountIntegrations.provider, "mcp"),
            ),
          );
      });
      await fanOutMcpConfig(ctx.db, { accountId: server.accountId });
      return { ok: true as const };
    }),

  initiateOAuth: protectedProcedure
    .input(z.object({ id: z.string().min(1), accountId: z.string().min(1).optional() }))
    .mutation(async ({ ctx, input }) => {
      // MINOR 9: Lazy cleanup of stale/expired pending rows
      await ctx.db.delete(mcpOauthPending).where(lt(mcpOauthPending.expiresAt, new Date()));

      const server = await loadMcpForAdmin(ctx.db, ctx.session.user.id, input);
      assertHttpMcpShape(server);

      // 2. Discover OAuth metadata via the SDK (RFC 9728 protected-resource →
      //    RFC 8414/OIDC authorization-server metadata; path-aware) with our
      //    same-origin SSRF guard applied.
      let discovery: Awaited<ReturnType<typeof discoverServerOAuth>>;
      try {
        discovery = await discoverServerOAuth(server.url);
      } catch (err) {
        console.error("[account-mcp] OAuth discovery failed:", err);
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Could not discover OAuth metadata from ${mcpServerHost(server.url)}`,
          cause: err,
        });
      }
      const { authorizationServerUrl, metadata, resourceMetadata } = discovery;

      const redirectUri = `${resolvePublicOrigin()}/api/mcp-oauth/callback`;

      // Scope (SEP-835: configured → PRM scopes) is applied to BOTH dynamic
      // registration and the authorization request so they stay consistent.
      const scope = resolveOAuthScope(server.oauthScopes, resourceMetadata);

      // 3. Dynamic client registration (RFC 7591) when there is no client id, or
      //    when the stored one was registered with a different redirect_uri/scope
      //    (a stale registration makes the authorization server reject every
      //    authorization request with an opaque `invalid_request`).
      let clientId = server.oauthClientId;
      // The callback stores credentials only while the integration is still at
      // the revision this authorization was started under.
      let lifecycleRevision = server.lifecycleRevision;
      const decision = decideClientRegistration(
        server,
        { redirectUri, scope },
        Boolean(metadata.registration_endpoint),
      );
      if (!decision.register && decision.staleRegistration) {
        // Stale client, and the server offers no registration endpoint to fix it —
        // say so instead of letting the authorization request fail opaquely.
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            `The stored OAuth client was registered for redirect_uri ${decision.staleRegistration.redirectUri ?? "(unknown)"}` +
            ` / scope ${decision.staleRegistration.scope ?? "(none)"}, but this connection now needs ${redirectUri}` +
            ` / scope ${scope ?? "(none)"}. The server does not support dynamic client registration —` +
            " register a new client there and enter its client_id.",
        });
      }
      if (decision.register) {
        // ONLY the network call is caught: a DB failure below must surface, not
        // leave us authorizing with a client id that was never persisted.
        let registered: { client_id: string } | null = null;
        try {
          registered = await registerClient(authorizationServerUrl, {
            fetchFn: mcpOAuthFetch,
            metadata,
            clientMetadata: {
              client_name: "unc",
              redirect_uris: [redirectUri],
              grant_types: ["authorization_code", "refresh_token"],
              response_types: ["code"],
              token_endpoint_auth_method: "none",
            },
            scope,
          });
        } catch (err) {
          // A client we KNOW is stale cannot be reused — say so rather than let
          // the authorization server answer with an opaque `invalid_request`.
          if (decision.reason === "drift") {
            console.error("[account-mcp] OAuth client registration failed:", err);
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "The stored OAuth client is stale and re-registering it failed. Check the server configuration and reconnect.",
              cause: err,
            });
          }
          // Otherwise keep any existing client id and fall through: it may still
          // work, and the no-client-id error below covers the case where there is none.
        }

        if (registered) {
          const previousClientId = clientId;
          clientId = registered.client_id;
          lifecycleRevision = await ctx.db.transaction(async (tx) => {
            const [bumped] = await tx
              .update(accountIntegrations)
              .set({
                oauthClientId: clientId,
                oauthClientSource: "dynamic",
                oauthClientRedirectUri: redirectUri,
                oauthClientScope: scope ?? null,
                lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
                updatedAt: new Date(),
              })
              .where(
                and(
                  eq(accountIntegrations.id, server.id),
                  eq(accountIntegrations.accountId, server.accountId),
                  eq(accountIntegrations.provider, "mcp"),
                  // Discovery, scope and the registration request used this
                  // revision; a revoke or reconfiguration since then wins.
                  eq(accountIntegrations.lifecycleRevision, server.lifecycleRevision),
                ),
              )
              .returning({ lifecycleRevision: accountIntegrations.lifecycleRevision });
            if (!bumped)
              throw new TRPCError({ code: "CONFLICT", message: "integration_lifecycle_changed" });
            // Any stored token belongs to the client we just replaced: its refresh
            // token cannot be redeemed under the new client_id. Keep its revision
            // counter and require another OAuth connection.
            if (previousClientId && previousClientId !== clientId) {
              await deleteSecrets(tx, "account", server.id, [
                SECRET_NAMES.mcpOauthAccessToken,
                SECRET_NAMES.mcpOauthRefreshToken,
              ]);
              await tx
                .update(integrationOauthTokens)
                .set({
                  credentialRevision: sql`${integrationOauthTokens.credentialRevision} + 1`,
                  needsReauthAt: new Date(),
                  expiresAt: null,
                  tokenEndpoint: null,
                  refreshLeaseId: null,
                  refreshLeaseUntil: null,
                  refreshRuntimeId: null,
                  updatedAt: new Date(),
                })
                .where(
                  and(
                    eq(integrationOauthTokens.accountId, server.accountId),
                    eq(integrationOauthTokens.accountIntegrationId, server.id),
                  ),
                );
            }
            return bumped.lifecycleRevision;
          });
          await onMcpCredentialsChanged(ctx.db, server.id);
        }
      }

      if (!clientId) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "No OAuth client_id available — configure one manually or ensure the server supports dynamic registration",
        });
      }

      // 4. Generate state (also the pending-row PK).
      const state = crypto.randomBytes(32).toString("hex");

      // 5. Build the authorization URL + PKCE via the SDK. Includes the RFC 8707
      //    `resource` indicator so the issued token is audience-bound. Throws on
      //    an incompatible auth server (no `code` response type / no S256).
      const resource = resolveResourceUrl(server.url, resourceMetadata);
      let authorizationUrl: URL;
      let codeVerifier: string;
      try {
        ({ authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
          metadata,
          clientInformation: { client_id: clientId },
          redirectUrl: redirectUri,
          scope,
          state,
          resource,
        }));
      } catch (err) {
        console.error("[account-mcp] OAuth authorization request failed:", err);
        const incompatibility = !metadata.response_types_supported.includes("code")
          ? "it does not support the authorization code response type"
          : metadata.code_challenge_methods_supported &&
              !metadata.code_challenge_methods_supported.includes("S256")
            ? `it supports PKCE methods ${metadata.code_challenge_methods_supported.join(", ") || "none"}, not S256`
            : null;
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Could not build the OAuth authorization request for ${mcpServerHost(server.url)}${incompatibility ? `: ${incompatibility}` : ""}`,
          cause: err,
        });
      }

      // 6. Delete any existing pending rows for this server before inserting new one.
      await ctx.db
        .delete(mcpOauthPending)
        .where(
          and(
            eq(mcpOauthPending.accountId, server.accountId),
            eq(mcpOauthPending.accountIntegrationId, server.id),
          ),
        );

      // 7. Insert mcpOauthPending (codeVerifier from the SDK). The callback reuses
      //    the recorded resource and authorization server instead of re-running
      //    protected-resource discovery, and fences on the recorded revision.
      await ctx.db.insert(mcpOauthPending).values({
        state,
        accountId: server.accountId,
        accountIntegrationId: server.id,
        initiatorUserId: ctx.session.user.id,
        initiatorSessionId: ctx.session.session.id,
        codeVerifier: encryptMcpCodeVerifier(state, codeVerifier),
        tokenEndpoint: metadata.token_endpoint,
        redirectUri,
        lifecycleRevision,
        resource: resource.href,
        authorizationServerUrl,
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + 10 * 60 * 1000),
      });

      return { authorizationUrl: authorizationUrl.href };
    }),

  revokeOAuth: protectedProcedure
    .input(z.object({ id: z.string().min(1), accountId: z.string().min(1).optional() }))
    .mutation(async ({ ctx, input }) => {
      const server = await loadMcpForAdmin(ctx.db, ctx.session.user.id, input);
      assertHttpMcpShape(server);
      await ctx.db.transaction(async (tx) => {
        await tx
          .select({ id: accountIntegrations.id })
          .from(accountIntegrations)
          .where(eq(accountIntegrations.id, server.id))
          .for("update");
        await deleteSecrets(tx, "account", server.id, [
          SECRET_NAMES.mcpOauthAccessToken,
          SECRET_NAMES.mcpOauthRefreshToken,
        ]);
        await tx
          .update(integrationOauthTokens)
          .set({
            credentialRevision: sql`${integrationOauthTokens.credentialRevision} + 1`,
            needsReauthAt: new Date(),
            expiresAt: null,
            tokenEndpoint: null,
            refreshLeaseId: null,
            refreshLeaseUntil: null,
            refreshRuntimeId: null,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(integrationOauthTokens.accountId, server.accountId),
              eq(integrationOauthTokens.provider, "mcp"),
              eq(integrationOauthTokens.accountIntegrationId, server.id),
            ),
          );
        await tx
          .delete(mcpOauthPending)
          .where(
            and(
              eq(mcpOauthPending.accountId, server.accountId),
              eq(mcpOauthPending.accountIntegrationId, server.id),
            ),
          );
        await tx
          .update(accountIntegrations)
          .set({
            lifecycleRevision: sql`${accountIntegrations.lifecycleRevision} + 1`,
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(accountIntegrations.id, server.id),
              eq(accountIntegrations.accountId, server.accountId),
              eq(accountIntegrations.provider, "mcp"),
            ),
          );
      });
      await onMcpCredentialsChanged(ctx.db, server.id);
      return { ok: true as const };
    }),
});
