import { expect, vi } from "vitest";
import type { AppDb } from "@/server/db/client";
import { projectRemotesRouter } from "@/server/trpc/routers/project-remotes";
import { sendRuntimeCommand } from "@/server/runtime/commands";
import { acceptRuntimeCommand } from "./runtime-command-mocks";

/** Exercise settings through dispatch and settlement, faking only the runtime's reply. */
export async function saveStableBranch(
  db: AppDb,
  userId: string,
  remote: { accountId: string; projectId: string; id: string; forgeRepoId: string | null },
) {
  const api = projectRemotesRouter.createCaller({
    db,
    session: { user: { id: userId }, session: {} },
  } as never);
  const scope = { accountId: remote.accountId, projectId: remote.projectId };
  const { version } = await api.get(scope);
  const defaultBranch = "stable/v2";
  vi.mocked(sendRuntimeCommand).mockImplementationOnce(async (...args) => {
    expect(args[1]).toMatchObject({
      type: "ProviderOp",
      op: { type: "checkBranch", branch: defaultBranch, expectedRepositoryId: remote.forgeRepoId },
    });
    return {
      ...(await acceptRuntimeCommand(...args)),
      result: { ok: true, value: { exists: true } },
    };
  });
  await api.updateBranch({ ...scope, version, remoteId: remote.id, defaultBranch });
}
