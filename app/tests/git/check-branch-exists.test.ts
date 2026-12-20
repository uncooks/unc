import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  gitTokenBinding,
  gitTransportTokenBinding,
  type SealedEnvelope,
} from "@/lib/sealed-secret";
import { verifyGitTransportOwner } from "@/server/git/credentials";
import { repoUrlInputSchema } from "@/server/git/repo-url";
import { createGitProviderForSnapshot } from "@/server/git/provider";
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
describe("first-run repository probe", () => {
  it.each([true, false])(
    "probes with the supplied PAT even when real-git E2E is %s",
    async (realGit) => {
      vi.stubEnv("UNC_E2E_REAL_GIT", realGit ? "1" : "");
      result = { ok: true, value: { gitProvider: "github", defaultBranch: "trunk", repoId: "7" } };
      expect(await probeProjectRepository("branch-account", REPO, token, db)).toEqual(result.value);
      expect(sendRuntimeCommand).toHaveBeenCalledOnce();
      expect(vi.mocked(sendRuntimeCommand).mock.calls[0]?.[1]).toMatchObject({
        type: "ProviderOp",
        repoUrl: REPO,
        token,
        authScheme: "github_token",
        op: { type: "probe" },
      });
    },
  );
  it.each(["unauthorized", "forbidden", "transient"] as const)(
    "propagates %s probe failures",
    async (errorClass) => {
      result = { ok: false, error: { class: errorClass, message: "provider failed" } };
      await expect(probeProjectRepository("branch-account", REPO, token, db)).rejects.toThrow(
        "provider failed",
      );
    },
  );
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

  it("does not grant an unattached PAT access to ordinary provider operations", async () => {
    const client = await createGitProviderForSnapshot(db, {
      accountId: "branch-account",
      provider: "github",
      repoUrl: REPO,
      envelope: token,
    });
    expect(Object.keys(client).sort()).toEqual(["probe", "verifyGitPatRepository"]);
    expect(sendRuntimeCommand).not.toHaveBeenCalled();
  });

  it("rejects a provider identity mismatch", async () => {
    result = { ok: true, value: { gitProvider: "gitlab", defaultBranch: "main", repoId: "7" } };
    await expect(probeProjectRepository("branch-account", REPO, token, db)).rejects.toMatchObject({
      name: "ProjectRepositoryMismatchError",
    });
  });
});
