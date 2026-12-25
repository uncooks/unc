import { sqlProfileFixture } from "./sql-profile/context";
import { randomUUID } from "node:crypto";
import {
  ACCOUNT_KEY_RELEASE_INFO,
  createHpkeSuite,
  decodeBase64Url,
  SEALED_SECRET_INFO,
  sealedEnvelopeSchema,
  secretAad,
  utf8,
  type SealedEnvelope,
  computeLast4,
  sealSecret,
  gitTokenBinding,
  runtimeEnvBinding,
  mcpSecretBinding,
  type SecretBinding,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import { generateAccountKeyPair } from "@/server/kbs/hpke-node";
import { and, eq, isNull } from "drizzle-orm";
import {
  accounts,
  projects,
  accountIntegrations,
  accountIntegrationProjects,
  secrets,
  type GitProvider,
} from "@/server/db/schema";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { gitPatConfigSchema, gitPatCoverageSchema } from "@/server/db/json-types";
import { defaultProjectRemote } from "@/server/git/project-remotes";
import { requireRemoteSelection } from "@/server/git/remote-connection";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { LocalKbsBroker, type PublicAccountKey } from "@/server/kbs/key-broker";
import {
  getEnvelope,
  putSealedSecret,
  SECRET_NAMES,
  type SecretIdentity,
} from "@/server/kbs/secrets-store";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/** Provision explicitly; a missing account or master key remains an error. */
export const provisionTestAccountKeys = sqlProfileFixture(
  "provisionTestAccountKeys",
  provisionTestAccountKeysImpl,
);

function provisionTestAccountKeysImpl(db: AppDbOrTx, accountId: string): Promise<PublicAccountKey> {
  return new LocalKbsBroker(db).provisionAccount(db, accountId);
}

/** Raw-SQL seeders keep the transaction boundary on their dedicated session. */
export const provisionTestAccountKeysForPostgres = sqlProfileFixture(
  "provisionTestAccountKeysForPostgres",
  provisionTestAccountKeysForPostgresImpl,
);

function provisionTestAccountKeysForPostgresImpl(
  session: { db: AppDbOrTx },
  accountId: string,
): Promise<PublicAccountKey> {
  return provisionTestAccountKeys(session.db, accountId);
}

export const seedAccount = sqlProfileFixture("seedAccount", seedAccountImpl);

async function seedAccountImpl(
  db: AppDbOrTx,
  input: Omit<typeof accounts.$inferInsert, "id" | "createdAt"> & { id?: string; createdAt?: Date },
): Promise<typeof accounts.$inferSelect> {
  return db.transaction(async (tx) => {
    const [account] = await tx
      .insert(accounts)
      .values({ ...input, id: input.id ?? randomUUID(), createdAt: input.createdAt ?? new Date() })
      .returning();
    if (!account) throw new Error("Account fixture insert returned no row");
    await provisionTestAccountKeys(tx, account.id);
    return account;
  });
}

/** Seal router input without writing a row or silently provisioning an account. */
export const sealTestSecret = sqlProfileFixture("sealTestSecret", sealTestSecretImpl);

async function sealTestSecretImpl(
  db: AppDbOrTx,
  accountId: string,
  plaintext: string,
  bind: SecretBinding = gitTokenBinding("https://github.com"),
): Promise<SealedSecretInput> {
  const key = await new LocalKbsBroker(db).publicKey(accountId);
  return {
    envelope: await sealSecret(key.publicKey, key.kid, plaintext, bind),
    last4: computeLast4(plaintext),
  };
}

export const seedSecret = sqlProfileFixture("seedSecret", seedSecretImpl);

async function seedSecretImpl(
  db: AppDbOrTx,
  input: SecretIdentity & { accountId: string; plaintext: string },
): Promise<SealedSecretInput> {
  let bind: SecretBinding;
  if (input.scope === "runtime") bind = runtimeEnvBinding(input.name);
  else if (input.scope === "project") {
    const [project] = await db
      .select({ accountId: projects.accountId })
      .from(projects)
      .where(eq(projects.id, input.scopeId));
    const remote = project
      ? await defaultProjectRemote(db, { accountId: project.accountId, projectId: input.scopeId })
      : null;
    bind = gitTokenBinding(remote?.origin ?? "https://github.com");
  } else if (input.name === SECRET_NAMES.gitlabBotToken) {
    const [integration] = await db
      .select({ config: accountIntegrations.config })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, input.scopeId));
    const host =
      integration?.config && "host" in integration.config ? integration.config.host : "gitlab.com";
    bind = gitTokenBinding(`https://${host}`);
  } else {
    const [integration] = await db
      .select({ url: accountIntegrations.url })
      .from(accountIntegrations)
      .where(eq(accountIntegrations.id, input.scopeId));
    const purpose =
      input.name === SECRET_NAMES.mcpBearerToken
        ? "mcp-bearer"
        : input.name === SECRET_NAMES.mcpOauthAccessToken
          ? "mcp-oauth-access"
          : input.name === SECRET_NAMES.mcpOauthRefreshToken
            ? "mcp-oauth-refresh"
            : "mcp-header";
    bind = mcpSecretBinding(
      purpose,
      integration?.url ?? "https://mcp.example.test",
      input.name.slice(SECRET_NAMES.mcpHeaderPrefix.length),
    );
  }
  const sealed = await sealTestSecret(db, input.accountId, input.plaintext, bind);
  await putSealedSecret(db, { ...input, ...sealed });
  return sealed;
}

