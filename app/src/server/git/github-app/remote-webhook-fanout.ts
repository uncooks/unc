import { isDeepStrictEqual } from "node:util";
import { CoverageChangedError } from "../coverage-changed-error";
import { and, asc, eq, isNull, inArray } from "drizzle-orm";
import { projectGitRemotes as remotes, projects } from "@/server/db/schema";
import { automationAnchors, lockProjectCoverage, retainAccessRevision } from "../remote-connection";
import type { RemoteHookConsumer, RemoteHookAdmittedDelivery } from "../remote-hook-contracts";
import { authenticatedWebhookRepository } from "../remote-webhook-receiver";
import type { VerifiedGithubAppInstallationReceiver } from "./app-webhook";

/** Called once inside the new receipt transaction, with Git definitions held. */
export function createRemoteGithubAppInstallationReceiver({
  consumer,
}: {
  consumer: RemoteHookConsumer;
}): VerifiedGithubAppInstallationReceiver {
  return async (tx, input, binding) => {
    const repository = authenticatedWebhookRepository("github", input.payload);
    if (!repository) return;
    const { installationId, ...envelope } = input;
    const candidates = (ids?: string[]) =>
      tx
        .select({
          accountId: remotes.accountId,
          projectId: remotes.projectId,
          remoteId: remotes.id,
          provider: remotes.gitProvider,
          origin: remotes.origin,
          repoUrl: remotes.repoUrl,
          forgeRepoId: remotes.forgeRepoId,
          defaultBranch: remotes.defaultBranch,
          slug: projects.slug,
          forgeAutomation: remotes.forgeAutomation,
          activationEpoch: remotes.forgeAutomationEpoch,
        })
        .from(remotes)
        .innerJoin(
          projects,
          and(eq(projects.id, remotes.projectId), eq(projects.accountId, remotes.accountId)),
        )
        .where(
          and(
            ids ? inArray(remotes.id, ids) : undefined,
            eq(remotes.state, "attached"),
            eq(remotes.accountId, binding.accountId),
            eq(remotes.gitProvider, "github"),
            eq(remotes.origin, repository.origin),
            eq(remotes.forgeRepoId, repository.id),
            isNull(projects.canvasDeletionStartedAt),
          ),
        )
        .orderBy(asc(remotes.projectId), asc(remotes.id));
    const rows = await candidates();
    await lockProjectCoverage(
      tx,
      binding.accountId,
      rows.map((r) => r.projectId),
    );
    const anchors = await automationAnchors(tx, rows);
    const deliveries: RemoteHookAdmittedDelivery[] = [];
    for (const [idx, row] of rows.entries()) {
      const anchor = anchors[idx];
      if (
        anchor?.kind !== "github_app" ||
        anchor.integrationId !== binding.integrationId ||
        anchor.installationId !== installationId ||
        anchor.forgeRepoId !== repository.id ||
        anchor.repoUrl !== row.repoUrl ||
        anchor.provider !== "github"
      )
        continue;
      const { accountId, projectId, remoteId, origin, repoUrl } = row;
      deliveries.push({
        automation: anchor,
        selected: row,
        input: {
          ...envelope,
          target: {
            accountId,
            projectId,
            remoteId,
            origin,
            repoUrl,
            provider: "github",
            forgeRepoId: repository.id,
          },
          source: {
            kind: "installation",
            installationId,
            integrationId: anchor.integrationId,
            lifecycleRevision: anchor.lifecycleRevision,
            accessRevision: anchor.accessRevision,
          },
        },
      });
    }
    if (!deliveries.length) return;
    if (!consumer.installation) throw Error("Missing installation inbox writer");
    const locked = await candidates(deliveries.map((d) => d.input.target.remoteId)).for("share", {
      noWait: true,
    });
    if (
      !isDeepStrictEqual(
        locked,
        deliveries.map((d) => d.selected),
      )
    )
      throw new CoverageChangedError();
    await consumer.installation(tx, deliveries, rows.length > 512);
    for (const d of deliveries) if (d.automation) retainAccessRevision(tx, d.automation);
  };
}
