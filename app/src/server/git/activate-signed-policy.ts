import { readFile } from "node:fs/promises";
import { digest } from "./legacy-authority";
import { checkObserverRelease, observerRunSchema, withObserverJournal } from "./observer-journal";
import { maintenanceMode, withMaintenanceRead } from "@/server/runtime/maintenance";
import { localReadySessions } from "@/server/runtime/connection";
import type { AppDb } from "@/server/db/client";
import { runtimeReplicaPort, installRuntimeReplicaPort } from "@/server/replica/runtime-port";
import { RuntimeReplicaRouter } from "@/server/replica/runtime";
import type { ReplicaTransport } from "@/server/replica/transport";
import { requireEvidence } from "./backfill-evidence";
import { activationPolicyTargets, receiptSchema, transferSchema } from "./offline-signed-policy";
import { refreshTransferredBranchRule } from "./remote-branch-rules";

/** Outbound-only operator process. An existing app replica owns the admitted runtime socket. */
export async function activateSignedPolicy(db: AppDb, args: string[], transport: ReplicaTransport) {
  const [mode, file, ack, ...extra] = args;
  requireEvidence(
    mode === "activate" && file && ack === "--activation-ingress-held" && !extra.length,
    "invalid activation arguments",
    "activation",
  );
  return completeSigning(
    db,
    transferSchema.parse(JSON.parse(await readFile(file, "utf8"))),
    transport,
  );
}

// oxlint-disable-next-line typescript/no-restricted-types -- The protected transfer file is validated before dispatch.
export async function activateSignedPolicyOnSocketOwner(db: AppDb, input: unknown) {
  return completeSigning(db, transferSchema.parse(input));
}

async function completeSigning(
  db: AppDb,
  transfer: ReturnType<typeof transferSchema.parse>,
  transport?: ReplicaTransport,
) {
  const directory = process.env.UNC_OBSERVER_DIR;
  requireEvidence(
    directory && maintenanceMode() === "activation",
    "held activation required",
    "activation",
  );
  const pin = observerRunSchema.parse({
    original: process.env.UNC_OBSERVER_ORIGINAL,
    runId: process.env.UNC_OBSERVER_RUN,
  });
  return withObserverJournal(directory, pin, "use", async (state, save) => {
    requireEvidence(state.transfer === digest(transfer), "transfer changed", "activation");
    // A retry invalidates any prior completion before the first reservation.
    delete state.signingReceipts;
    await save();
    await db.transaction((tx) => checkObserverRelease(tx, state, transfer));
    const targets = await activationPolicyTargets(db, transfer);
    if (!targets.length) return [];
    const refresh = () => refreshActivationTargets(db, targets, pin.runId);
    if (!transport)
      requireEvidence(
        localReadySessions(pin.runId).length,
        "no ready local runtime socket owner",
        "activation",
      );
    const receipts = transport ? await withReplica(db, transport, refresh) : await refresh();
    state.signingReceipts = digest(receipts);
    await save();
    return receipts;
  });
}

async function withReplica<T>(db: AppDb, transport: ReplicaTransport, refresh: () => Promise<T>) {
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

    return await refresh();
  } finally {
    installRuntimeReplicaPort(previous);
    try {
      await router.close();
    } finally {
      await transport.close();
    }
  }
}

async function refreshActivationTargets(
  db: AppDb,
  targets: Awaited<ReturnType<typeof activationPolicyTargets>>,
  runId: string,
) {
  const receipts = [];
  for (const tuple of targets) {
    const result = await withMaintenanceRead(
      {
        kind: "signing",
        runId,
        accountId: tuple.accountId,
        remoteId: tuple.remoteId,
        branch: tuple.branch,
        forgeRepoId: tuple.forgeRepoId,
      },
      () => refreshTransferredBranchRule(db, tuple, tuple),
    );
    requireEvidence(
      result.requiresSignedCommits !== null,
      "signing observation incomplete",
      tuple.remoteId,
    );
    if (!result.requiresSignedCommits) receipts.push(receiptSchema.parse(result));
  }
  return receipts;
}
