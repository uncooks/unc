import { withMaintenanceRead } from "@/server/runtime/maintenance";
import { localReadySessions } from "@/server/runtime/connection";
import type { AppDb } from "@/server/db/client";
import { runtimeReplicaPort, installRuntimeReplicaPort } from "@/server/replica/runtime-port";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import type { ReplicaTransport } from "@/server/replica/transport";
import { requireEvidence } from "./backfill-evidence";
import { CoverageChangedError } from "./coverage-changed-error";
import { activationPolicyTargets } from "./offline-signed-policy";
import { refreshTransferredBranchRule } from "./remote-branch-rules";

/** Outbound-only operator process. An existing app replica owns the admitted runtime socket. */
// oxlint-disable-next-line typescript/no-restricted-types -- The protected transfer file is validated before dispatch.
export async function activateSignedPolicy(db: AppDb, input: unknown, transport: ReplicaTransport) {
  const targets = await activationPolicyTargets(db, input);
  if (!targets.length) return [];
  requireEvidence(
    transport.enabled,
    "activation requires the deployment replica transport",
    "activation",
  );
  const previous = runtimeReplicaPort();
  const router = new RuntimeReplicaRouter(db, transport, {
    sessions: () => [],
    validate: () => Promise.resolve(false),
    send: () => Promise.reject(new Error("The activation process has no local runtime socket")),
  });
  try {
    await transport.start();
    await router.start();
    requireEvidence(
      router.presenceComplete() && router.remoteIds().length > 0,
      "no discoverable runtime socket owner",
      "activation",
    );
    installRuntimeReplicaPort(router);

    return await refreshActivationTargets(db, targets);
  } finally {
    installRuntimeReplicaPort(previous);
    try {
      await router.close();
    } finally {
      await transport.close();
    }
  }
}

/** Only callable inside the opted-in, Redis-free app that owns the runtime socket. */
// oxlint-disable-next-line typescript/no-restricted-types -- The protected transfer file is validated before dispatch.
export async function activateSignedPolicyOnSocketOwner(db: AppDb, input: unknown) {
  const targets = await activationPolicyTargets(db, input);
  if (!targets.length) return [];
  requireEvidence(
    localReadySessions(process.env.UNC_OBSERVER_RUN).length > 0,
    "no ready local runtime socket owner",
    "activation",
  );
  return refreshActivationTargets(db, targets);
}

async function refreshActivationTargets(
  db: AppDb,
  targets: Awaited<ReturnType<typeof activationPolicyTargets>>,
) {
  const receipts = [];
  for (const tuple of targets) {
    try {
      const runId = process.env.UNC_OBSERVER_RUN;
      const refresh = () => refreshTransferredBranchRule(db, tuple, tuple);
      const result = await (runId
        ? withMaintenanceRead(
            {
              kind: "signing",
              runId,
              accountId: tuple.accountId,
              remoteId: tuple.remoteId,
              branch: tuple.branch,
              forgeRepoId: tuple.forgeRepoId,
            },
            refresh,
          )
        : refresh());
      if (result.requiresSignedCommits === false)
        receipts.push({ ...result, requiresSignedCommits: false as const });
    } catch (error) {
      // A route without credentials may retain its true veto without acquiring a grant.
      // The stopped release check requires exact true wherever no receipt is available.
      if (!(error instanceof CoverageChangedError)) throw error;
    }
  }
  return receipts;
}
