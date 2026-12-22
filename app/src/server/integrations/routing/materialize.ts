import { stagedRoutingSource } from "./source-channel";
import {
  frozenForgeDestination,
  remoteRoutingEvidence,
  readFrozenForgeOwner,
} from "../forge/remote-routing";
import { TaskRepositoryUnavailable } from "@/server/git/task-repository";
import {
  assessRuntimeDispatchability,
  lockRuntimeForRouting,
} from "@/server/engine/runtime-dispatchability";
import { claimWakeBotDelivery } from "./wake-bots";
import {
  attachRoutingHumanDocumentRefs,
  hasRoutingHumanTaskRefOwners,
} from "./human-document-refs";
import type { HumanTextAttachments } from "@/server/engine/human-text-attachments";
import { recordChannelInputStatus } from "../outbound/status-snapshot";
import { render } from "./template-language/render";
import { renderDeliveryMessage } from "./message-render";
import { renderTaskBaseBranch } from "./template-language/structured";
import { normalizeBranchName } from "@/lib/git-ref";
import { slugFromBrief } from "@/lib/quick-create-brief";
import { taskCodeTargetSchema } from "@/server/db/json-types";
import type {
  TaskCodeTarget,
  ChannelSpec,
  IntegrationActor,
  CandidateSnapshot,
  RenderedIntent,
  IntegrationScopedKey,
} from "@/server/db/json-types";
import type { RoutingCodeTargetPreparation } from "./code-target";
import {
  authorizeResolvedRoutingSource,
  resolveRoutingSourceAuthorization,
} from "./source-channel";
import {
  lockOriginalSubject,
  handoffOriginalSubject,
  authorizeStagedRoutingSource,
} from "./mutations";
import { and, eq, inArray } from "drizzle-orm";
import { ulid } from "ulid";
import type { JsonValue } from "@/lib/json-value";
import { deriveExecutionPolicy } from "@/lib/task-policy";
import {
  taskChannels,
  tasks,
  projectLoopRevisions,
  runtimes,
  taskSubscriptions,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { createTaskWithLifecycle } from "@/server/task-state/create";
import { allocateProjectOwnedSerial } from "@/server/engine/serials";
import { lockWorkflowForKind, resolveTaskKindForWorkflow } from "@/server/engine/workflow-kind";
import { selectInitiatorRuntime } from "@/server/engine/initiator-runtime";
import { resolveWorkflowRoleConfigs } from "@/server/engine/runtime-dispatchability";
import {
  isEligibleUncUser,
  readActorEligibility,
  authorizeRoutingActor,
  withEffectiveActor,
  authorizedMemberText,
} from "./eligibility";
import {
  getIntegrationProvider,
  deriveDeclaredTriggerChannel,
  getMaterializationHooks,
} from "./registry";
import type { InboxDelivery, InboxOccurrence } from "./registry";
import {
  attachTaskChannel,
  channelLogicalKey,
  channelRoutingKey,
  createTaskChannelAttachmentProof,
} from "./channels";
import { resolveTaskChannelDestinations } from "./channel-destinations";
import type { PreparedTaskChannelDestinations } from "./channel-destinations";
import { findRoutingHolder, lockRoutingKeys } from "./claims";
import { linkDeliveryAttachments } from "./attachments";
import { RoutingRefusal, RoutingRetry, settleRoutingDelivery } from "./settlement";
import { businessDedupeKey } from "./holder-keys";
export type RoutingRevision = typeof projectLoopRevisions.$inferSelect;
export class RoutingHolderHandoff extends Error {
  constructor(readonly claimIds: string[]) {
    super("holder_handoff");
  }
}
export function materializationChannels(
  inbox: InboxOccurrence,
  revision: RoutingRevision,
): ChannelSpec[] {
  if (revision.config.action !== "create") return [];
  const { channel: trigger } = deriveDeclaredTriggerChannel(inbox);
  const policy = revision.config.channels.find((channel) => !("provider" in channel));
  const destinations = revision.config.channels.filter(
    (channel): channel is ChannelSpec => "provider" in channel,
  );
  return [...destinations, ...(trigger ? [{ ...trigger, result: policy?.result ?? true }] : [])];
}

export function materializationKeys(
  inbox: InboxOccurrence,
  revision: RoutingRevision,
  intent: RenderedIntent,
): IntegrationScopedKey[] {
  if (revision.config.action !== "create") return [];
  const keys: IntegrationScopedKey[] = [];
  const group = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType]?.decisionGroup;
  const groupKey = group?.continuationMs ? group.key(inbox) : null;
  if (groupKey) keys.push({ scope: "decision-group", key: groupKey });
  if (intent.dedupeKey) {
    const key = businessDedupeKey(inbox, intent.dedupeKey);
    keys.push({ scope: `loop:${revision.loopId}`, key });
    if (revision.config.afterClose.mode === "reopen")
      keys.push({ scope: `dedupe:loop:${revision.loopId}`, key });
  }
  if (inbox.conversationKey)
    keys.push(...inbox.routingKeys.filter((key) => key.key === inbox.conversationKey));
  for (const channel of materializationChannels(inbox, revision)) {
    const key = channelRoutingKey(inbox.accountId, channel);
    if (key) keys.push(key);
  }
  return keys;
}

