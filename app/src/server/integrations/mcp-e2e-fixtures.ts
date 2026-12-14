import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import crypto from "node:crypto";
import { TRPCError } from "@trpc/server";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { mcpSecretBinding, sealedSecretInputSchema } from "@/lib/sealed-secret";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, integrationOauthTokens, secrets } from "@/server/db/schema";
import { requireSecretBinding } from "@/server/kbs/bindings";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";

export function assertNestedRuntimeE2eGate(): void {
  if (!e2eFixturesEnabled() || process.env.UNC_E2E_ALLOW_NESTED_RUNTIME !== "1") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Nested runtime E2E-only endpoint" });
  }
}

export const loopbackMcpIntegrationFixtureSchema = z
  .strictObject({
    accountId: z.string().min(1),
    projectId: z.string().min(1),
    alias: z
      .string()
      .min(1)
      .max(128)
      .refine((value) => value !== "unc"),
    url: z.url().refine((value) => {
      const url = new URL(value);
      return (
        url.protocol === "https:" &&
        url.hostname === "127.0.0.1" &&
        url.username === "" &&
        url.password === "" &&
        url.hash === ""
      );
    }, "MCP fixture destination must be HTTPS on 127.0.0.1 without credentials or fragment"),
    authType: z.enum(["bearer", "oauth"]),
    bearerToken: sealedSecretInputSchema.optional(),
    accessToken: sealedSecretInputSchema.optional(),
    refreshToken: sealedSecretInputSchema.optional(),
    oauthClientId: z.string().trim().min(1).max(512).optional(),
    expiresAt: z.iso.datetime({ offset: true }).nullish(),
  })
  .superRefine((input, ctx) => {
    if (input.authType === "bearer") {
      if (
        !input.bearerToken ||
        input.accessToken ||
        input.refreshToken ||
        input.oauthClientId !== undefined ||
        input.expiresAt !== undefined
      ) {
        ctx.addIssue({
          code: "custom",
          message: "Bearer fixtures require only a sealed bearer token",
        });
      }
    } else if (
      !input.accessToken ||
      !input.refreshToken ||
      !input.oauthClientId ||
      input.bearerToken
    ) {
      ctx.addIssue({
        code: "custom",
        message: "OAuth fixtures require sealed access and refresh tokens and a client id",
      });
    }
  });

export async function seedLoopbackMcpIntegrationFixture(
  db: AppDb,
  input: z.infer<typeof loopbackMcpIntegrationFixtureSchema>,
  createdBy: string,
) {
  assertNestedRuntimeE2eGate();
  const expiresAt = new Date(input.expiresAt ?? Date.now() + 2 * 60 * 60 * 1000);
  if (input.authType === "oauth" && expiresAt.getTime() < Date.now() + 60 * 60 * 1000)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "OAuth fixture expiry must be at least one hour ahead",
    });
  const integrationId = crypto.randomUUID();
  await db.transaction(async (tx) => {
    await tx.insert(accountIntegrations).values({
      id: integrationId,
      accountId: input.accountId,
      provider: "mcp",
      mcpTransport: "http",
      accessMode: "selected_projects",
      displayName: input.alias,
      alias: input.alias,
      url: input.url,
      authType: input.authType,
      oauthClientId: input.oauthClientId ?? null,
      oauthClientSource: input.oauthClientId ? "manual" : null,
      createdBy,
    });
    for (const [secret, name, purpose] of [
      [input.bearerToken, SECRET_NAMES.mcpBearerToken, "mcp-bearer"],
      [input.accessToken, SECRET_NAMES.mcpOauthAccessToken, "mcp-oauth-access"],
      [input.refreshToken, SECRET_NAMES.mcpOauthRefreshToken, "mcp-oauth-refresh"],
    ] as const) {
      if (!secret) continue;
      requireSecretBinding(secret.envelope, mcpSecretBinding(purpose, input.url));
      await putSealedSecret(tx, {
        accountId: input.accountId,
        scope: "account",
        scopeId: integrationId,
        name,
        ...secret,
      });
    }
    if (input.authType === "oauth")
      await tx.insert(integrationOauthTokens).values({
        id: crypto.randomUUID(),
        accountId: input.accountId,
        provider: "mcp",
        accountIntegrationId: integrationId,
        expiresAt,
        credentialRevision: 1,
      });
  });
  return { integrationId };
}

export async function inspectMcpOAuthFixtureState(
  db: AppDb,
  input: { accountId: string; integrationId: string },
) {
  assertNestedRuntimeE2eGate();
  const [state] = await db
    .select({
      credentialRevision: integrationOauthTokens.credentialRevision,
      expiresAt: integrationOauthTokens.expiresAt,
      updatedAt: integrationOauthTokens.updatedAt,
      needsReauthAt: integrationOauthTokens.needsReauthAt,
      refreshLeaseId: integrationOauthTokens.refreshLeaseId,
    })
    .from(integrationOauthTokens)
    .innerJoin(
      accountIntegrations,
      and(
        eq(accountIntegrations.id, integrationOauthTokens.accountIntegrationId),
        eq(accountIntegrations.accountId, integrationOauthTokens.accountId),
        eq(accountIntegrations.provider, integrationOauthTokens.provider),
      ),
    )
    .where(
      and(
        eq(accountIntegrations.id, input.integrationId),
        eq(accountIntegrations.accountId, input.accountId),
        eq(accountIntegrations.provider, "mcp"),
      ),
    )
    .limit(1);
  if (!state) throw new TRPCError({ code: "NOT_FOUND", message: "MCP OAuth state not found" });
  const rows = await db
    .select({
      name: secrets.name,
      kid: secrets.kid,
      ciphertext: secrets.ciphertext,
      bindPurpose: secrets.bindPurpose,
      bindTarget: secrets.bindTarget,
      bindLabel: secrets.bindLabel,
    })
    .from(secrets)
    .where(
      and(
        eq(secrets.accountId, input.accountId),
        eq(secrets.scope, "account"),
        eq(secrets.scopeId, input.integrationId),
        inArray(secrets.name, [
          SECRET_NAMES.mcpOauthAccessToken,
          SECRET_NAMES.mcpOauthRefreshToken,
        ]),
      ),
    );
  const token = (name: string) => {
    const row = rows.find((row) => row.name === name);
    if (!row) return null;
    return {
      kid: row.kid,
      ciphertext: row.ciphertext,
      bindPurpose: row.bindPurpose,
      bindTarget: row.bindTarget,
      bindLabel: row.bindLabel,
    };
  };
  return {
    ...state,
    accessToken: token(SECRET_NAMES.mcpOauthAccessToken),
    refreshToken: token(SECRET_NAMES.mcpOauthRefreshToken),
  };
}
