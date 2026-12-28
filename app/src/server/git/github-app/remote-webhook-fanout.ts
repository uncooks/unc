import { hookWinners } from "../remote-hook-winners";
import { retainAccessRevision } from "../remote-connection";
import type { RemoteHookConsumer, RemoteHookAdmittedDelivery } from "../remote-hook-contracts";
import { authenticatedWebhookRepository } from "../remote-webhook-receiver";
import type { VerifiedGithubAppInstallationReceiver } from "./app-webhook";

/** Called inside each attempt's new receipt transaction, with Git definitions held. */
export function createRemoteGithubAppInstallationReceiver({
  consumer,
}: {
  consumer: RemoteHookConsumer;
}): VerifiedGithubAppInstallationReceiver {
  return async (tx, input, binding, election) => {
    const repository = authenticatedWebhookRepository("github", input.payload);
    if (!repository) return;
    const { installationId, ...envelope } = input;
    const { matches, lock } = await hookWinners(
      tx,
      {
        accountId: binding.accountId,
        provider: "github",
        origin: repository.origin,
        forgeRepoId: repository.id,
      },
      binding.integrationId,
    );
    const winners = matches.filter(
      ({ row, anchor }) =>
        anchor.kind === "github_app" &&
        anchor.installationId === installationId &&
        anchor.forgeRepoId === repository.id &&
        anchor.repoUrl === row.repoUrl &&
        anchor.provider === "github" &&
        (election.remoteIds?.has(row.remoteId) ?? true),
    );
    election.remoteIds ??= new Set(winners.map(({ row }) => row.remoteId));
    if (!winners.length) return;
    await lock(winners);
    const deliveries: RemoteHookAdmittedDelivery[] = [];
    for (const { row, anchor } of winners) {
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
    if (!consumer.installation) throw Error("Missing installation inbox writer");
    await consumer.installation(tx, deliveries);
    for (const d of deliveries) if (d.automation) retainAccessRevision(tx, d.automation);
  };
}
