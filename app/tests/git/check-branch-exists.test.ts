import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  gitTokenBinding,
  gitTransportTokenBinding,
  type SealedEnvelope,
} from "@/lib/sealed-secret";
import {
  checkBranchExists,
  validateProjectGitCredentials,
} from "@/server/git/validate-project-credentials";
import { verifyGitTransportOwner } from "@/server/git/credentials";
import { repoUrlInputSchema } from "@/server/git/repo-url";
import { probeProjectRepository } from "@/server/git/probe-repository";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { providerOpResultSchemas, type ProviderOpResult } from "@/server/runtime/protocol";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { seedAccount, sealTestSecret } from "../helpers/secrets";
import { connectTestRuntime, createTestRuntime } from "../helpers/runtime-fixtures";
import { acceptRuntimeCommand } from "../helpers/runtime-command-mocks";

vi.mock("@/server/runtime/commands", async (original) => {
  const { checkedRuntimeCommandMock } = await import("../helpers/runtime-command-mocks");
  return {
    ...(await original<typeof import("@/server/runtime/commands")>()),
    sendRuntimeCommand: checkedRuntimeCommandMock(),
  };
});
let db: Awaited<ReturnType<typeof createTestDatabase>>["db"];
let pglite: Awaited<ReturnType<typeof createTestDatabase>>["pglite"];
let token: SealedEnvelope;
let result: ProviderOpResult;
const REPO = "https://github.com/o/r";
beforeAll(async () => {
  ({ db, pglite } = await createTestDatabase());
  await seedAccount(db, { id: "branch-account", slug: "branch-account" });
  token = (await sealTestSecret(db, "branch-account", "synthetic-branch-token")).envelope;
  await createTestRuntime(db, {
    id: "provider-runtime",
    accountId: "branch-account",
  });
  await connectTestRuntime(db, "provider-runtime");
});
afterAll(async () => {
  await destroyTestDatabase(pglite);
});
afterEach(() => {
  vi.unstubAllEnvs();
});
beforeEach(() => {
  vi.stubEnv("E2E_DB", "vitest");
  vi.stubEnv("UNC_E2E_REAL_GIT", "1");
  vi.mocked(sendRuntimeCommand).mockReset();
  vi.mocked(sendRuntimeCommand).mockImplementation(async (...args) => {
    const ack = await acceptRuntimeCommand(...args);
    if (args[1].type !== "ProviderOp") throw new Error("Expected ProviderOp");
    return { ...ack, result: providerOpResultSchemas[args[1].op.type].parse(result) };
  });
});
function input() {
  return {
    gitProvider: "github" as const,
    repoUrl: REPO,
    accountId: "branch-account",
    gitToken: token,
  };
}