/** Source authority and live delivery fences precede the create-key holder probe. */
export async function probeMaterializationHolder(
  tx: Tx,
  input: { inbox: InboxOccurrence; revision: RoutingRevision; intent: RenderedIntent },
): Promise<IntegrationScopedKey[]> {
  await checkForgeCreateOwner(tx, input.inbox);
  const keys = materializationKeys(input.inbox, input.revision, input.intent);
  await lockRoutingKeys(tx, keys);
  const holder = await findRoutingHolder(tx, keys, input.inbox.accountId, input.inbox);
  if (holder.length) throw new RoutingHolderHandoff(holder.map((claim) => claim.id));
  return keys;
}

export class LateForgeOwnerHandoff extends Error {
  constructor(readonly taskId: string) {
    super("late_forge_owner");
  }
}

/** Caller holds the repository arbitration locks, including on the final create path. */
export async function checkForgeCreateOwner(tx: Tx, inbox: InboxOccurrence) {
  const evidence = remoteRoutingEvidence(inbox);
  if (!evidence) return;
  const owner = await readFrozenForgeOwner(tx, inbox, { forCreate: true });
  if (!owner) return;
  if ("refused" in owner) throw new RoutingRefusal(owner.refused);
  if (evidence.routing.owner) throw new RoutingRefusal("owner_unauthorized");
  throw new LateForgeOwnerHandoff(owner.taskId);
}

const materializationRuntimes = new WeakMap<Tx, Map<string, typeof runtimes.$inferSelect>>();

/** Runtime rows precede the cited tasks, including when a live initiator selects its own runtime. */
export async function prelockMaterializationRuntimeForRefs(
  tx: Tx,
  inbox: InboxOccurrence,
  revision: RoutingRevision,
): Promise<void> {
  if (!hasRoutingHumanTaskRefOwners(tx)) return;
  const author =
    revision.runtimeRouting === "initiator"
      ? await readActorEligibility(tx, inbox, revision.projectId, revision.runAsUserId ?? "")
      : null;
  const runtime =
    revision.runtimeRouting === "initiator"
      ? author?.userId
        ? and(eq(runtimes.accountId, inbox.accountId), eq(runtimes.assigneeUserId, author.userId))
        : undefined
      : revision.runtimeId
        ? eq(runtimes.id, revision.runtimeId)
        : undefined;
  const rows = runtime
    ? await tx.select().from(runtimes).where(runtime).orderBy(runtimes.id).for("share")
    : [];
  materializationRuntimes.set(tx, new Map(rows.map((row) => [row.id, row])));
}