export const seedProjectGitToken = sqlProfileFixture(
  "seedProjectGitToken",
  seedProjectGitTokenImpl,
);

/** Provision an account PAT with an exact stored slot witness, without a provider call. */
export async function seedTestGitPat(
  db: AppDbOrTx,
  input: {
    accountId: string;
    gitProvider: GitProvider;
    origin: string;
    plaintext?: string;
    projectIds?: readonly string[];
    repositories: readonly { repoUrl: string; repoUrlKey: string; forgeRepoId: string | null }[];
  },
): Promise<string> {
  const { accountId, gitProvider, origin, projectIds, repositories } = input;
  const id = randomUUID();
  const sealed = await sealTestSecret(
    db,
    accountId,
    input.plaintext ?? "fixture-repo-token",
    gitTokenBinding(origin),
  );
  const initialConfig = {
    provider: gitProvider,
    origin,
    owner: { login: "fixture", email: null },
    expiresAt: null,
    refreshSeq: 0,
    verifiedSecret: null,
  } as const;
  await db.transaction(async (tx) => {
    await tx.insert(accountIntegrations).values({
      id,
      accountId,
      provider: "git_pat",
      displayName: "Fixture Git PAT",
      accessMode: projectIds === undefined ? "all_projects" : "selected_projects",
      config: initialConfig,
      coverage: [],
    });
    await putSealedSecret(tx, {
      ...sealed,
      accountId,
      scope: "account",
      scopeId: id,
      name: SECRET_NAMES.gitPatToken,
    });
    const [verifiedSecret] = await tx
      .select({ id: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(and(eq(secrets.scopeId, id), eq(secrets.name, SECRET_NAMES.gitPatToken)));
    if (!verifiedSecret) throw new Error("Missing fixture PAT slot");
    const verifiedAt = new Date().toISOString();
    await tx
      .update(accountIntegrations)
      .set({
        config: { ...initialConfig, verifiedSecret },
        coverage: repositories.map(({ repoUrl, repoUrlKey, forgeRepoId }) => {
          if (!forgeRepoId) throw new Error("Missing fixture repository ID");
          return { repoUrl, repoUrlKey, forgeRepoId, verifiedAt };
        }),
      })
      .where(eq(accountIntegrations.id, id));
    if (projectIds?.length) {
      await tx
        .insert(accountIntegrationProjects)
        .values(
          projectIds.map((projectId) => ({ accountId, projectId, accountIntegrationId: id })),
        );
    }
  });
  return id;
}

/** Seed or replace the fixture account PAT scoped to this project and its exact default. */
async function seedProjectGitTokenImpl(
  db: AppDbOrTx,
  input: { accountId: string; projectId: string; plaintext?: string },
): Promise<SealedSecretInput> {
  const { accountId, projectId } = input;
  const remote = await defaultProjectRemote(db, input);
  if (!remote?.forgeRepoId) throw new Error("Missing verified fixture attachment");
  const plaintext = input.plaintext ?? "synthetic-project-git-token";
  return db.transaction(async (tx) => {
    const rows = await tx
      .select({ integration: accountIntegrations })
      .from(accountIntegrationProjects)
      .innerJoin(
        accountIntegrations,
        eq(accountIntegrations.id, accountIntegrationProjects.accountIntegrationId),
      )
      .where(
        and(
          eq(accountIntegrationProjects.projectId, projectId),
          eq(accountIntegrations.accountId, accountId),
          eq(accountIntegrations.provider, "git_pat"),
          eq(accountIntegrations.displayName, "Fixture Git PAT"),
          isNull(accountIntegrations.disabledAt),
        ),
      );
    const matches = rows.filter(({ integration }) => {
      const coverage = gitPatCoverageSchema.safeParse(integration.coverage).data;
      return (
        coverage?.length === 1 &&
        coverage[0]?.repoUrlKey === remote.repoUrlKey &&
        coverage[0].forgeRepoId === remote.forgeRepoId
      );
    });
    if (matches.length > 1) throw new Error("Ambiguous fixture PAT");
    const existing = matches[0]?.integration;
    if (!existing) {
      const scopeId = await seedTestGitPat(tx, {
        accountId,
        gitProvider: remote.gitProvider,
        origin: remote.origin,
        plaintext,
        projectIds: [projectId],
        repositories: [remote],
      });
      const envelope = await getEnvelope(tx, {
        scope: "account",
        scopeId,
        name: SECRET_NAMES.gitPatToken,
      });
      if (!envelope) throw new Error("Missing fixture envelope");
      return { envelope, last4: computeLast4(plaintext) };
    }
    const sealed = await sealTestSecret(tx, accountId, plaintext, gitTokenBinding(remote.origin));
    await putSealedSecret(tx, {
      accountId,
      scope: "account",
      scopeId: existing.id,
      name: SECRET_NAMES.gitPatToken,
      ...sealed,
    });
    const [verifiedSecret] = await tx
      .select({ id: secrets.id, updatedAt: patSecretTimestamp() })
      .from(secrets)
      .where(and(eq(secrets.scopeId, existing.id), eq(secrets.name, SECRET_NAMES.gitPatToken)));
    if (!verifiedSecret) throw new Error("Missing fixture PAT slot");
    const config = gitPatConfigSchema.parse(existing.config);
    await tx
      .update(accountIntegrations)
      .set({ config: { ...config, verifiedSecret } })
      .where(eq(accountIntegrations.id, existing.id));
    return sealed;
  });
}

export interface McpSecretFixture {
  accountId: string;
  integrationId: string;
  bearerToken?: string | null;
  staticHeaders?: Record<string, string> | null;
  accessToken?: string | null;
  refreshToken?: string | null;
}

export const seedMcpSecrets = sqlProfileFixture("seedMcpSecrets", seedMcpSecretsImpl);

async function seedMcpSecretsImpl(
  db: AppDbOrTx,
  input: McpSecretFixture,
): Promise<Record<string, SealedSecretInput>> {
  const values: Record<string, string> = {};
  if (typeof input.bearerToken === "string")
    values[SECRET_NAMES.mcpBearerToken] = input.bearerToken;
  if (typeof input.accessToken === "string")
    values[SECRET_NAMES.mcpOauthAccessToken] = input.accessToken;
  if (typeof input.refreshToken === "string")
    values[SECRET_NAMES.mcpOauthRefreshToken] = input.refreshToken;
  for (const [name, value] of Object.entries(input.staticHeaders ?? {})) {
    values[`${SECRET_NAMES.mcpHeaderPrefix}${name}`] = value;
  }
  return seedNamedSecrets(db, input.accountId, "account", input.integrationId, values);
}

export const seedRuntimeEnv = sqlProfileFixture("seedRuntimeEnv", seedRuntimeEnvImpl);

function seedRuntimeEnvImpl(
  db: AppDbOrTx,
  input: { accountId: string; runtimeId: string; env: Record<string, string> },
): Promise<Record<string, SealedSecretInput>> {
  return seedNamedSecrets(db, input.accountId, "runtime", input.runtimeId, input.env);
}

async function seedNamedSecrets(
  db: AppDbOrTx,
  accountId: string,
  scope: SecretIdentity["scope"],
  scopeId: string,
  values: Record<string, string>,
): Promise<Record<string, SealedSecretInput>> {
  const sealed: Record<string, SealedSecretInput> = {};
  for (const [name, plaintext] of Object.entries(values)) {
    sealed[name] = await seedSecret(db, { accountId, scope, scopeId, name, plaintext });
  }
  return sealed;
}

export const openSealedSecret = sqlProfileFixture("openSealedSecret", openSealedSecretImpl);

async function openSealedSecretImpl(
  privateKey: Uint8Array<ArrayBuffer>,
  input: SealedEnvelope,
): Promise<string> {
  const envelope = sealedEnvelopeSchema.parse(input);
  const suite = createHpkeSuite();
  const recipientKey = await suite.kem.deserializePrivateKey(privateKey);
  const receiver = await suite.createRecipientContext({
    recipientKey,
    enc: decodeBase64Url(envelope.enc),
    info: utf8.encode(SEALED_SECRET_INFO),
  });
  const plaintext = new Uint8Array(
    await receiver.open(decodeBase64Url(envelope.ct), secretAad(envelope.kid, envelope.bind)),
  );
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(plaintext);
  } finally {
    plaintext.fill(0);
  }
}

/** Test-only decoding of account keys released to a synthetic runtime recipient. */
export const releaseTestAccountKeys = sqlProfileFixture(
  "releaseTestAccountKeys",
  releaseTestAccountKeysImpl,
);

async function releaseTestAccountKeysImpl(db: AppDbOrTx, accountId: string) {
  const recipient = await generateAccountKeyPair();
  const opened: { kid: string; privateKey: Uint8Array<ArrayBuffer> }[] = [];
  try {
    const released = await new LocalKbsBroker(db).release(accountId, {
      kind: "runtime",
      runtimePublicKey: recipient.publicKey,
    });
    const suite = createHpkeSuite();
    for (const key of released) {
      const receiver = await suite.createRecipientContext({
        recipientKey: await suite.kem.deserializePrivateKey(recipient.privateKey),
        enc: decodeBase64Url(key.enc),
        info: utf8.encode(ACCOUNT_KEY_RELEASE_INFO),
      });
      opened.push({
        kid: key.kid,
        privateKey: new Uint8Array(
          await receiver.open(decodeBase64Url(key.ct), utf8.encode(key.kid)),
        ),
      });
    }
    return opened;
  } catch (error) {
    for (const key of opened) key.privateKey.fill(0);
    throw error;
  } finally {
    recipient.privateKey.fill(0);
  }
}

export const openTestSecret = sqlProfileFixture("openTestSecret", openTestSecretImpl);

async function openTestSecretImpl(
  db: AppDbOrTx,
  accountId: string,
  envelope: SealedEnvelope,
): Promise<string> {
  const keys = await releaseTestAccountKeys(db, accountId);
  try {
    const key = keys.find((candidate) => candidate.kid === envelope.kid);
    if (!key) throw new Error("Secret key does not belong to the account");
    return await openSealedSecret(key.privateKey, envelope);
  } finally {
    for (const key of keys) key.privateKey.fill(0);
  }
}

/** Read the selected PAT envelope for the fixture's exact default attachment. */
export const projectGitEnvelope = sqlProfileFixture("projectGitEnvelope", projectGitEnvelopeImpl);

async function projectGitEnvelopeImpl(db: AppDbOrTx, projectId: string) {
  const [project] = await db
    .select({ accountId: projects.accountId })
    .from(projects)
    .where(eq(projects.id, projectId));
  if (!project) return null;
  const ref = { ...project, projectId };
  const remote = await defaultProjectRemote(db, ref);
  if (!remote) return null;
  try {
    const selection = await requireRemoteSelection(
      db,
      { ...ref, remoteId: remote.id },
      "publication",
    );
    return selection.anchor.kind === "pat" ? selection.envelope : null;
  } catch (error) {
    if (error instanceof CoverageChangedError) return null;
    throw error;
  }
}

/** The OAuth client recorded on links from `seedTestUserCredentialFence`. */
export const TEST_USER_CREDENTIAL_CLIENT_ID = "test-user-credential-client";

/** Seed a persisted link for dispatch-fence tests that override token selection. */
export const seedTestUserCredentialFence = sqlProfileFixture(
  "seedTestUserCredentialFence",
  seedTestUserCredentialFenceImpl,
);

async function seedTestUserCredentialFenceImpl(
  db: AppDbOrTx,
  userId: string,
  linkId = "link",
  forgeUserId = "42",
) {
  const { credentialAccounts } = await import("@/server/db/schema");
  const { encryptAppSecret } = await import("@/server/app-secrets");
  const { credentialAccountTokenRef } = await import("@/server/app-secrets/credential-accounts");
  const { userCredentialFence } = await import("@/server/git/user-credential-fence");
  const [link] = await db
    .insert(credentialAccounts)
    .values({
      id: linkId,
      userId,
      providerId: "github",
      accountId: forgeUserId,
      oauthClientId: TEST_USER_CREDENTIAL_CLIENT_ID,
      accessToken: encryptAppSecret(
        credentialAccountTokenRef("access_token_ciphertext", {
          userId,
          providerId: "github",
          accountId: forgeUserId,
        }),
        "synthetic-linked-token",
      ),
    })
    .returning();
  if (!link) throw new Error("Missing fixture link");
  return userCredentialFence(link);
}

/** Store an unsent push command whose writer is the linked account `linkId`. */
export const freezeLinkedPush = sqlProfileFixture("freezeLinkedPush", freezeLinkedPushImpl);

async function freezeLinkedPushImpl(db: AppDb, pushId: string, linkId = "link") {
  const { agents, credentialAccounts, gitPushRequests, tasks } = await import("@/server/db/schema");
  const { pinnedFence } = await import("@/server/engine/git-push-requests");
  const { gitPushCommand } = await import("@/server/runtime/commands");
  const { resolvedCredentialIdentity } = await import("@/server/git/credential-identity");
  const { userCredentialFence } = await import("@/server/git/user-credential-fence");
  const { pinnedPushProbeCredential } = await import("@/server/git/remote-credentials");
  const [found] = await db
    .select({
      row: gitPushRequests,
      snapshot: agents.executionRepo,
      remoteId: tasks.remoteId,
    })
    .from(gitPushRequests)
    .innerJoin(tasks, eq(tasks.id, gitPushRequests.taskId))
    .innerJoin(agents, eq(agents.id, gitPushRequests.coordinatorAgentId))
    .where(eq(gitPushRequests.id, pushId));
  const [link] = await db
    .select()
    .from(credentialAccounts)
    .where(eq(credentialAccounts.id, linkId));
  if (!found?.remoteId || found.snapshot?.kind !== "git" || !link || found.row.command)
    throw new Error("Missing linked push fixture");
  const { row, snapshot, remoteId } = found;
  const pin = pinnedFence(row);
  if (!pin?.actorId || !pin.generation) throw new Error("Missing linked push actor");
  const ref = { accountId: pin.generation.accountId, projectId: row.projectId, remoteId };
  const gitlab = row.gitProvider === "gitlab";
  const probe = gitlab
    ? await pinnedPushProbeCredential(
        db,
        (await requireRemoteSelection(db, ref, "automation")).anchor,
      )
    : null;
  const probeAuthority = probe?.authority;
  if (gitlab && probeAuthority?.kind !== "pat" && probeAuthority?.kind !== "bot")
    throw new Error("Missing linked push probe");
  const repoUrl = snapshot.effectiveRepoUrl ?? snapshot.repoUrl;
  const userFence = userCredentialFence(link);
  const credential = {
    envelope: (
      await sealTestSecret(db, ref.accountId, "synthetic-linked-token", gitTokenBinding(repoUrl))
    ).envelope,
    principal: `user:${linkId}` as const,
    userFence,
    authScheme: gitlab ? ("gitlab_oauth" as const) : ("github_token" as const),
    expiresAt: new Date(Date.now() + 3600_000),
    authority: null,
    coverageFence: null,
  };
  const { verifiedOwner, ...checkout } = pin.checkout;
  const command = gitPushCommand(String(row.coordinatorAgentId), repoUrl, credential, row.branch, {
    pushId,
    prePushHookTimeoutSecs: row.timeoutSeconds,
    ...(row.expectedRemoteHeadSha ? { expectedRemoteHeadSha: row.expectedRemoteHeadSha } : {}),
    ...(row.mergeCheckBase === null ? {} : { mergeCheckBase: row.mergeCheckBase }),
    pinned: { ...checkout, taskId: row.taskId, sourceSha: pin.sourceSha },
    verifiedOwner,
    ...(probe
      ? {
          probeCredential: {
            gitToken: probe.envelope,
            authScheme: "gitlab_private_token" as const,
          },
        }
      : {}),
  });
  const [frozen] = await db
    .update(gitPushRequests)
    .set({
      command: {
        ...command,
        ...(probeAuthority?.kind === "pat" || probeAuthority?.kind === "bot"
          ? { probeAuthority }
          : {}),
      },
      credentialPrincipal: credential.principal,
      credentialExpiresAt: credential.expiresAt,
      credentialUserFence: userFence,
      credentialIdentity: resolvedCredentialIdentity(credential),
    })
    .where(eq(gitPushRequests.id, pushId))
    .returning();
  if (!frozen) throw new Error("Missing frozen linked push");
  return frozen;
}

export function unverifiedPat(accountId: string) {
  return {
    id: randomUUID(),
    accountId,
    provider: "git_pat" as const,
    accessMode: "selected_projects" as const,
    displayName: "Private PAT",
    coverage: [],
    config: {
      provider: "gitlab" as const,
      origin: "https://gitlab.example",
      owner: { login: "private-owner", email: null },
      expiresAt: null,
      refreshSeq: 0,
      verifiedSecret: null,
    },
  };
}
