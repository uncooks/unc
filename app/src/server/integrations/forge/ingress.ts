import { projectUpgradeHeld } from "@/server/git/upgrade-state";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import { accountIntegrations, accountIntegrationProjects, projects } from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import type { ProjectWebhookIngestInput } from "@/server/git/webhook-ingest";
import { assertCoverageFence, selectProjectConnections } from "@/server/git/connection";
import { CoverageChangedError } from "@/server/git/coverage-changed-error";
import { isSameProjectRepository, connectionProjectSelection } from "@/server/engine/repo";
import { parseGitlabBotConfig } from "@/server/git/gitlab-bot/config";
import { readMutationOrigin } from "../routing/mutation-origin";
import type { AdmissionProjectFence, NormalizedOccurrence } from "../routing/registry";
import {
  freezeForgeConnection,
  forgeIngressProjectCandidates,
  revalidateForgeConnection,
} from "./authority";
import type { ForgeFrozenAuthority } from "./contracts";
import { forgeObservedRepository } from "./normalize";
import { normalizeGithub } from "./github/normalize";
import { normalizeGitlab } from "./gitlab/normalize";
import {
  prepareForgeNormalizationContext,
  prepareForgeProjectDesignations,
} from "./routing-provider";

export interface PreparedForgeIngress {
  authority: ForgeFrozenAuthority | null;
  occurrences: NormalizedOccurrence[];
}
export class ForgeIngressChangedError extends Error {
  constructor() {
    super("forge_ingress_authority_changed");
    this.name = "ForgeIngressChangedError";
  }
}
/** All adapter normalization and designation reads precede BEGIN; no provider I/O is needed. */
export async function prepareForgeIngress(
  db: AppDb,
  input: ProjectWebhookIngestInput,
): Promise<PreparedForgeIngress> {
  const empty: PreparedForgeIngress = { authority: null, occurrences: [] };
  if (await projectUpgradeHeld(db, input.project.id)) throw new ForgeIngressChangedError();
  if (!input.project.repoUrl) return empty;
  const repository = forgeObservedRepository(
    input.project.gitProvider,
    input.payload,
    input.project.repoUrl,
  );
  if (!repository) return empty;
  const authority = await freezeForgeConnection(db, {
    accountId: input.project.accountId,
    projectId: input.project.id,
    provider: input.project.gitProvider,
    repository,
  });
  if (!authority) return empty;
  const bots =
    input.project.gitProvider === "gitlab"
      ? await db
          .select({ config: accountIntegrations.config })
          .from(accountIntegrations)
          .where(
            and(
              eq(accountIntegrations.accountId, input.project.accountId),
              eq(accountIntegrations.provider, "gitlab_bot"),
            ),
          )
      : [];
  const context = await prepareForgeNormalizationContext(db, {
    authority,
    receivedAt: new Date(),
    deliveryId: input.deliveryId,
    appSlug: input.appSlug,
    botUserIds: bots.flatMap(({ config }) => {
      const bot = parseGitlabBotConfig(config);
      return bot?.host === authority.repository.host ? [bot.botUserId] : [];
    }),
  });
  const normalized =
    input.project.gitProvider === "github"
      ? normalizeGithub(input.event, input.payload, context)
      : normalizeGitlab(input.event, input.payload, context);
  const occurrences = await prepareForgeProjectDesignations(db, normalized);
  occurrences.sort((left, right) =>
    left.occurrenceId < right.occurrenceId ? -1 : left.occurrenceId > right.occurrenceId ? 1 : 0,
  );
  return { authority, occurrences };
}
/** Sorted sources, grants, then sorted shared project fences; PAT secret follows its project. */
export async function lockForgeIngress(
  tx: Tx,
  input: ProjectWebhookIngestInput,
  prepared: PreparedForgeIngress,
) {
  if (await projectUpgradeHeld(tx, input.project.id)) throw new ForgeIngressChangedError();
  const frozen = prepared.authority;
  const targetOnly =
    input.route === "app" &&
    prepared.occurrences.every((row) => row.eventClass === "provider_state_fact")
      ? input.project.id
      : undefined;
  const ids = [
    ...new Set([
      ...(input.route === "app" && input.fence ? [input.fence.integrationId] : []),
      ...(frozen?.config.via === "installation" ? [frozen.config.integrationId] : []),
    ]),
  ].sort();
  if (ids.length) {
    await tx
      .select({ id: accountIntegrations.id })
      .from(accountIntegrations)
      .where(inArray(accountIntegrations.id, ids))
      .orderBy(asc(accountIntegrations.id))
      .for("share");
    await tx
      .select({ projectId: accountIntegrationProjects.projectId })
      .from(accountIntegrationProjects)
      .where(
        and(
          inArray(accountIntegrationProjects.accountIntegrationId, ids),
          targetOnly ? eq(accountIntegrationProjects.projectId, targetOnly) : undefined,
        ),
      )
      .orderBy(
        asc(accountIntegrationProjects.accountIntegrationId),
        asc(accountIntegrationProjects.projectId),
      )
      .for("share");
  }
  let allowed = input.route !== "app" || (!!input.fence && !!input.project.candidateRepoId);
  if (input.route === "app" && input.fence) {
    try {
      await assertCoverageFence(tx, input.fence);
    } catch (error) {
      if (!(error instanceof CoverageChangedError)) throw error;
      allowed = false;
    }
  }
  const candidates = frozen && !targetOnly ? await forgeIngressProjectCandidates(tx, frozen) : [];
  const projectIds = new Set([input.project.id, ...candidates]);
  for (const occurrence of prepared.occurrences) {
    const origin = await readMutationOrigin(tx, occurrence);
    if (origin) projectIds.add(origin);
  }
  const locked = await tx
    .select(connectionProjectSelection())
    .from(projects)
    .where(inArray(projects.id, [...projectIds]))
    .orderBy(asc(projects.id))
    .for("share");
  const held = new Set(locked.map((row) => row.id));
  const projectFence: AdmissionProjectFence = {
    targetOnly,
    assertHeld(owner, ids) {
      if (owner !== tx) throw new Error("Project fence belongs to a different transaction");
      if (ids.some((id) => !held.has(id))) throw new ForgeIngressChangedError();
    },
  };
  const project = locked.find((row) => row.id === input.project.id);
  if (!project) return { project: null, allowed: false };
  allowed =
    allowed &&
    project.accountId === input.project.accountId &&
    isSameProjectRepository(input.project, project);
  if (input.route === "app") {
    const [connection] = await selectProjectConnections(tx, [project]);
    allowed =
      allowed &&
      connection?.kind === "github_app" &&
      connection.integrationId === input.fence?.integrationId &&
      connection.forgeRepoId === input.project.candidateRepoId;
    if (
      frozen?.config.via !== "installation" ||
      frozen.config.integrationId !== input.fence?.integrationId
    )
      allowed = false;
  }
  if (
    allowed &&
    frozen &&
    !(await revalidateForgeConnection(tx, frozen, targetOnly, true, projectFence))
  )
    throw new ForgeIngressChangedError();
  return { project, projectFence, allowed };
}