describe("runtime repository setup", () => {
  it.each([true, false])("returns the runtime branch existence result %s", async (exists) => {
    result = { ok: true, value: { exists } };
    expect(await checkBranchExists({ ...input(), branch: " feature " }, db)).toEqual({ exists });
    expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
      authScheme: "github_token",
      type: "ProviderOp",
      op: { type: "checkBranch", branch: "feature" },
    });
  });
  it.each(["unauthorized", "forbidden", "transient"] as const)(
    "propagates %s branch failures",
    async (errorClass) => {
      result = { ok: false, error: { class: errorClass, message: "provider failed" } };
      await expect(checkBranchExists({ ...input(), branch: "main" }, db)).rejects.toThrow(
        "provider failed",
      );
    },
  );
  it("probes and validates through runtime commands with real-git E2E enabled", async () => {
    result = { ok: true, value: { gitProvider: "github", defaultBranch: "trunk" } };
    expect(await probeProjectRepository("branch-account", REPO, token, db)).toEqual(result.value);
    result = { ok: true, value: { login: "member", email: null, repoId: "7" } };
    expect(
      await validateProjectGitCredentials({ ...input(), defaultBranch: " trunk " }, db),
    ).toEqual(result.value);
    expect(vi.mocked(sendRuntimeCommand).mock.calls.map((args) => args[1])).toMatchObject([
      { op: { type: "probe" } },
      { op: { type: "validateCredentials", defaultBranch: "trunk" } },
    ]);
  });
  it.each(["", ":80", ":8443", ":443"])(
    "keeps the explicit HTTP port %j through TLS validation and the verified owner",
    async (port) => {
      const logical = repoUrlInputSchema.parse(`http://GL.example${port}/group/proj@ect.git`);
      const tlsPort = port === ":443" ? "" : port;
      const origin = `https://gl.example${tlsPort}`;
      const envelope = (
        await sealTestSecret(
          db,
          "branch-account",
          "synthetic-project-token",
          gitTransportTokenBinding(logical),
        )
      ).envelope;
      expect(envelope.bind.target).toBe(origin);
      result = { ok: true, value: { gitProvider: "gitlab", defaultBranch: "main", repoId: "7" } };
      expect(await probeProjectRepository("branch-account", logical, envelope, db)).toEqual(
        result.value,
      );
      const proof = {
        accountId: "branch-account",
        provider: "gitlab" as const,
        repoUrl: logical,
        forgeRepoId: "7",
        credential: {
          envelope,
          authScheme: "gitlab_private_token" as const,
          principal: "pat" as const,
          authority: null,
          coverageFence: null,
          expiresAt: null,
        },
      };
      expect(await verifyGitTransportOwner(db, proof)).toEqual({
        provider: "gitlab",
        forgeOrigin: origin,
        repositoryId: "7",
      });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map((args) => args[1])).toMatchObject([
        { repoUrl: `${origin}/group/proj@ect.git`, token: envelope, op: { type: "probe" } },
        { repoUrl: `${origin}/group/proj@ect.git`, token: envelope, op: { type: "probe" } },
      ]);
      await expect(
        verifyGitTransportOwner(db, { ...proof, forgeRepoId: "8" }),
      ).rejects.toMatchObject({ name: "ProjectRepositoryMismatchError" });
      await expect(
        verifyGitTransportOwner(db, { ...proof, forgeRepoId: null }),
      ).rejects.toMatchObject({ name: "RepositoryIdLookupUnavailableError" });
      expect(sendRuntimeCommand).toHaveBeenCalledTimes(3);
    },
  );

  it("rejects a PAT genuinely sealed for the HTTP origin without dispatching", async () => {
    const logical = "http://gl.example:80/group/project";
    const legacy = (
      await sealTestSecret(db, "branch-account", "legacy-pat", gitTokenBinding(logical))
    ).envelope;
    expect(legacy.bind.target).toBe("http://gl.example");
    await expect(probeProjectRepository("branch-account", logical, legacy, db)).rejects.toThrow(
      /re-enter/i,
    );
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("refuses an ambiguous GitHub probe route before dispatching", async () => {
    await expect(
      probeProjectRepository("branch-account", `${REPO}/tree/main`, token, db),
    ).rejects.toThrow(/HTTPS endpoint cannot be verified/);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it.each(["7", null])(
    "resolves a missing validation repository id via probe (%s)",
    async (repoId) => {
      result = { ok: true, value: { gitProvider: "github", defaultBranch: "main", repoId } };
      vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => ({
        ...(await acceptRuntimeCommand(...args)),
        result: { ok: true, value: { login: "member", email: null } },
      }));
      const promise = validateProjectGitCredentials({ ...input(), defaultBranch: "main" }, db);
      if (repoId) await expect(promise).resolves.toEqual({ login: "member", email: null, repoId });
      else
        await expect(promise).rejects.toMatchObject({ name: "RepositoryIdLookupUnavailableError" });
      expect(vi.mocked(sendRuntimeCommand).mock.calls.map((args) => args[1])).toMatchObject([
        { op: { type: "validateCredentials" } },
        { op: { type: "probe" } },
      ]);
    },
  );
  it("skips every repository setup dispatch with ordinary E2E settings", async () => {
    vi.stubEnv("UNC_E2E_REAL_GIT", "");
    expect(await probeProjectRepository("branch-account", REPO, token, db)).toEqual({
      gitProvider: "github",
      defaultBranch: "main",
    });
    expect(await validateProjectGitCredentials({ ...input(), defaultBranch: "main" }, db)).toEqual({
      login: null,
      email: null,
    });
    expect(await checkBranchExists({ ...input(), branch: "main" }, db)).toEqual({ exists: true });
    const glToken = (
      await sealTestSecret(
        db,
        "branch-account",
        "gitlab-token",
        gitTokenBinding("https://gitlab.com"),
      )
    ).envelope;
    expect(
      await probeProjectRepository("branch-account", "https://gitlab.com/o/r", glToken, db),
    ).toEqual({ gitProvider: "gitlab", defaultBranch: "main" });
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });
  it("dispatches outside E2E mode", async () => {
    vi.stubEnv("E2E_DB", "");
    vi.stubEnv("UNC_E2E_REAL_GIT", "");
    result = { ok: true, value: { exists: true } };
    await checkBranchExists({ ...input(), branch: "main" }, db);
    expect(sendRuntimeCommand).toHaveBeenCalledOnce();
  });
  it("rejects a blank branch without a dispatch", async () => {
    await expect(checkBranchExists({ ...input(), branch: " " }, db)).rejects.toThrow(
      "Branch is required",
    );
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });
});
