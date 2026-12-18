import { githubAppInstallationConfigSchema } from "@/server/db/json-types";
import { GITHUB_APP_SYNC_FAILED } from "@/server/git/github-app/coverage";
import { RoutingRetry } from "../routing/settlement-errors";
import { isDeepStrictEqual } from "node:util";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import { declareCiHandoffSettled } from "./ci-handoff";
import {
  prepareForgeRemoteAuthority,
  isForgeRemoteActivated,
  readForgeRemote,
} from "./remote-authority";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Tx } from "@/server/task-state/tx";
import {
  accountIntegrations,
  externalFailureCredentialEpochs as epochs,
  integrationInbox as inbox,
  integrationInboxDeliveries as work,
  pendingAgentInputs,
  projects,
  tasks,
} from "@/server/db/schema";
import { lockProjectCoverage, lockRemoteFenceTarget } from "@/server/git/remote-connection";
import { forgeRemoteAuthoritySchema, type ForgeRemoteAuthority } from "./contracts";
import { MACHINE_MODE } from "./machine-inbox";
export const recipientSchema = z.object({
  taskId: z.string(),
  projectId: z.string(),
  remoteId: z.string(),
  attemptId: z.string().nullable(),
  subscriptionId: z.uuid(),
  revisionId: z.uuid(),
  runAs: z.string(),
  activation: z.string(),
  grant: z.object({ authority: forgeRemoteAuthoritySchema, epoch: z.number().int() }).optional(),
  disposition: z.enum(["pending", "served", "stale"]),
  inputId: z.string().optional(),
});
export const machineReceiptSchema = z.object({
  mode: z.literal(MACHINE_MODE),
  head: z.string(),
  mr: z.number().optional(),
  requestId: z.string().optional(),
  fingerprint: z.string().nullable().optional(),
  revision: z.number().optional(),
  logOwnerTaskId: z.string().nullable(),
  recipients: z.array(recipientSchema),
});
export type Recipient = z.infer<typeof recipientSchema>;

type Input = typeof pendingAgentInputs.$inferSelect;
type Delivery = typeof work.$inferSelect;
type Receipt = z.infer<typeof machineReceiptSchema>;
/** Staged human work always owns a mailbox slot. Machine work owns the exact inbox recipient instead. */
export function machineGuard(row: Input) {
  const g = row.dispatchGuard;
  return g?.kind === "integration_input" && g.staged && g.slotId === null ? g : null;
}
export function validQueue(r: Recipient, id: string, i: Input) {
  const g = machineGuard(i),
    a = g?.attempt;
  return (
    !!g &&
    g.staged &&
    !g.prior &&
    g.deliveryId === id &&
    i.integrationDeliveryId === id &&
    i.kind === "integration_delivery" &&
    i.taskId === r.taskId &&
    r.inputId === i.id &&
    r.disposition === "pending" &&
    (a
      ? !!i.dispatchClaimedAt &&
        a.pendingId === i.id &&
        a.agentId === i.targetAgentId &&
        a.taskId === i.taskId &&
        a.attemptId === i.deliveryAttemptId &&
        a.incarnation === i.sentSpawnIncarnationId &&
        !!a.runtimeId &&
        ["pre_frame", "possible_send"].includes(a.phase) &&
        !a.verdict &&
        Number.isInteger(a.executionGeneration) &&
        Number.isFinite(Date.parse(a.deadline))
      : !i.deliveryAttemptId && !i.dispatchClaimedAt && !i.sentSpawnIncarnationId)
  );
}
export function needsMachineDelivery(m: Receipt) {
  return m.recipients.some((r) => r.disposition === "pending" && !r.inputId);
}

export async function saveMachineReceipt(
  tx: Tx,
  i: typeof inbox.$inferSelect,
  d: Delivery,
  m: Receipt,
) {
  const accessTarget = { ...i.accessTarget, frozen: m };
  await tx.update(inbox).set({ accessTarget }).where(eq(inbox.id, i.id));
  const served = m.recipients.filter((r) => r.disposition === "served");
  const decision = served.length || d.decision === "followup" ? "followup" : "ignored";
  if (m.recipients.some((r) => r.disposition === "pending")) {
    if (!needsMachineDelivery(m) && d.dueAt)
      await tx.update(work).set({ dueAt: null }).where(eq(work.id, d.id));
    return;
  }
  await tx
    .update(work)
    .set({
      status: "settled",
      decision,
      settledAt: sql`clock_timestamp()`,
      dueAt: null,
      claimToken: null,
      claimUntil: null,
    })
    .where(eq(work.id, d.id));
  await declareCiHandoffSettled(tx, d.id);
}
async function receipt(tx: Tx, id: string) {
  const [row] = await tx
    .select({ i: inbox, d: work })
    .from(work)
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .where(
      and(
        eq(work.id, id),
        eq(work.status, "pending"),
        sql`${inbox.accessTarget}#>>'{frozen,mode}'='pinned_machine'`,
      ),
    )
    .for("update", { noWait: true });
  if (!row) throw Error("Missing live machine receipt");
  return { ...row, m: machineReceiptSchema.parse(row.i.accessTarget.frozen) };
}
export async function progressMachineInput(tx: Tx, row: Input, served: boolean) {
  const guard = machineGuard(row);
  if (!guard) return;
  const { i, d, m } = await receipt(tx, guard.deliveryId);
  const r = m.recipients.find((r) => r.inputId === row.id);
  if (!r || !validQueue(r, d.id, row)) throw Error("Inconsistent machine transport");
  r.disposition = served ? "served" : "stale";
  delete r.inputId;
  await saveMachineReceipt(tx, i, d, m);
  // A changes request can remove this task from the live structural readers.
  if (i.provider === "gitlab" && m.requestId && r.attemptId)
    await declareTaskEntitySources(tx, row.taskId, ["integration_inbox_deliveries"]);
}
async function credentialEpoch(tx: Tx, { accountId, anchor }: ForgeRemoteAuthority) {
  if (anchor.kind === "pat") return 0; // The precise secret slot identifies a PAT.
  const key = (anchor.kind === "github_app" ? "app:" : "gitlab_bot:") + anchor.integrationId;
  const [row] = await tx
    .select({ epoch: epochs.epoch })
    .from(epochs)
    .where(and(eq(epochs.accountId, accountId), eq(epochs.credentialKey, key)));
  return row?.epoch ?? 0;
}

