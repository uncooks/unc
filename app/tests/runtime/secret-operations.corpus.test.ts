import { gitPushStatusResultSchema } from "../helpers/runtime-protocol-contract";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import {
  decodeBase64Url,
  gitTokenBinding,
  mcpSecretBinding,
  mcpStdioSecretBinding,
  sealedEnvelopeSchema,
  type SealedEnvelope,
  type SecretBinding,
} from "@/lib/sealed-secret";
import { openSealedSecret } from "../helpers/secrets";
import {
  commandAckSchema,
  controlPlaneToRuntimeMessageSchema,
  mcpOAuthRefreshResultSchema,
  providerOpErrorSchema,
  providerOpResultSchemas,
  providerOperationSchema,
  providerOperationCapability,
  REPOSITORY_BOUND_BRANCHES_CAPABILITY,
  REPOSITORY_EDITOR_READS_CAPABILITY,
  runtimeSignalSchema,
  RUNTIME_PROTOCOL_VERSION,
  RUNTIME_SIGNAL_EXECUTION_IDENTITY,
  type RepositoryObservation,
} from "@/server/runtime/protocol";
import { RUNTIME_SIGNAL_AUTHORITY_CLASSIFICATION } from "@/server/runtime/signals";

function fixture(name: string) {
  return z
    .json()
    .parse(
      JSON.parse(
        readFileSync(
          new URL(`../../../runtime/tests/fixtures/${name}.json`, import.meta.url),
          "utf8",
        ),
      ),
    );
}

const cases = z
  .array(z.object({ name: z.string(), message: z.unknown(), acks: z.array(z.unknown()).min(1) }))
  .parse(fixture("protocol_secret_operations"));
const key = z
  .object({
    account: z.object({ privateKey: z.string() }),
    envelopes: z.array(z.object({ name: z.string(), plaintext: z.string() })),
  })
  .parse(fixture("sealed_secret_vectors"));

type Json = z.infer<ReturnType<typeof z.json>>;
function envelopes(value: Json): SealedEnvelope[] {
  const parsed = sealedEnvelopeSchema.safeParse(value);
  if (parsed.success) return [parsed.data];
  if (Array.isArray(value)) return value.flatMap(envelopes);
  if (value !== null && typeof value === "object") return Object.values(value).flatMap(envelopes);
  return [];
}
function legacyEnvelopes(value: Json): Json {
  const parsed = sealedEnvelopeSchema.safeParse(value);
  if (parsed.success) {
    const { kid, enc, ct } = parsed.data;
    return { kid, enc, ct };
  }
  if (Array.isArray(value)) return value.map(legacyEnvelopes);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([name, item]) => [name, legacyEnvelopes(item)]),
    );
  return value;
}

async function checkEnvelope(
  envelope: SealedEnvelope,
  expected: SecretBinding,
  expectedPlaintext?: string,
): Promise<void> {
  expect(envelope.v).toBe(2);
  expect(envelope.bind).toEqual(expected);
  const privateKey = decodeBase64Url(key.account.privateKey);
  try {
    const plaintext = await openSealedSecret(privateKey, envelope);
    if (expectedPlaintext === undefined) expect(plaintext).not.toBe("");
    else expect(plaintext).toBe(expectedPlaintext);
  } finally {
    privateKey.fill(0);
  }
}

