import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import {
  computeLast4,
  gitTransportTokenBinding,
  sealSecret,
  type SealedSecretInput,
} from "@/lib/sealed-secret";
import { lockAccountDeletionAuthority } from "@/server/db/account-deletion-authority";
import { lockGitCoverageChange } from "@/server/git/coverage-gates";
import type { AppDb } from "@/server/db/client";
import {
  accountIntegrationProjects,
  accountIntegrations,
  type GitProvider,
  projectGitRemotes,
  secrets,
} from "@/server/db/schema";
import { insertProjectRemote } from "@/server/git/project-remotes";
import { repositoryCoordinates } from "@/server/git/repo-url";
import { patSecretTimestamp } from "@/server/git/pat-storage";
import { brokerFor } from "@/server/kbs/key-broker";
import { putSealedSecret, SECRET_NAMES } from "@/server/kbs/secrets-store";
import type { Tx } from "@/server/task-state/tx";

export const fixtureRepositoryInput = z.strictObject({
  repoUrl: z.url(),
  defaultBranch: z.string().min(1).max(255),
  gitProvider: z.enum(["github", "gitlab"]),
  forgeRepoId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  gitToken: z.string().min(1).max(4096).nullable().optional(),
});

type FixtureRepo = z.infer<typeof fixtureRepositoryInput>;
interface FixtureProject {
  accountId: string;
  projectId: string;
  actorUserId: string;
}

/** A fixture supplies known provider evidence before its runtime becomes reachable. */
export async function prepareFixtureRepository(
  db: AppDb,
  owner: Omit<FixtureProject, "projectId">,
  input: FixtureRepo,
) {
  if (!e2eFixturesEnabled()) throw new Error("Repository fixtures are unavailable");
  const coordinates = repositoryCoordinates(input.repoUrl);
  if (input.gitProvider !== coordinates.gitProvider) throw new Error("Fixture provider mismatch");
  const plaintext = input.gitToken ?? "e2e-fixture-token-not-a-credential";
  const key =
    input.gitToken === null
      ? null
      : await (await brokerFor(db, owner.accountId)).publicKey(owner.accountId);
  const sealed = key && {
    envelope: await sealSecret(
      key.publicKey,
      key.kid,
      plaintext,
      gitTransportTokenBinding(coordinates.repoUrl),
    ),
    last4: computeLast4(plaintext),
  };
  return async (tx: Tx, projectId: string) => {
    const [existing] = await tx
      .select()
      .from(projectGitRemotes)
      .where(
        and(
          eq(projectGitRemotes.accountId, owner.accountId),
          eq(projectGitRemotes.projectId, projectId),
          eq(projectGitRemotes.origin, coordinates.origin),
          eq(projectGitRemotes.forgeRepoId, input.forgeRepoId),
          eq(projectGitRemotes.repoUrlKey, coordinates.repoUrlKey),
          eq(projectGitRemotes.state, "attached"),
        ),
      );
    if (existing) return existing;
    if (sealed) {
      await lockAccountDeletionAuthority(tx, owner.accountId);
      await lockGitCoverageChange(tx, owner.accountId);
    }
    const remote = await insertProjectRemote(tx, {
      accountId: owner.accountId,
      projectId,
      ...coordinates,
      name: `fixture-${input.forgeRepoId}`,
      defaultBranch: input.defaultBranch,
      forgeRepoId: input.forgeRepoId,
      state: "attached",
    });
    if (sealed)
      await insertFixturePat(tx, { ...owner, projectId }, remote, input.forgeRepoId, sealed);
    return remote;
  };
}

async function insertFixturePat(
  tx: Tx,
  owner: FixtureProject,
  remote: { origin: string; gitProvider: GitProvider; repoUrl: string; repoUrlKey: string },
  forgeRepoId: string,
  token: SealedSecretInput,
) {
  const { accountId, projectId, actorUserId } = owner;
  const id = crypto.randomUUID();
  const config = {
    provider: remote.gitProvider,
    origin: remote.origin,
    owner: { login: "fixture", email: null },
    expiresAt: null,
    refreshSeq: 0,
    verifiedSecret: null,
  };
  const now = new Date();
  await tx.insert(accountIntegrations).values({
    id,
    accountId,
    provider: "git_pat",
    displayName: "Fixture PAT",
    accessMode: "selected_projects",
    createdBy: actorUserId,
    config,
    coverage: [],
  });
  await putSealedSecret(tx, {
    ...token,
    accountId,
    scope: "account",
    scopeId: id,
    name: SECRET_NAMES.gitPatToken,
  });
  const [verifiedSecret] = await tx
    .select({ id: secrets.id, updatedAt: patSecretTimestamp() })
    .from(secrets)
    .where(
      and(
        eq(secrets.accountId, accountId),
        eq(secrets.scopeId, id),
        eq(secrets.name, SECRET_NAMES.gitPatToken),
      ),
    );
  if (!verifiedSecret) throw new Error("Fixture PAT slot missing");
  await tx
    .insert(accountIntegrationProjects)
    .values({ accountId, projectId, accountIntegrationId: id });
  await tx
    .update(accountIntegrations)
    .set({
      config: { ...config, verifiedSecret },
      coverage: [
        {
          repoUrl: remote.repoUrl,
          repoUrlKey: remote.repoUrlKey,
          forgeRepoId,
          verifiedAt: now.toISOString(),
        },
      ],
      healthCheckedAt: now,
    })
    .where(eq(accountIntegrations.id, id));
}
