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

    const receipts = [];
    for (const tuple of targets) {
      try {
        const result = await refreshTransferredBranchRule(db, tuple, tuple);
        if (result.requiresSignedCommits === false)
          receipts.push({ ...result, requiresSignedCommits: false as const });
      } catch (error) {
        // Credential-less routes may retain their transferred veto without acquiring a grant.
        // No receipt means the stopped release check requires the exact true still to be present.
        if (!(error instanceof CoverageChangedError)) throw error;
      }
    }
    return receipts;
  } finally {
    installRuntimeReplicaPort(previous);
    try {
      await router.close();
    } finally {
      await transport.close();
    }
  }
}