export async function freezeMachineGrant(tx: Tx, authority: ForgeRemoteAuthority) {
  return { authority, epoch: await credentialEpoch(tx, authority) };
}

/** Coverage and attachment locks held. A refresh can change broad revision counters
 * without changing the recipient's credential incarnation or repository grant. */
export async function machineGrant(tx: Tx, accountId: string, r: Recipient) {
  const ref = { accountId, projectId: r.projectId, remoteId: r.remoteId };
  if (!r.grant) return "stale";
  const frozen = r.grant.authority;
  const remote = await readForgeRemote(tx, ref);
  // Disconnect can supersede an activation while its App remains suspended.
  if (!remote || remote.activationEpoch !== r.activation || !isForgeRemoteActivated(remote, frozen))
    return "stale";
  if ((await credentialEpoch(tx, frozen)) !== r.grant.epoch) return "stale";
  // Coverage locks keep the original integration stable. A 404 disables the
  // row without rotating its epoch; only a new bind can revive it.
  if (frozen.anchor.kind === "github_app") {
    const [app] = await tx
      .select({
        disabledReason: accountIntegrations.disabledReason,
        healthError: accountIntegrations.healthError,
        config: accountIntegrations.config,
      })
      .from(accountIntegrations)
      .where(
        and(
          eq(accountIntegrations.accountId, accountId),
          eq(accountIntegrations.id, frozen.anchor.integrationId),
          eq(accountIntegrations.provider, "github_app"),
        ),
      );
    if (!app || app.disabledReason === "uninstalled") return "stale";
    if (
      app.healthError === GITHUB_APP_SYNC_FAILED ||
      githubAppInstallationConfigSchema.safeParse(app.config).data?.suspendedAt
    )
      return "paused";
  }
  const live = await prepareForgeRemoteAuthority(tx, ref);
  if (!live) {
    if (frozen.anchor.kind !== "github_app") {
      const [original] = await tx
        .select({ id: accountIntegrations.id })
        .from(accountIntegrations)
        .where(
          and(
            eq(accountIntegrations.accountId, accountId),
            eq(accountIntegrations.id, frozen.anchor.integrationId),
          ),
        );
      if (!original) return "stale";
    }
    return "unavailable";
  }
  if (live.activationEpoch !== r.activation) return "stale";
  const { defaultBranch, lifecycleRevision, accessRevision } = live.anchor;
  if (
    !isDeepStrictEqual(live, {
      ...frozen,
      anchor: { ...frozen.anchor, defaultBranch, lifecycleRevision, accessRevision },
    })
  )
    return "stale";
  return isForgeRemoteActivated(remote, live) ? "live" : "unavailable";
}

export async function machineAdmission(tx: Tx, row: Input) {
  const g = machineGuard(row);
  if (!g) throw Error("Missing machine guard");
  const [sample] = await tx
    .select({ i: inbox })
    .from(work)
    .innerJoin(inbox, eq(inbox.id, work.inboxId))
    .where(eq(work.id, g.deliveryId));
  const r = machineReceiptSchema
    .parse(sample?.i.accessTarget.frozen)
    .recipients.find((r) => r.inputId === row.id);
  if (!sample || !r) throw Error("Missing machine input owner");
  const accountId = sample.i.accountId;
  const account = await lockProjectCoverage(tx, accountId, [r.projectId], { deletionOwned: true });
  await lockRemoteFenceTarget(tx, { accountId, projectId: r.projectId, remoteId: r.remoteId });
  return async (writer: Tx) => {
    const { m, d } = await receipt(writer, g.deliveryId);
    const current = m.recipients.find((r) => r.inputId === row.id);
    const [live] = await writer
      .select()
      .from(pendingAgentInputs)
      .where(eq(pendingAgentInputs.id, row.id))
      .for("update");
    if (!live || !current || !validQueue(current, d.id, live)) throw Error("Lost machine input");
    const [owner] = await writer
      .select({ deleting: projects.canvasDeletionStartedAt })
      .from(tasks)
      .innerJoin(projects, eq(tasks.projectId, projects.id))
      .where(
        and(
          eq(tasks.id, row.taskId),
          eq(tasks.remoteId, current.remoteId),
          eq(projects.id, current.projectId),
          eq(projects.accountId, accountId),
        ),
      );
    if (
      !owner ||
      owner.deleting ||
      account.deletionStartedAt ||
      current.projectId !== r.projectId ||
      current.remoteId !== r.remoteId
    )
      return false;
    const grant = await machineGrant(writer, accountId, current);
    // A false dispatch verdict retires the input. Preserve it across reversible outages.
    if (grant === "paused") throw new RoutingRetry("installation_temporarily_unavailable");
    return grant === "live";
  };
}
