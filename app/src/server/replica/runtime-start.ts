// Socket owners register policies before accepting remote commands.
import "@/server/engine/delivery";
import "@/server/engine/memory/conflict-materialization";
import "@/server/engine/git-push-requests";
import "@/server/engine/git-sync-action";
import "@/server/engine/lifecycle";
import "@/server/engine/pending-input-cancellations";
import "@/server/engine/planning-nudges";
import "@/server/engine/poll-guardrails";
import "@/server/engine/repo-fetch-due";
import "@/server/engine/repo-runtime";
import "@/server/engine/project-repo-warmup";
import "@/server/engine/results/publication";
import "@/server/engine/results/repository-lineage-probe";
import "@/server/engine/session-export-dispatch";
import "@/server/engine/workspace-clean";
import "@/server/engine/worktree-cleanup";
import "@/server/engine/worktree-sweep";
import "@/server/git/provider";
import "@/server/git/remote-hook-dispatch";
import "@/server/runtime/commands";
import "@/server/preview";
import "@/server/scheduler/admission";
import "@/server/scheduler/usage-probe";
import "@/server/task-state/effects/commit-artifact-reconcile";
import "@/server/task-state/effects/replanning-interrupt";
import "@/server/task-state/effects/routing";
import "@/server/task-state/effects/runtime-spawn";
import "@/server/task-state/effects/runtime-stop";
import "@/server/ui/connection";
import { getDb } from "@/server/db/client";
import { localRuntimePresence, sendCommandWithAckLocal } from "@/server/runtime/connection";
import { and, eq } from "drizzle-orm";
import { runtimes } from "@/server/db/schema";
import { replicaTransport } from "./index";
import { installRuntimeReplicaPort } from "./runtime-port";
import { RuntimeReplicaRouter } from "./runtime";

export async function startRuntimeReplicas(): Promise<RuntimeReplicaRouter> {
  const db = getDb();
  const router = new RuntimeReplicaRouter(db, replicaTransport(), {
    sessions: localRuntimePresence,
    async validate(session) {
      // Discovery is advisory; dispatch validates the tuple again under the authority fence.
      const current = await db
        .select({ id: runtimes.id })
        .from(runtimes)
        .where(
          and(
            eq(runtimes.id, session.runtimeId),
            eq(runtimes.activeConnectionId, session.connectionId),
            eq(runtimes.activeConnectionSeq, session.activeConnectionSeq),
          ),
        )
        .limit(1);
      return current.length !== 0;
    },
    send(request, deadline) {
      return sendCommandWithAckLocal(
        request.runtimeId,
        request.message,
        request.timeoutMs,
        request.requiredCapabilities,
        request.authority,
        request.beforeDispatch,
        request.dispatchFence,
        deadline,
      );
    },
  });
  installRuntimeReplicaPort(router);
  await router.start();
  return router;
}
