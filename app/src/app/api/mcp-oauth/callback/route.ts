import { bumpCredentialEpoch, clearExternalFailureCauses } from "@/server/external-failure";
import { publicHttpResponse } from "@/server/public-error";
import { onMcpCredentialsChanged } from "@/server/mcp/live-config";
import { mcpSecretBinding, computeLast4, sealSecret } from "@/lib/sealed-secret";
import { decryptMcpCodeVerifier } from "@/server/app-secrets";

import { brokerFor } from "@/server/kbs/key-broker";
import { deleteSecrets, putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import { mcpOAuthFetch } from "@/server/mcp/oauth-http";
import { resolvePublicOrigin } from "@/server/lib/public-origin";
import crypto from "node:crypto";
import { exchangeAuthorization } from "@modelcontextprotocol/sdk/client/auth.js";
import { NextResponse } from "next/server";
import { and, eq, sql } from "drizzle-orm";
import { getAuth } from "@/server/auth/auth";
import { gateSessionHttp } from "@/server/auth/access-gate-http";
import { authExtensionAccessGate } from "@/server/auth/extensions";
import { getDb } from "@/server/db/client";
import {
  accountIntegrations,
  accounts,
  integrationOauthTokens,
  mcpOauthPending,
} from "@/server/db/schema";
import { discoverAuthorizationServer } from "@/server/mcp/oauth-discovery";
import { assertAdminOfAccount } from "@/server/trpc/access";

const base = () => resolvePublicOrigin();

async function orgRedirect(
  accountId: string,
  result: { mcpConnected?: string; mcpError?: string },
): Promise<string> {
  const db = getDb();
  const [account] = await db
    .select({ slug: accounts.slug })
    .from(accounts)
    .where(eq(accounts.id, accountId))
    .limit(1);
  const search = new URLSearchParams({
    ...(account ? { accountSlug: account.slug, settings: "org-integrations" } : {}),
    ...result,
  });
  return `${base()}/home?${search.toString()}`;
}

export async function GET(request: Request) {
  return publicHttpResponse(async () => {
    const readSession = async () => (await getAuth()).api.getSession({ headers: request.headers });
    // An installed gate must authorize the session before an expired state is
    // deleted. Without a gate, leave the session read after state validation.
    const earlySession = authExtensionAccessGate() ? await readSession() : undefined;
    const refusal = await gateSessionHttp(request, earlySession ?? null);
    if (refusal) return refusal;
    const db = getDb();
    const url = new URL(request.url);
    const state = url.searchParams.get("state");
    const code = url.searchParams.get("code");
    const errorParam = url.searchParams.get("error");

    if (!state) return NextResponse.redirect(`${base()}/home?mcpError=missing_state`);

    const [pending] = await db
      .select()
      .from(mcpOauthPending)
      .where(eq(mcpOauthPending.state, state))
      .limit(1);
    if (!pending || pending.expiresAt < new Date()) {
      await db.delete(mcpOauthPending).where(eq(mcpOauthPending.state, state));
      return NextResponse.redirect(`${base()}/home?mcpError=expired_state`);
    }

    const session = earlySession === undefined ? await readSession() : earlySession;
    if (!session) return NextResponse.redirect(`${base()}/home?mcpError=admin_required`);
    if (
      session.user.id !== pending.initiatorUserId ||
      session.session.id !== pending.initiatorSessionId
    ) {
      return NextResponse.redirect(`${base()}/home?mcpError=session_mismatch`);
    }

    const accountId = pending.accountId;
    try {
      await assertAdminOfAccount(db, session.user.id, accountId);
    } catch {
      return NextResponse.redirect(`${base()}/home?mcpError=admin_required`);
    }

    // Single-use claim of this initiator's state. Runs before the provider
    // exchange; a revoke that deletes the row first wins with expired_state.
    const claim = async () => {
      const [row] = await db
        .delete(mcpOauthPending)
        .where(
          and(
            eq(mcpOauthPending.state, state),
            eq(mcpOauthPending.initiatorUserId, session.user.id),
            eq(mcpOauthPending.initiatorSessionId, session.session.id),
          ),
        )
        .returning();
      return row;
    };

    if (errorParam || !code) {
      if (!(await claim())) return NextResponse.redirect(`${base()}/home?mcpError=expired_state`);
      return NextResponse.redirect(
        await orgRedirect(accountId, {
          mcpError: errorParam ? "authorization_failed" : "missing_code",
        }),
      );
    }

    const [server] = await db
      .select({
        id: accountIntegrations.id,
        alias: accountIntegrations.alias,
        url: accountIntegrations.url,
        oauthClientId: accountIntegrations.oauthClientId,
      })
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.id, pending.accountIntegrationId),
          eq(accountIntegrations.accountId, accountId),
          eq(accountIntegrations.provider, "mcp"),
        ),
      )
      .limit(1);
    if (server?.alias == null || server.url === null) {
      if (!(await claim())) return NextResponse.redirect(`${base()}/home?mcpError=expired_state`);
      return NextResponse.redirect(await orgRedirect(accountId, { mcpError: "server_not_found" }));
    }

    // Metadata comes from the authorization server recorded at initiation. A
    // discovery failure happens before the claim, so the state stays retryable.
    let metadata: Awaited<ReturnType<typeof discoverAuthorizationServer>>;
    try {
      metadata = await discoverAuthorizationServer(server.url, pending.authorizationServerUrl);
    } catch {
      return NextResponse.redirect(await orgRedirect(accountId, { mcpError: "discovery_failed" }));
    }

    const claimed = await claim();
    if (!claimed) {
      return NextResponse.redirect(`${base()}/home?mcpError=expired_state`);
    }

    let tokenData: {
      access_token?: string;
      refresh_token?: string;
      expires_in?: number;
      token_type?: string;
    };
    try {
      tokenData = await exchangeAuthorization(claimed.authorizationServerUrl, {
        fetchFn: mcpOAuthFetch,
        metadata,
        clientInformation: { client_id: server.oauthClientId ?? "" },
        authorizationCode: code,
        codeVerifier: decryptMcpCodeVerifier(claimed.state, claimed.codeVerifier),
        redirectUri: claimed.redirectUri,
        resource: new URL(claimed.resource),
      });
    } catch {
      return NextResponse.redirect(
        await orgRedirect(accountId, { mcpError: "token_exchange_failed" }),
      );
    }

    if (typeof tokenData.access_token !== "string" || !tokenData.access_token) {
      return NextResponse.redirect(
        await orgRedirect(accountId, { mcpError: "invalid_token_response" }),
      );
    }

    const accessToken = tokenData.access_token;
    const expiresAt = tokenData.expires_in
      ? new Date(Date.now() + tokenData.expires_in * 1000)
      : null;
    const stored = await db.transaction(async (tx) => {
      const [current] = await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.id, server.id),
            eq(accountIntegrations.accountId, accountId),
            eq(accountIntegrations.provider, "mcp"),
            eq(accountIntegrations.authType, "oauth"),
            // The revision captured when this authorization started: any revoke,
            // reconfiguration or client replacement since then advanced it.
            eq(accountIntegrations.lifecycleRevision, claimed.lifecycleRevision),
          ),
        )
        .for("update");
      if (!current) return false;
      const key = await (await brokerFor(tx, accountId)).publicKey(accountId);
      await putSealedSecret(tx, {
        accountId,
        scope: "account",
        scopeId: server.id,
        name: SECRET_NAMES.mcpOauthAccessToken,
        envelope: await sealSecret(
          key.publicKey,
          key.kid,
          accessToken,
          mcpSecretBinding("mcp-oauth-access", server.url ?? ""),
        ),
        last4: computeLast4(accessToken),
      });
      if (tokenData.refresh_token)
        await putSealedSecret(tx, {
          accountId,
          scope: "account",
          scopeId: server.id,
          name: SECRET_NAMES.mcpOauthRefreshToken,
          envelope: await sealSecret(
            key.publicKey,
            key.kid,
            tokenData.refresh_token,
            mcpSecretBinding("mcp-oauth-refresh", server.url ?? ""),
          ),
          last4: computeLast4(tokenData.refresh_token),
        });
      else await deleteSecrets(tx, "account", server.id, [SECRET_NAMES.mcpOauthRefreshToken]);
      await tx
        .insert(integrationOauthTokens)
        .values({
          id: crypto.randomUUID(),
          accountId,
          provider: "mcp",
          accountIntegrationId: server.id,
          expiresAt,
          tokenEndpoint: claimed.tokenEndpoint,
          credentialRevision: 1,
          needsReauthAt: null,
          updatedAt: new Date(),
        })
        .onConflictDoUpdate({
          target: integrationOauthTokens.accountIntegrationId,
          set: {
            expiresAt,
            tokenEndpoint: claimed.tokenEndpoint,
            credentialRevision: sql`${integrationOauthTokens.credentialRevision} + 1`,
            needsReauthAt: null,
            refreshLeaseId: null,
            refreshLeaseUntil: null,
            refreshRuntimeId: null,
            updatedAt: new Date(),
          },
        });
      await bumpCredentialEpoch(tx, accountId, `mcp:${server.id}`);
      await clearExternalFailureCauses(
        tx,
        { accountId, credentialKey: `mcp:${server.id}` },
        "oauth_reauthorized",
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
            eq(accountIntegrations.accountId, accountId),
            eq(accountIntegrations.provider, "mcp"),
          ),
        );
      return true;
    });
    if (stored) await onMcpCredentialsChanged(db, server.id);
    return NextResponse.redirect(
      await orgRedirect(
        accountId,
        stored ? { mcpConnected: server.alias } : { mcpError: "server_changed" },
      ),
    );
  }, "api/mcp-oauth/callback/route.ts");
}
