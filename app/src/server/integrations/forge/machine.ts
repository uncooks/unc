import {
  machineTransaction,
  restartBatch,
  restartItem,
  type RecoveryGroup,
} from "@/server/git/forge-recovery";
import { tagJob } from "./tag-proof";
import { recoverTagReservations } from "./tag-stage";
import { and, eq, gt, isNotNull, ne, sql, or } from "drizzle-orm";
import type { AppDb } from "@/server/db/client";
import {
  tasks,
  taskStates,
  forgeCiHeadStates as heads,
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
} from "@/server/db/schema";
import { handleMergeabilityProbe } from "@/server/engine/mergeability-probe";
import { runReviewNotificationJob } from "@/server/engine/review-notify";
import { createRemoteGithubAppInstallationReceiver } from "@/server/git/github-app/remote-webhook-fanout";
import {
  expireRemoteHookDeliveries,
  recoverRemoteHookDeliveries,
  remoteHookDelivery,
} from "@/server/git/remote-hook-delivery";
import {
  receiveRemoteWebhook,
  type RemoteWebhookReceiverDeps,
} from "@/server/git/remote-webhook-receiver";
import { runtimeRepositoryDemandSql } from "@/server/runtime/repository-reach";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { ownerEvidence, reconcilePinnedCiDemand } from "./ci-demand";
import { expireForgeCiHead } from "./ci-expiry";
import { pinnedCiJob } from "./ci-pinned-job";
import { lockedCiTask } from "./ci-pinned-owners";
import { deliverMachineCi, writeMachineCi } from "./machine-receipts";
import { REQUEST_KEY } from "./machine-inbox";
import { createForgeRemoteIngress, stageVerified, type VerifiedStage } from "./remote-ingress";
import { requestsFor } from "./request-fence";
import { armRequest, pollRequest, retireSupersededRequests } from "./request-work";
import { guardTagBirthsBeforeProjectCascade, recoverMachineFacts } from "./staged-repository-facts";

