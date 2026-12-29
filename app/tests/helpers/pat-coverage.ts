import type { GitProvider } from "@/server/db/schema";
import { readPatRows, readPatSnapshot } from "@/server/git/pat-eligibility";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

interface CandidateScope {
  accountId: string;
  projectId: string | null;
  provider: GitProvider;
  origin: string;
}

type Repository =
  | (CandidateScope & { forgeRepoId: string; repoUrlKey?: never })
  | (Omit<CandidateScope, "projectId"> & {
      projectId: null;
      forgeRepoId?: never;
      repoUrlKey: string;
    });

export async function readPatCoverage(db: AppDbOrTx, repository: Repository) {
  const rows = await readPatRows(db, {
    accountId: repository.accountId,
    projectId: repository.projectId,
  });
  return rows.flatMap((row) => {
    const { config, eligibleCoverage } = readPatSnapshot(row);
    if (config?.provider !== repository.provider || config.origin !== repository.origin) return [];
    const coverage = eligibleCoverage.find((entry) =>
      repository.forgeRepoId !== undefined
        ? entry.forgeRepoId === repository.forgeRepoId
        : entry.repoUrlKey === repository.repoUrlKey,
    );
    return coverage
      ? [{ integrationId: row.id, coverage, tokenExpiresAt: config?.expiresAt ?? null }]
      : [];
  });
}