/** Authority and delivery are locked by the caller; all creation is rolled back on refusal. */
export async function materializeIntegrationTask(
  tx: Tx,
  input: {
    inbox: InboxOccurrence;
    delivery: InboxDelivery;
    candidate: CandidateSnapshot;
    revision: RoutingRevision;
    intent: RenderedIntent;
    witness: JsonValue | null;
    codeTargetPreparation?: RoutingCodeTargetPreparation;
    keys: IntegrationScopedKey[];
    channelDestinations: PreparedTaskChannelDestinations;
    selectionActor?: IntegrationActor;
    selectionWitness?: JsonValue | null;
    documentAttachments: HumanTextAttachments[];
    reservedTaskId?: string;
  },
): Promise<string | null> {
  const { inbox, delivery, revision, candidate, keys } = input;
  const config = revision.config;
  if (
    config.action !== "create" ||
    !revision.workflowId ||
    !revision.runAsUserId ||
    !revision.workflowKind
  )
    throw new RoutingRefusal("workflow_kind_invalid");
  const workflow = await lockWorkflowForKind(tx, revision.workflowId, "share");
  if (
    !workflow ||
    workflow.projectId !== revision.projectId ||
    resolveTaskKindForWorkflow(workflow) !== revision.workflowKind
  )
    throw new RoutingRefusal("workflow_kind_invalid");
  if (
    !(await isEligibleUncUser(tx, {
      accountId: inbox.accountId,
      projectId: revision.projectId,
      userId: revision.runAsUserId,
    }))
  )
    throw new RoutingRefusal("run_as_ineligible");
  const principal = await authorizeRoutingActor(
    tx,
    inbox,
    revision.projectId,
    revision.runAsUserId,
    input.witness,
  );
  if ("refused" in principal) throw new RoutingRefusal(principal.refused);
  // Persist field-local trust only after the fixed core actor admission succeeds.
  const trustedEventText = authorizedMemberText(inbox, principal.userId);
  const environment = { event: inbox.envelope, payload: inbox.payload };
  const intent: RenderedIntent = {
    ...input.intent,
    title: render(config.title, environment, {
      mode: "plain",
      singleLine: true,
      maxLength: 200,
      trustedEventText,
    }),
    brief: await renderDeliveryMessage(tx, delivery.id, config.brief, environment, {
      mode: "markdown",
      trustedEventText,
    }),
    content: await renderDeliveryMessage(tx, delivery.id, config.content, environment, {
      mode: "markdown",
      trustedEventText,
    }),
  };

  const title = getIntegrationProvider(inbox.provider).eventTypes[
    inbox.eventType
  ]?.taskTitle?.initial?.(inbox, config, intent.title?.text ?? "");
  if (title !== undefined && title !== null)
    intent.title = { text: title, segments: [{ text: title, trusted: false }] };
  const baseBranch = renderTaskBaseBranch(config, {
    event: inbox.envelope,
    payload: inbox.payload,
  });
  let codeTarget: TaskCodeTarget | null = null;
  if (config.workOn === "trigger_pr_head") {
    const type = getIntegrationProvider(inbox.provider).eventTypes[inbox.eventType];
    if (!type?.supportsWorkOnTriggerHead || !type.prepareCodeTarget)
      throw new RoutingRefusal("unsupported_work_on");
    const preparation = input.codeTargetPreparation;
    const effectiveUserId = principal.userId ?? revision.runAsUserId;
    if (!preparation || preparation.revisionId !== revision.id)
      throw new RoutingRefusal("code_target_preparation_stale");
    if ("error" in preparation.result) throw preparation.result.error;
    if ("refused" in preparation.result) throw new RoutingRefusal(preparation.result.refused);
    if (preparation.effectiveUserId !== effectiveUserId)
      throw new RoutingRefusal("code_target_preparation_stale");
    const prepared = preparation.result;
    const branch = normalizeBranchName(prepared.branch);
    const targetBaseBranch = normalizeBranchName(prepared.baseBranch);
    const target = taskCodeTargetSchema.safeParse({
      kind: "trigger_pr_head",
      repository: prepared.repository,
      branch: prepared.branch,
      initialHeadSha: prepared.headSha,
      baseBranch: prepared.baseBranch,
    });
    if (
      !branch.ok ||
      branch.value !== prepared.branch ||
      !targetBaseBranch.ok ||
      targetBaseBranch.value !== prepared.baseBranch ||
      !target.success
    )
      throw new RoutingRefusal("invalid_code_target");
    const checked = await type.prepareCodeTarget.revalidate(tx, {
      inbox,
      revision,
      effectiveUserId,
      prepared,
    });
    if ("refused" in checked) throw new RoutingRefusal(checked.refused);
    codeTarget = target.data;
  }

  await authorizeStagedRoutingSource(tx, {
    inbox,
    projectId: revision.projectId,
    machineUserId: revision.runAsUserId,
  });
  if (input.selectionActor) {
    const selector = await authorizeRoutingActor(
      tx,
      withEffectiveActor(inbox, input.selectionActor),
      revision.projectId,
      revision.runAsUserId,
      input.selectionWitness ?? null,
    );
    if ("refused" in selector) throw new RoutingRefusal(selector.refused);
  }
  if (config.dedupeKeyTemplate !== null && !intent.dedupeKey?.trim())
    throw new RoutingRefusal("empty_dedupe_key");
  const channelDestinations = resolveTaskChannelDestinations(tx, input.channelDestinations);
  const sourceContext = {
    inbox,
    delivery,
    witness: input.witness,
    selectionActor: input.selectionActor,
    selectionWitness: input.selectionWitness,
  };
  await authorizeResolvedRoutingSource(
    tx,
    sourceContext,
    { projectId: revision.projectId, createdBy: revision.runAsUserId },
    channelDestinations,
  );
  if (!(await lockOriginalSubject(tx, inbox, delivery, revision.projectId))) {
    await settleRoutingDelivery(tx, delivery, "ignored", "tombstoned");
    return null;
  }
  const id = input.reservedTaskId ?? ulid();
  const createdBy = principal.userId ?? revision.runAsUserId;
  const roleConfigs = await resolveWorkflowRoleConfigs(
    tx,
    workflow,
    config.workerAgentOverrides,
    config.coordinatorAgentOverride,
  );
  const initiatorRuntime =
    revision.runtimeRouting === "initiator"
      ? await selectInitiatorRuntime(tx, {
          accountId: inbox.accountId,
          userId: createdBy,
          roleConfigs,
        })
      : null;
  if (revision.runtimeRouting === "initiator" && initiatorRuntime === null)
    throw new RoutingRefusal("initiator_runtime_unavailable");
  const runtimeId = initiatorRuntime?.id ?? revision.runtimeId;
  const preparedRuntimes = materializationRuntimes.get(tx);
  if (preparedRuntimes && initiatorRuntime && !preparedRuntimes.has(initiatorRuntime.id))
    throw new RoutingRetry("materialization_runtime_changed");
  const runtime = await lockRuntimeForRouting(tx, {
    runtimeId,
    lockedRuntime: preparedRuntimes
      ? runtimeId
        ? (preparedRuntimes.get(runtimeId) ?? null)
        : null
      : undefined,
    projectId: revision.projectId,
    accountId: inbox.accountId,
    actorUserId: null,
    creatorUserId: createdBy,
  });
  if (runtime.kind === "blocked") throw new RoutingRefusal(runtime.reason);
  const assessment = assessRuntimeDispatchability({ runtime: runtime.runtime, roleConfigs });
  if (assessment.kind === "blocked") throw new RoutingRefusal(assessment.reason);
  const policy = deriveExecutionPolicy({
    mode: "loop",
    workflowKind: revision.workflowKind,
    product: config.product,
    planApproval: config.requirePlanApproval,
  });
  const remote = remoteRoutingEvidence(inbox);
  const destination = remote && frozenForgeDestination(remote, revision.projectId);
  if (remote && (!destination || remote.routing.createProjectId !== revision.projectId))
    throw new RoutingRefusal("destination_access_revoked");
  const requiresRepository = policy.deliveryCode === "required" || codeTarget !== null;
  const remoteId = destination && requiresRepository ? destination.anchor.remoteId : undefined;
  const number = await allocateProjectOwnedSerial(tx, revision.projectId, "task");
  const { channel: originChannel } = deriveDeclaredTriggerChannel(inbox);
  const initialContext = getIntegrationProvider(inbox.provider).initialTaskContext?.(inbox);
  if (initialContext) {
    const text = `\n\n${initialContext}`;
    intent.content = {
      text: `${intent.content?.text ?? ""}${text}`,
      segments: [...(intent.content?.segments ?? []), { text, trusted: false }],
    };
  }
  const launchBase =
    codeTarget?.baseBranch ??
    (config.product === "code" ? (baseBranch ?? destination?.anchor.defaultBranch ?? null) : null);
  const edit = stagedRoutingSource(inbox)?.inbox;
  const forgeStart =
    remote && !inbox.actor.machine && !inbox.actor.isBot
      ? {
          deliveryId: delivery.id,
          ...(edit
            ? {
                edit: {
                  accessTarget: edit.accessTarget,
                  actor: edit.actor,
                  eventType: edit.eventType,
                },
              }
            : {}),
          runtimeId: runtime.runtime.id,
          actorId: createdBy,
          subscriptionId: candidate.subscriptionId,
          revisionId: revision.id,
          subjectRevision: inbox.subjectRevision ?? null,
          baseBranch: launchBase,
        }
      : undefined;
  await createTaskWithLifecycle(tx, {
    task: {
      id,
      projectId: revision.projectId,
      number,
      slug: slugFromBrief(intent.title?.text ?? "", slugFromBrief(intent.brief?.text ?? "")),
      kind: revision.workflowKind,
      origin: "ui",
      source: getIntegrationProvider(inbox.provider).source,
      workflowId: workflow.id,
      runtimeId: runtime.runtime.id,
      autoStartRequestedAt: remote && !forgeStart ? null : new Date(),
      labelId: revision.labelId,
      title: intent.title?.text ?? "",
      brief: intent.brief?.text ?? "",
      content: intent.content?.text ?? "",
      integrationOriginChannelKey: originChannel ? channelLogicalKey(originChannel) : null,
      automaticResultChannelKey:
        originChannel &&
        getIntegrationProvider(originChannel.provider).channelKinds?.[originChannel.kind]
          ?.automaticResultDelivery === "origin"
          ? channelLogicalKey(originChannel)
          : null,
      integrationProvenance: {
        ...(forgeStart ? { forgeStart } : {}),
        title: intent.title?.segments ?? [],
        brief: intent.brief?.segments ?? [],
        content: intent.content?.segments ?? [],
      },
      requirePlanApproval: policy.planApproval,
      deliveryCode: policy.deliveryCode,
      resultRequirement: policy.resultRequirement,
      executionPolicy: policy,
      ...(remoteId ? { remoteId } : {}),
      baseBranch: launchBase,
      codeTarget,
      validationEffort: config.validationEffort,
      runDevServer: config.runDevServer,
      coordinatorAgentOverride: config.coordinatorAgentOverride,
      workerAgentOverrides: config.workerAgentOverrides,
      createdBy,
      loopRevisionId: revision.id,
      inboxDeliveryId: delivery.id,
      integrationDedupeKey: intent.dedupeKey ? businessDedupeKey(inbox, intent.dedupeKey) : null,
    },
    commandId: delivery.receiptId ?? delivery.id,
    ingress: "integration",
    receipt: { scope: "provider", scopeId: `loop:${revision.loopId}` },
    beforeLifecycleEvent: async (ownerTx, task) => {
      await claimWakeBotDelivery(ownerTx, task.id, inbox, delivery, revision.projectId, createdBy);
      const sourceAuthorization = await resolveRoutingSourceAuthorization(
        ownerTx,
        sourceContext,
        task,
      );
      const { reason } = deriveDeclaredTriggerChannel(inbox);
      if (reason)
        delivery.routingTrace = [...delivery.routingTrace.slice(-63), { step: "channel", reason }];
      for (const destination of channelDestinations) {
        const attached = await attachTaskChannel(
          ownerTx,
          createTaskChannelAttachmentProof(ownerTx, {
            task,
            loopRevisionId: revision.id,
            inbox,
            authorization: { proof: sourceAuthorization, deliveryId: delivery.id },
            destination,
          }),
          { side: false },
        );
        if (attached.reason)
          delivery.routingTrace = [
            ...delivery.routingTrace.slice(-63),
            { step: "channel", reason: attached.reason },
          ];
      }
      const originChannels = await ownerTx
        .select({ id: taskChannels.id })
        .from(taskChannels)
        .where(
          and(
            eq(taskChannels.taskId, task.id),
            eq(taskChannels.logicalKey, task.integrationOriginChannelKey ?? ""),
          ),
        );
      await recordChannelInputStatus(
        ownerTx,
        task.id,
        delivery.id,
        originChannels.map((channel) => channel.id),
      );
      for (const key of keys) {
        // Adapter materialization hooks install bounded group continuations under these locks.
        if (key.scope === "decision-group") continue;
        const dedupe = key.scope === `loop:${revision.loopId}`;
        const repeat = dedupe || key.scope === `dedupe:loop:${revision.loopId}`;
        if (!repeat) {
          const [existing] = await ownerTx
            .select({ taskId: taskSubscriptions.taskId })
            .from(taskSubscriptions)
            .where(
              and(
                eq(taskSubscriptions.keyScope, key.scope),
                eq(taskSubscriptions.key, key.key),
                eq(taskSubscriptions.purpose, "continuation"),
                inArray(taskSubscriptions.status, ["open", "reopenable", "pending_root"]),
              ),
            )
            .limit(1);
          if (existing) {
            if (existing.taskId !== task.id) throw new RoutingHolderHandoff([]);
            continue;
          }
        }
        await ownerTx.insert(taskSubscriptions).values({
          accountId: inbox.accountId,
          projectId: task.projectId,
          taskId: task.id,
          projectSubscriptionId: candidate.subscriptionId,
          loopId: revision.loopId,
          loopRevisionId: revision.id,
          triggerProvider: config.trigger.provider,
          triggerConnectionKey: config.trigger.connectionKey,
          triggerEventTypes: config.trigger.eventTypes,
          purpose: dedupe ? "dedupe" : "continuation",
          followupRow: repeat ? "repeats" : "replies",
          keyScope: key.scope,
          key: key.key,
          acceptance: { eventTypes: config.trigger.eventTypes },
        });
      }
      await handoffOriginalSubject(ownerTx, inbox, {
        originalUserId: principal.userId,
        taskId: task.id,
        materialized: true,
        delivery,
        revisionId: revision.id,
      });
      const documents = await attachRoutingHumanDocumentRefs(ownerTx, {
        inbox,
        delivery,
        mode: "message",
        sourceChannelIds: originChannels.map((channel) => channel.id),
        taskId: task.id,
        userId: principal.userId,
      });
      input.documentAttachments.push(documents.attachments);
      if (documents.note) {
        const text = `\n\n${documents.note}`;
        intent.content = {
          text: `${intent.content?.text ?? ""}${text}`,
          segments: [...(intent.content?.segments ?? []), { text, trusted: true }],
        };
        // oxlint-disable-next-line unc/no-owner-write-outside-task-boundary -- Initial document text is finalized before attachment linking and the creation lifecycle event.
        await ownerTx
          .update(tasks)
          .set({
            content: intent.content.text,
            integrationProvenance: {
              ...(forgeStart ? { forgeStart } : {}),
              title: intent.title?.segments ?? [],
              brief: intent.brief?.segments ?? [],
              content: intent.content.segments,
            },
          })
          .where(eq(tasks.id, task.id));
      }
      await linkDeliveryAttachments(ownerTx, delivery.id, { taskId: task.id });
      for (const hook of getMaterializationHooks())
        await hook(ownerTx, { task, inbox, delivery, revision: config });
    },
  }).catch((error: Error) => {
    if (error instanceof TaskRepositoryUnavailable) throw new RoutingRefusal("invalid_code_target");
    throw error;
  });
  await settleRoutingDelivery(tx, delivery, "created", null, {
    taskId: id,
    appliedRevision: inbox.subjectRevision,
    canonicalDeliveryId: inbox.subjectKey ? delivery.id : null,
    destinationProjectId: revision.projectId,
    selectedSubscriptionId: candidate.subscriptionId,
    selectedLoopId: candidate.loopId,
    selectedRevisionId: revision.id,
    subscriptionSnapshot: config.trigger,
    renderedIntent: intent,
    routingTrace: delivery.routingTrace,
  });
  return id;
}