/** @public Only the exclusive scheduler owns this adapter. No timers or startup side effects. */
export function createForgeMachine(
  db: AppDb,
  deps: {
    upgrade: RemoteWebhookReceiverDeps["upgrade"];
    stageVerified?: VerifiedStage;
  },
) {
  const consumer = createForgeRemoteIngress({ stageVerified: deps.stageVerified ?? stageVerified });
  const tags = tagJob(db);
  const ci = pinnedCiJob(db, writeMachineCi);
  async function committed(taskId: string) {
    await reconcilePinnedCiDemand(db, taskId);
    const live: string[] = [];
    await machineTransaction(db, async (tx) => {
      for (const sha of new Set((await ownerEvidence(tx, taskId)).map((e) => e.sha))) {
        if (typeof sha !== "string") continue;
        const owner = await lockedCiTask(tx, taskId, sha);
        if (!owner) continue;
        const [task] = await tx
          .select({ base: tasks.baseBranch })
          .from(tasks)
          .where(eq(tasks.id, taskId));
        for (const request of requestsFor(owner, sha, task?.base ?? null)) {
          const id = await armRequest(tx, request);
          if (id) live.push(id);
        }
      }
      await retireSupersededRequests(tx, taskId);
      const removed = await tx
        .update(inbox)
        .set({
          accessTarget: sql`jsonb_set(${inbox.accessTarget},'{frozen,status}','"checking"'::jsonb)`,
        })
        .where(
          and(
            eq(inbox.taskId, taskId),
            eq(inbox.connectionKey, REQUEST_KEY),
            sql`${inbox.accessTarget}#>>'{frozen,status}'='mergeable' and not exists(select 1 from integration_inbox_deliveries d where d.inbox_id=${inbox.id} and ${JSON.stringify(live)}::jsonb ? d.id::text)`,
          ),
        )
        .returning();
      if (removed.length)
        await declareTaskEntitySources(tx, taskId, ["integration_inbox_deliveries"]);
    });
  }
  async function sweep(after?: string) {
    const page = await db
      .select({ id: tasks.id })
      .from(tasks)
      .innerJoin(taskStates, eq(taskStates.taskId, tasks.id))
      .where(
        and(
          or(
            and(isNotNull(tasks.remoteId), ne(taskStates.phase, "closed")),
            and(
              eq(taskStates.phase, "closed"),
              sql`exists(select 1 from artifacts a where a.task_id=${tasks.id}
                and a.type='pr' and a.ref_data ? 'gitlabCiProof')`,
            ),
            sql`exists(select 1 from integration_inbox_deliveries d join integration_inbox i on i.id=d.inbox_id
           where i.task_id=${tasks.id} and i.connection_key=${REQUEST_KEY}
             and (d.status='pending' or (d.status='settled' and i.access_target#>'{frozen,gitlabCiProof}' is not null)))`,
          ),
          after ? gt(tasks.id, after) : undefined,
        ),
      )
      .orderBy(tasks.id)
      .limit(64);
    for (const { id } of page) await restartItem(() => committed(id));
    return page.length === 64 ? page.at(-1)?.id : undefined;
  }
  async function refresh() {
    let cursor: string | undefined;
    do {
      cursor = await sweep(cursor);
    } while (cursor);
    for (const { id } of await db.select({ id: heads.id }).from(heads).orderBy(heads.id))
      await restartItem(() => ci.refresh(id));
  }
  async function drain() {
    const group: RecoveryGroup = { pending: [], failures: [] };
    try {
      await drainItems(group);
    } finally {
      await Promise.all(group.pending);
    }
    if (group.failures.length) throw new AggregateError(group.failures, "Machine jobs failed");
  }
  async function drainItems(group: RecoveryGroup) {
    // One bad provider read must not starve other owners or durable receipts.
    const attempt = async (run: () => Promise<void>, perItem = true) => {
      try {
        if (perItem) await restartItem(run);
        else await run();
      } catch (error) {
        group.failures.push(error instanceof Error ? error : Error("Machine job failed"));
      }
    };
    await attempt(() => tags.drain(), false);
    for (const { id } of await db.select({ id: heads.id }).from(heads).orderBy(heads.id)) {
      await attempt(async () => {
        const claim = await ci.claim(id);
        if (claim) await ci.complete(claim, await ci.run(claim), group);
      });
    }
    const due = await db
      .select({ id: work.id, key: inbox.connectionKey })
      .from(work)
      .innerJoin(inbox, eq(inbox.id, work.inboxId))
      .where(
        and(
          eq(work.status, "pending"),
          sql`${inbox.accessTarget}#>>'{frozen,mode}'='pinned_machine' AND (${work.claimUntil} is null OR ${work.claimUntil}<=clock_timestamp())`,
        ),
      )
      .orderBy(inbox.createdAt, inbox.id);
    for (const { id, key } of due) {
      await attempt(async () => {
        if (key === REQUEST_KEY) await pollRequest(db, id);
        else await deliverMachineCi(db, id);
      });
    }
  }
  async function onAccess() {
    await refresh();
    await tags.drain();
  }
  async function replay() {
    await recoverRemoteHookDeliveries(db, consumer);
    await recoverMachineFacts(db);
    await recoverTagReservations(db);
  }
  return {
    consumer,
    ci,
    tags,
    guardTagBirthsBeforeProjectCascade,
    committed,
    sweep,
    refresh,
    reconnect: onAccess,
    accessChanged: onAccess,
    drain,
    replay,
    async restart() {
      await restartBatch(async () => {
        await replay();
        await refresh();
        await drain();
      });
    },
    receive: (request: Request, route: Parameters<typeof receiveRemoteWebhook>[1]) =>
      receiveRemoteWebhook(request, route, {
        db,
        consumer,
        delivery: remoteHookDelivery,
        upgrade: deps.upgrade,
      }),
    installation: createRemoteGithubAppInstallationReceiver({
      consumer,
    }),
    expireRemoteHookDeliveries,
    expireHead: (
      ...args: [
        Parameters<typeof expireForgeCiHead>[0],
        Parameters<typeof expireForgeCiHead>[1],
        Parameters<typeof expireForgeCiHead>[2],
      ]
    ) => expireForgeCiHead(...args, true),
    notify: (task: Parameters<typeof runReviewNotificationJob>[1], now?: Date) =>
      runReviewNotificationJob(db, task, now, true),
    probe: (effect: Parameters<typeof handleMergeabilityProbe>[1]) =>
      handleMergeabilityProbe(db, effect, true),
    demand: (runtimeId: string, now?: Date, mode?: "exact" | "candidate") =>
      runtimeRepositoryDemandSql(runtimeId, now, mode, { hooks: "external", pinnedCi: true }),
  };
}
