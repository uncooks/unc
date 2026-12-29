import { readPatRows, readPatSnapshot } from "@/server/git/pat-eligibility";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

type Repository = NonNullable<Parameters<typeof readPatRows>[1]["repository"]>;

export async function readPatCoverage(db: AppDbOrTx, repository: Repository) {
  const rows = await readPatRows(db, {
    accountId: repository.accountId,
    projectId: repository.projectId,
    repository,
  });
  return rows.flatMap((row) => {
    const { config, eligibleCoverage } = readPatSnapshot(row);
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