describe("shared secret-operation protocol corpus", () => {
  it.each([
    ["gitlab-oauth-push", "GitPush"],
    ["renew-gitlab-oauth-credential", "RenewGitPushCredential"],
  ] as const)("opens a separate GitLab project probe token for %s", async (name, type) => {
    const entry = cases.find((candidate) => candidate.name === name);
    if (!entry) throw new Error(`Missing fixture ${name}`);
    const message = controlPlaneToRuntimeMessageSchema.parse(entry.message);
    const { command } = message;
    if (command.type !== type || !command.gitToken || !command.probeCredential)
      throw new Error("Missing GitLab write or project probe credential");
    const probe = command.probeCredential;
    expect(command.authScheme).toBe("gitlab_oauth");
    expect(command.verifiedOwner.provider).toBe("gitlab");
    expect(probe.authScheme).toBe("gitlab_private_token");

    const write = key.envelopes.find((vector) => vector.name === "gitlab-user-write");
    const read = key.envelopes.find((vector) => vector.name === "gitlab-project-probe");
    if (!write || !read) throw new Error("Missing synthetic GitLab credential vectors");
    expect(write.plaintext).not.toBe(read.plaintext);
    const binding = gitTokenBinding(command.repoUrl);
    await checkEnvelope(command.gitToken, binding, write.plaintext);
    await checkEnvelope(probe.gitToken, binding, read.plaintext);

    expect(
      controlPlaneToRuntimeMessageSchema.safeParse({
        ...message,
        command: { ...command, probeCredential: undefined },
      }).success,
    ).toBe(false);
    expect(
      controlPlaneToRuntimeMessageSchema.safeParse({
        ...message,
        command: {
          ...command,
          probeCredential: { ...probe, gitToken: legacyEnvelopes(z.json().parse(probe.gitToken)) },
        },
      }).success,
    ).toBe(false);
  });

  it("keeps user lookup host-scoped and validates immutable identity results", () => {
    expect(
      providerOperationSchema.parse({ type: "resolveUser", login: "dependabot[bot]" }),
    ).toEqual({ type: "resolveUser", login: "dependabot[bot]" });
    expect(
      providerOperationSchema.safeParse({
        type: "resolveUser",
        login: "robot",
        expectedRepositoryId: "1",
      }).success,
    ).toBe(false);
    for (const login of ["", "a".repeat(257), "bad\nlogin", "bad\u0085login"]) {
      expect(providerOperationSchema.safeParse({ type: "resolveUser", login }).success).toBe(false);
    }
    for (const userId of ["0", "01", "-1", "1".repeat(21)]) {
      expect(
        providerOpResultSchemas.resolveUser.safeParse({
          ok: true,
          value: { userId, login: "robot" },
        }).success,
      ).toBe(false);
    }
  });

  it("covers each provider op and both PAT forges with success and business-error ACKs", () => {
    expect(new Set(cases.map((entry) => entry.name)).size).toBe(cases.length);
    const operations: string[] = [];
    const patProviders: string[] = [];
    const errorClasses = new Set<string>();
    const authSchemes = new Set<string>();
    let rejectedAcks = 0;
    for (const entry of cases) {
      const message = controlPlaneToRuntimeMessageSchema.parse(entry.message);
      expect(message.v).toBe(RUNTIME_PROTOCOL_VERSION);
      const command = message.command;
      if (command.type !== "ProviderOp") continue;
      if (command.op.type === "checkBranch" || command.op.type === "pushBranch") {
        expect(command.op.expectedRepositoryId).toMatch(/^[1-9][0-9]{0,19}$/);
        expect(providerOperationCapability(command.op)).toBe(REPOSITORY_BOUND_BRANCHES_CAPABILITY);
      }
      if (command.op.type === "listRepoFiles") {
        expect(command.op.expectedRepositoryId).toBe("17");
        expect(providerOperationCapability(command.op)).toBe(REPOSITORY_EDITOR_READS_CAPABILITY);
      }
      const verifiesPat = command.op.type === "verifyGitPatRepository";
      if (command.op.type === "verifyGitPatRepository") {
        patProviders.push(command.provider);
        expect(command.authScheme).toBe(
          command.provider === "github" ? "github_token" : "gitlab_private_token",
        );
        if (command.provider === "github") expect(command.op.expectedRepositoryId).toBeUndefined();
        else expect(command.op.expectedRepositoryId).toMatch(/^[1-9][0-9]{0,19}$/);
      } else {
        operations.push(command.op.type);
      }
      authSchemes.add(command.authScheme);
      const outcomes = new Set<boolean>();
      const denials = new Set<string>();
      let verified = 0;
      let membershipExpiryDenials = 0;
      for (const raw of entry.acks) {
        const ack = commandAckSchema.parse(raw);
        expect(ack.commandId).toBe(message.commandId);
        if (!ack.accepted) {
          expect(ack.errorCode).toBe("redaction_capacity_exceeded");
          expect(ack.error).toBe("runtime redaction registry is full");
          expect(ack.result).toBeUndefined();
          rejectedAcks += 1;
          continue;
        }
        const result = providerOpResultSchemas[command.op.type].parse(ack.result);
        expect(result).toEqual(ack.result);
        outcomes.add(result.ok);
        if (!result.ok) errorClasses.add(result.error.class);
        if (verifiesPat) {
          const proof = providerOpResultSchemas.verifyGitPatRepository.parse(ack.result);
          if (!proof.ok) continue;
          if ("denied" in proof.value) {
            if (proof.value.denied === "membership_expired") {
              expect(proof.value).toMatchObject({
                denied: "membership_expired",
                repoId: "17",
                membershipExpiresAt: "2020-12-01T00:00:00Z",
              });
              membershipExpiryDenials++;
            } else denials.add(proof.value.denied);
          } else {
            expect(proof.value.gitProvider).toBe(command.provider);
            if (command.provider === "github") expect(proof.value.membershipExpiresAt).toBeNull();
            else {
              expect(proof.value.expiresAt).toBe("2030-01-01T00:00:00Z");
              expect(proof.value.membershipExpiresAt).toBe("2029-12-01T00:00:00Z");
            }
            verified++;
          }
        }
      }
      expect(outcomes, entry.name).toEqual(new Set([true, false]));
      if (verifiesPat) {
        expect(verified).toBe(1);
        expect(membershipExpiryDenials).toBe(command.provider === "gitlab" ? 1 : 0);
        expect([...denials].sort()).toEqual([
          "credential_rejected",
          "public_write_unverified",
          "repository_identity_mismatch",
          "transient",
          "unverified",
          "write_denied",
        ]);
      }
    }
    expect(operations.sort()).toEqual(
      providerOperationSchema.options
        .map((op) => op.shape.type.value)
        .filter((op) => op !== "verifyGitPatRepository")
        .sort(),
    );
    expect([...errorClasses].sort()).toEqual([...providerOpErrorSchema.shape.class.options].sort());
    expect(patProviders.sort()).toEqual(["github", "gitlab"]);
    expect(rejectedAcks).toBe(1);
    expect([...authSchemes].sort()).toEqual([
      "github_token",
      "gitlab_oauth",
      "gitlab_private_token",
    ]);
  });

  it("binds hook IDs and cleanup callbacks and preserves certified no-send results", () => {
    function hookCase(
      type: "registerWebhook" | "findWebhookRegistration" | "updateWebhookEvents" | "deleteWebhook",
    ) {
      const entry = cases.find((candidate) => candidate.name === `provider-${type}`);
      if (!entry) throw new Error(`Missing fixture for ${type}`);
      const { command } = controlPlaneToRuntimeMessageSchema.parse(entry.message);
      if (command.type !== "ProviderOp" || command.op.type !== type)
        throw new Error(`Expected ProviderOp ${type}`);
      const results = entry.acks.map((raw) => {
        const ack = commandAckSchema.parse(raw);
        expect(ack.accepted).toBe(true);
        return providerOpResultSchemas[type].parse(ack.result);
      });
      return { op: command.op, results };
    }

    const callback = "https://control.example/webhook";
    const registration = {
      expectedRepositoryId: "8",
      registrationId: "00000000-0000-4000-8000-000000000001",
      webhookUrl: callback,
    };
    const register = hookCase("registerWebhook");
    const find = hookCase("findWebhookRegistration");
    const update = hookCase("updateWebhookEvents");
    const remove = hookCase("deleteWebhook");
    expect(register.op).toMatchObject({ ...registration, deferActivation: true });
    expect(find.op).toMatchObject(registration);
    expect(update.op).toMatchObject({
      expectedRepositoryId: registration.expectedRepositoryId,
      webhookId: "17",
      webhookUrl: callback,
      disabled: true,
    });
    expect(remove.op).toEqual({
      type: "deleteWebhook",
      expectedRepositoryId: registration.expectedRepositoryId,
      webhookId: "17",
      url: callback,
    });
    expect(register.results).toContainEqual({
      ok: true,
      value: { id: "17", pendingActivation: true, signed: true },
    });
    expect(find.results).toContainEqual({ ok: true, value: { id: "17" } });
    expect(register.results).toContainEqual({
      ok: false,
      error: {
        class: "deadline",
        message: "provider operation deadline exceeded",
        unsent: true,
      },
    });
    expect(remove.results).toContainEqual({
      ok: false,
      error: { class: "invalid", message: "HOOK_CALLBACK_MISMATCH", unsent: true },
    });
    expect(remove.results).toContainEqual({
      ok: false,
      error: { class: "transient", httpStatus: 503, message: "Provider operation failed" },
    });
  });

  it("preserves authenticated repository coordinates independently of coverage", () => {
    function providerAcks(
      name: string,
      type: "probe" | "gitlabBotCoverage" | "verifyGitPatRepository",
    ) {
      const entry = cases.find((candidate) => candidate.name === name);
      if (!entry) throw new Error(`Missing fixture ${name}`);
      return entry.acks.flatMap((raw) => {
        const ack = commandAckSchema.parse(raw);
        if (!ack.accepted) return [];
        const result = providerOpResultSchemas[type].parse(ack.result);
        return result.ok ? [result.value] : [];
      });
    }

    const githubRoute: RepositoryObservation = {
      gitProvider: "github",
      repoId: "18",
      repoUrl: "https://github.com/owner/repo",
    };
    expect(providerAcks("provider-probe", "probe")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ ...githubRoute, repoId: "17" }),
        { denied: "repository_identity_mismatch", repositoryObservation: githubRoute },
      ]),
    );
    expect(
      providerAcks("provider-verifyGitPatRepository-github", "verifyGitPatRepository"),
    ).toContainEqual({ denied: "write_denied", repositoryObservation: githubRoute });
    const gitlabRoute: RepositoryObservation = {
      gitProvider: "gitlab",
      repoId: "18",
      repoUrl: "https://gitlab.example/team/repo",
    };
    expect(
      providerAcks("provider-verifyGitPatRepository-gitlab", "verifyGitPatRepository"),
    ).toEqual(
      expect.arrayContaining([
        { denied: "repository_identity_mismatch", repositoryObservation: gitlabRoute },
        expect.objectContaining({
          denied: "membership_expired",
          repositoryObservation: { ...gitlabRoute, repoId: "17" },
        }),
      ]),
    );
    const bot = providerAcks("provider-gitlabBotCoverage", "gitlabBotCoverage");
    const directProjects: RepositoryObservation[] = [
      { gitProvider: "gitlab", repoId: "91", repoUrl: "https://gitlab.example/Team/Platform" },
    ];
    const botCoverage = bot.find(
      (value) => "memberships" in value && Array.isArray(value.memberships),
    );
    expect(
      botCoverage && "repositoryObservations" in botCoverage
        ? botCoverage.repositoryObservations
        : undefined,
    ).toEqual(directProjects);
    expect(bot).toContainEqual({ denied: "transient", repositoryObservations: directProjects });
  });

  it.each(cases)("preserves commands and each operation-specific ACK: $name", async (entry) => {
    const message = controlPlaneToRuntimeMessageSchema.parse(entry.message);
    expect(message).toEqual(entry.message);
    const command = message.command;
    if (command.type === "ProviderOp")
      await checkEnvelope(command.token, gitTokenBinding(command.repoUrl));
    else if (command.type === "PrepareRepo" || command.type === "FetchRepo") {
      if (!command.gitToken) throw new Error("missing fixture token");
      await checkEnvelope(command.gitToken, gitTokenBinding(command.repoUrl));
    } else if (command.type === "RenewGitPushCredential")
      await checkEnvelope(command.gitToken, gitTokenBinding(command.repoUrl));
    else if (command.type === "GitPush") {
      if (!command.gitToken) throw new Error("missing fixture token");
      await checkEnvelope(command.gitToken, gitTokenBinding(command.repoUrl));
      expect(command.agentId).toBe("1");
      expect(command.expectedRemoteHeadSha).toBe("a".repeat(40));
      expect(command.alreadyLandedProofSha).toBeUndefined();
    } else if (command.type === "GitPushSsh") {
      await checkEnvelope(command.sshPrivateKey, {
        purpose: "ssh-key",
        target: "ssh://github.com",
        label: "",
      });
      expect(command.agentId).toBe("1");
      expect(command.expectedRemoteHeadSha).toBe("a".repeat(40));
      expect(command.alreadyLandedProofSha).toBeUndefined();
    } else if (command.type === "GetGitPushStatus") {
      expect(command.agentId).toBe("1");
      expect(Object.keys(command).sort()).toEqual(["agentId", "pushId", "type"]);
    } else if (command.type === "SetGitPushSshPermission") {
      expect(command).toEqual({
        type: "SetGitPushSshPermission",
        pushId: "push-ssh-permission",
        permissionId: "00000000-0000-4000-8000-00000000c006",
        allowed: true,
      });
    } else if (command.type === "RefuseGitPushCredentialRenewal")
      expect(Object.keys(command).sort()).toEqual(["pushId", "renewalId", "repoUrl", "type"]);
    else if (command.type === "McpOAuthRefresh")
      await checkEnvelope(
        command.refreshToken,
        mcpSecretBinding("mcp-oauth-refresh", command.serverUrl),
      );
    else if (command.type === "UpdateMcpServers") {
      expect(command.mcpConfigRevision).toBeGreaterThan(0);
      expect(command.executionGeneration).toBeGreaterThan(0);
      expect(Object.keys(command.servers).sort()).toEqual(
        entry.name === "update-mcp-stdio" ? ["fetch"] : ["bearer", "oauth", "static"],
      );
      for (const server of Object.values(command.servers)) {
        if ("transport" in server) {
          for (const [name, envelope] of Object.entries(server.env))
            await checkEnvelope(
              envelope,
              mcpStdioSecretBinding(server.command, server.package, name),
            );
          continue;
        }
        expect(server.integrationId).toBeTruthy();
        if (server.auth?.bearer)
          await checkEnvelope(server.auth.bearer, mcpSecretBinding("mcp-bearer", server.url));
        if (server.auth?.oauthAccess) {
          expect(server.auth.credentialRevision).toBeGreaterThan(0);
          await checkEnvelope(
            server.auth.oauthAccess,
            mcpSecretBinding("mcp-oauth-access", server.url),
          );
        }
        for (const [name, value] of Object.entries(server.auth?.headers ?? {}))
          await checkEnvelope(value, mcpSecretBinding("mcp-header", server.url, name));
      }
    } else throw new Error(`Unexpected command ${command.type}`);
    for (const raw of entry.acks) {
      const ack = commandAckSchema.parse(raw);
      expect(ack).toEqual(raw);
      expect(ack.commandId).toBe(message.commandId);
      if (!ack.accepted) {
        expect(command.type).toBe("ProviderOp");
        expect(ack.errorCode).toBe("redaction_capacity_exceeded");
        expect(ack.error).toBe("runtime redaction registry is full");
        expect(ack.result).toBeUndefined();
        continue;
      }
      if (command.type === "ProviderOp") providerOpResultSchemas[command.op.type].parse(ack.result);
      else if (command.type === "GitPush" || command.type === "GitPushSsh")
        expect(ack.result).toEqual({ pushId: command.pushId, started: true });
      else if (command.type === "GetGitPushStatus")
        expect(gitPushStatusResultSchema.parse(ack.result)).toEqual({
          pushId: command.pushId,
          running: false,
        });
      else if (command.type === "SetGitPushSshPermission")
        expect(ack).toEqual({
          kind: "commandAck",
          v: RUNTIME_PROTOCOL_VERSION,
          commandId: message.commandId,
          accepted: true,
        });
      else if (command.type === "McpOAuthRefresh") {
        const result = mcpOAuthRefreshResultSchema.parse(ack.result);
        expect(result).toEqual(ack.result);
        if (result.ok) {
          await checkEnvelope(
            result.value.accessToken,
            mcpSecretBinding("mcp-oauth-access", command.serverUrl),
          );
          if (result.value.refreshToken)
            await checkEnvelope(
              result.value.refreshToken,
              mcpSecretBinding("mcp-oauth-refresh", command.serverUrl),
            );
        }
      } else expect(ack.result).toBeUndefined();
    }
  });

  it("carries direct sealed MCP auth and full-set revision in accepted SpawnAgent fixtures", async () => {
    const entries = z
      .array(
        z.object({
          name: z.string(),
          message: z.unknown(),
          expected: z.object({ accepted: z.boolean() }),
        }),
      )
      .parse(fixture("protocol_spawn_commands"));
    for (const entry of entries) {
      if (!entry.expected.accepted) continue;
      const message = controlPlaneToRuntimeMessageSchema.parse(entry.message);
      if (message.command.type !== "SpawnAgent") throw new Error("Unexpected spawn fixture");
      const config = message.command.mcpConfig;
      expect(config.mcpConfigRevision).toBeGreaterThan(0);
      expect(Object.keys(config.servers).sort()).toEqual(["bearer", "oauth", "static"]);
      for (const server of Object.values(config.servers)) {
        if ("transport" in server) {
          for (const [name, envelope] of Object.entries(server.env))
            await checkEnvelope(
              envelope,
              mcpStdioSecretBinding(server.command, server.package, name),
            );
          continue;
        }
        expect(server.integrationId).toBeTruthy();
        if (server.auth?.bearer)
          await checkEnvelope(server.auth.bearer, mcpSecretBinding("mcp-bearer", server.url));
        if (server.auth?.oauthAccess) {
          expect(server.auth.credentialRevision).toBeGreaterThan(0);
          await checkEnvelope(
            server.auth.oauthAccess,
            mcpSecretBinding("mcp-oauth-access", server.url),
          );
        }
        for (const [name, value] of Object.entries(server.auth?.headers ?? {}))
          await checkEnvelope(value, mcpSecretBinding("mcp-header", server.url, name));
      }
    }
  });

  it("covers OAuth token rotation, nullable unchanged refresh/expiry, and every error class", () => {
    const entry = cases.find((candidate) => candidate.name === "mcp-oauth-refresh");
    if (!entry) throw new Error("Missing refresh fixture");
    const results = entry.acks.map((raw) =>
      mcpOAuthRefreshResultSchema.parse(commandAckSchema.parse(raw).result),
    );
    expect(
      results.filter((result) => result.ok).map((result) => result.value.refreshToken === null),
    ).toEqual([false, true]);
    expect(
      results.filter((result) => result.ok).map((result) => result.value.expiresAt === null),
    ).toEqual([false, true]);
    expect(
      results
        .filter((result) => !result.ok)
        .map((result) => result.error.class)
        .sort(),
    ).toEqual([
      "discovery",
      "invalid",
      "invalid_grant",
      "redaction_capacity_exceeded",
      "transient",
    ]);
  });

  it.each([
    undefined,
    null,
    {},
    { ok: true },
    { ok: true, value: { unexpected: true } },
    { ok: false, error: { class: "new_error", message: "x" } },
    { ok: false, error: { class: "invalid", message: "x", secret: "plaintext" } },
  ])("rejects missing, malformed and unknown operation results: %j", (value) => {
    for (const schema of Object.values(providerOpResultSchemas))
      expect(schema.safeParse(value).success).toBe(false);
    expect(mcpOAuthRefreshResultSchema.safeParse(value).success).toBe(false);
  });

  it("rejects unknown command operations, stale protocol versions and extra success fields", () => {
    for (const entry of cases) {
      const message = controlPlaneToRuntimeMessageSchema.parse(entry.message);
      expect(
        controlPlaneToRuntimeMessageSchema.safeParse({
          ...message,
          v: RUNTIME_PROTOCOL_VERSION - 1,
        }).success,
      ).toBe(false);
      if (message.command.type !== "ProviderOp") continue;
      expect(
        controlPlaneToRuntimeMessageSchema.safeParse({
          ...message,
          command: { ...message.command, op: { type: "unregisteredProviderOperation" } },
        }).success,
      ).toBe(false);
      for (const raw of entry.acks) {
        const ack = commandAckSchema.parse(raw);
        expect(
          providerOpResultSchemas[message.command.op.type].safeParse({
            ...ack.result,
            extra: "unknown",
          }).success,
        ).toBe(false);
      }
    }
  });

  it("rejects a result decoded for a different operation", () => {
    const entry = cases.find((candidate) => candidate.name === "provider-probe");
    if (!entry) throw new Error("Missing probe fixture");
    const ack = commandAckSchema.parse(entry.acks[0]);
    expect(providerOpResultSchemas.checkBranch.safeParse(ack.result).success).toBe(false);
    expect(mcpOAuthRefreshResultSchema.safeParse(ack.result).success).toBe(false);
  });

  it("rejects v1 envelopes in command tokens and OAuth results", () => {
    for (const entry of cases) {
      const message = controlPlaneToRuntimeMessageSchema.parse(entry.message);
      const command = message.command;
      if (command.type === "ProviderOp") {
        const v1 = { kid: command.token.kid, enc: command.token.enc, ct: command.token.ct };
        expect(
          controlPlaneToRuntimeMessageSchema.safeParse({
            ...message,
            command: { ...command, token: v1 },
          }).success,
        ).toBe(false);
      } else if (command.type === "RenewGitPushCredential") {
        expect(
          controlPlaneToRuntimeMessageSchema.safeParse(
            legacyEnvelopes(z.json().parse(entry.message)),
          ).success,
        ).toBe(false);
      } else if (command.type === "McpOAuthRefresh") {
        const v1 = {
          kid: command.refreshToken.kid,
          enc: command.refreshToken.enc,
          ct: command.refreshToken.ct,
        };
        expect(
          controlPlaneToRuntimeMessageSchema.safeParse({
            ...message,
            command: { ...command, refreshToken: v1 },
          }).success,
        ).toBe(false);
        for (const raw of entry.acks) {
          const result = mcpOAuthRefreshResultSchema.parse(commandAckSchema.parse(raw).result);
          if (result.ok)
            expect(
              mcpOAuthRefreshResultSchema.safeParse({
                ...result,
                value: { ...result.value, accessToken: v1 },
              }).success,
            ).toBe(false);
        }
      }
    }
  });

  it("rejects v1 auth nested in direct-MCP spawn and update configs", () => {
    for (const entry of cases) {
      const message = controlPlaneToRuntimeMessageSchema.parse(entry.message);
      if (
        message.command.type === "UpdateMcpServers" &&
        envelopes(z.json().parse(entry.message)).length > 0
      )
        expect(
          controlPlaneToRuntimeMessageSchema.safeParse(
            legacyEnvelopes(z.json().parse(entry.message)),
          ).success,
        ).toBe(false);
    }
    const entries = z
      .array(z.object({ message: z.json(), expected: z.object({ accepted: z.boolean() }) }))
      .parse(fixture("protocol_spawn_commands"));
    for (const entry of entries.filter((candidate) => candidate.expected.accepted))
      expect(
        controlPlaneToRuntimeMessageSchema.safeParse(legacyEnvelopes(entry.message)).success,
      ).toBe(false);
  });

  it.each(["purpose", "target", "label"] as const)(
    "authenticates the envelope binding %s",
    async (field) => {
      const privateKey = decodeBase64Url(key.account.privateKey);
      try {
        const all = [
          ...envelopes(fixture("protocol_secret_operations")),
          ...envelopes(fixture("protocol_spawn_commands")),
        ];
        expect(all.length).toBeGreaterThan(cases.length);
        for (const envelope of all) {
          const bind = {
            ...envelope.bind,
            [field]:
              field === "purpose"
                ? envelope.bind.purpose === "runtime-env"
                  ? "git-token"
                  : "runtime-env"
                : field === "target"
                  ? "https://other.example.test/api"
                  : "other-label",
          };
          const tampered = sealedEnvelopeSchema.parse({ ...envelope, bind });
          await expect(openSealedSecret(privateKey, tampered)).rejects.toThrow();
        }
      } finally {
        privateKey.fill(0);
      }
    },
  );

  it.each(["ExternalMcpCall", "McpCredentialsStale"] as const)(
    "classifies %s with execution and session-authority fences",
    (type) => {
      const signals = z.array(z.object({ signal: z.unknown() })).parse(fixture("protocol_signals"));
      const matching = signals
        .map((entry) => runtimeSignalSchema.parse(entry.signal))
        .filter((signal) => signal.type === type);
      expect(matching).toHaveLength(1);
      expect(RUNTIME_SIGNAL_EXECUTION_IDENTITY[type]).toBe("process");
      expect(RUNTIME_SIGNAL_AUTHORITY_CLASSIFICATION[type]).toBe("fenced");
      expect(matching[0]).toMatchObject({ agentId: "1", executionGeneration: 7 });
    },
  );
});
