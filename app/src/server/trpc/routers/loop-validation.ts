import {
  lockRuntimeForRouting,
  assessRuntimeDispatchabilityFor,
} from "@/server/engine/runtime-dispatchability";
import { and, eq, isNull, sql } from "drizzle-orm";
import { normalizeBranchTemplate } from "@/server/integrations/routing/template-language/structured";
import { TRPCError } from "@trpc/server";
import type { PayloadSchema, LoopRevisionConfig } from "@/server/db/json-types";
import {
  projectRoutingKeys,
  projectSubscriptions,
  projectLoops,
  projects,
  taskLabels,
} from "@/server/db/schema";
import { lockWorkflowForKind, resolveTaskKindForWorkflow } from "@/server/engine/workflow-kind";
import { isEligibleUncUser } from "@/server/integrations/routing/eligibility";
import {
  getAuthorityKind,
  getIntegrationProvider,
  scopedKey,
  type EventTypeSpec,
  loopEventTypes,
  supportsLoopRoutingKey,
  type RoutingSubscription,
} from "@/server/integrations/routing/registry";
import {
  eventEnvelopeSchemaForType,
  validateTemplate,
  TASK_SNAPSHOT_SCHEMA,
} from "@/server/integrations/routing/template-language/schema";
import { validateConditions } from "@/server/integrations/routing/template-language/conditions";
import { parsePlaceholders } from "@/server/integrations/routing/template-language/placeholders";
import type { Tx } from "@/server/task-state/tx";
import type { LoopDefinition } from "./loop-input";

export function invalid(message: string): never {
  throw new TRPCError({ code: "BAD_REQUEST", message });
}
function runAsIneligibleMessage(userId: string, projectId: string): string {
  return `Run-as user ${userId} is not a member of the organization that owns project ${projectId}`;
}
export function eventType(provider: string, type: string) {
  const spec = loopEventTypes(provider).find((event) => event.type === type);
  if (!spec) invalid("Unknown event type");
  if (spec.eventClass === "provider_state_fact")
    invalid("Provider state facts cannot trigger loops");
  return spec;
}
function checkLoop(
  loop: string,
  payload: PayloadSchema,
  event: PayloadSchema,
  singleLine = false,
  allowTask = false,
): void {
  const paths = validateTemplate(
    loop,
    { event, payload, ...(allowTask ? { task: TASK_SNAPSHOT_SCHEMA } : {}) },
    { singleLine },
  );
  if (paths.length) invalid(`Unknown loop paths: ${paths.join(", ")}`);
}

/** A message made only of placeholders that can all be empty would deliver nothing. */
function checkMessageContent(
  message: string,
  type: Pick<EventTypeSpec, "contentPaths" | "absentEnvelopeFields">,
): void {
  const parts = parsePlaceholders(message);
  if (parts.some((part) => part.kind === "literal" && part.text.trim())) return;
  const content = [
    ...(type.absentEnvelopeFields?.includes("text") ? [] : ["event.text"]),
    ...(type.contentPaths ?? []),
  ];
  if (parts.some((part) => part.kind === "placeholder" && content.includes(part.path))) return;
  invalid(
    `Follow-up message can be empty: add text${content.length ? ` or one of ${content.map((path) => `{${path}}`).join(", ")}` : ""}`,
  );
}

function checkReplies(
  message: string,
  providerId: string,
  types: EventTypeSpec[],
  channels: ({ provider: string; kind: string } | { triggerOrigin: true; result: boolean })[] = [],
  requireContent = false,
): void {
  const schemas: {
    payload: PayloadSchema;
    event: PayloadSchema;
    type: Pick<EventTypeSpec, "contentPaths" | "absentEnvelopeFields">;
  }[] = [];
  const kinds = [...channels, ...types.flatMap((type) => type.triggerChannelKinds ?? [])];
  for (const channel of kinds) {
    if (!("provider" in channel)) continue;
    const provider = getIntegrationProvider(channel.provider);
    const kind = provider.channelKinds?.[channel.kind];
    if (!kind) invalid("Unknown channel kind");
    if (!kind.replyEventTypes.length) continue;
    for (const eventType of kind.replyEventTypes) {
      const replyType = provider.eventTypes[eventType];
      schemas.push({
        payload: kind.followUpPayloadSchema ??
          replyType?.followUpPayloadSchema ?? { type: "object" },
        event: eventEnvelopeSchemaForType(replyType ?? {}),
        type: replyType ?? {},
      });
    }
  }
  if (
    getIntegrationProvider(providerId).deriveTriggerChannel &&
    types.some((type) => !type.triggerChannelKinds?.length)
  )
    schemas.push({
      payload: { type: "object" },
      event: eventEnvelopeSchemaForType({}),
      type: {},
    });
  if (!schemas.length)
    schemas.push({
      payload: { type: "object" },
      event: eventEnvelopeSchemaForType({}),
      type: {},
    });
  for (const schema of schemas) {
    checkLoop(message, schema.payload, schema.event, false, true);
    if (requireContent) checkMessageContent(message, schema.type);
  }
}

/** Called with the loop head and its subscription locked, before publishing a revision. */
export async function validateRevision(
  tx: Tx,
  input: LoopDefinition,
  subscription: RoutingSubscription,
  stage: "create" | "publish",
  routing: { actorUserId: string | null; seed?: boolean },
) {
  const types = input.trigger.eventTypes.map((type) => eventType(input.trigger.provider, type));
  const first = types[0];
  if (!first) invalid("At least one event type is required");
  if (types.some((type) => type.authorityKind !== first.authorityKind))
    invalid("Event types must share one authority kind");
  if (
    types.some((type) => type.payloadSchemaFromSample) &&
    input.trigger.samplePayload === undefined
  )
    invalid("samplePayload is required");
  if (input.trigger.routingKey && types.some((type) => !supportsLoopRoutingKey(type)))
    invalid("Routing key is not supported by the selected event types");
  const filter = first.filterSchema.parse(input.trigger.filter);
  for (const type of types) type.filterSchema.parse(filter);
  const draft = {
    ...subscription,
    ...input.trigger,
    filter,
    subtype: input.trigger.subtype ?? null,
    routingKey: input.trigger.routingKey ?? null,
    samplePayload: input.trigger.samplePayload ?? null,
  };
  const payloadSchemas: Record<string, PayloadSchema> = Object.fromEntries(
    types.map((type) => [type.type, type.payloadSchema(draft)]),
  );
  const kind = getAuthorityKind(first.authorityKind);
  const config = kind.configSchema.parse(input.trigger.authorityConfig);
  const validateAuthority = async (payload: PayloadSchema, type: EventTypeSpec) => {
    const authorityInput = {
      provider: input.trigger.provider,
      accountId: subscription.accountId,
      projectId: subscription.projectId,
      subscriptionId: subscription.id,
      config,
      placeholderContext: { event: eventEnvelopeSchemaForType(type), payload },
    };
    if (
      stage === "publish" &&
      JSON.stringify(config) !== JSON.stringify(subscription.authorityConfig)
    ) {
      const changed = await kind.validateSubscriptionConfig(tx, {
        ...authorityInput,
        stage: "config_change",
      });
      if ("refused" in changed) invalid(changed.refused);
    }
    const checked = await kind.validateSubscriptionConfig(tx, { ...authorityInput, stage });
    if ("refused" in checked) invalid(checked.refused);
    return checked;
  };
  const firstPayload = payloadSchemas[first.type];
  if (!firstPayload) invalid("Payload schema is missing");
  const authority = await validateAuthority(firstPayload, first);
  for (const type of types.slice(1)) {
    const payload = payloadSchemas[type.type];
    if (payload) await validateAuthority(payload, type);
  }
  await tx
    .select({ id: projects.id })
    .from(projects)
    .where(
      and(eq(projects.id, subscription.projectId), eq(projects.accountId, subscription.accountId)),
    )
    .for("share");
  const trigger = {
    provider: input.trigger.provider,
    connectionKey: authority.connectionKey,
    eventTypes: input.trigger.eventTypes,
    ...(input.trigger.subtype ? { subtype: input.trigger.subtype } : {}),
    filter,
    ...(input.trigger.routingKey ? { routingKey: input.trigger.routingKey } : {}),
    conditions: input.trigger.conditions,
    payloadSchemas,
  };
  for (const type of types) {
    const payload = payloadSchemas[type.type];
    if (payload)
      validateConditions(trigger.conditions, {
        event: eventEnvelopeSchemaForType(type),
        payload,
        ...(input.action === "follow_up" ? { task: TASK_SNAPSHOT_SCHEMA } : {}),
      });
  }
  const subscriptionFields = {
    provider: trigger.provider,
    eventTypes: trigger.eventTypes,
    subtype: input.trigger.subtype ?? null,
    filter,
    routingKey: input.trigger.routingKey ?? null,
    conditions: trigger.conditions,
    payloadSchemas,
    samplePayload: input.trigger.samplePayload ?? null,
    authorityKind: kind.kind,
    authorityConfig: authority.normalized,
    connectionKey: authority.connectionKey,
  };
  if (input.action === "follow_up") {
    if (types.some((type) => type.machineAuthenticated) && !input.runAsUserId)
      invalid("Machine follow-up loops require a Run-as user");
    if (
      input.runAsUserId &&
      !(await isEligibleUncUser(tx, {
        accountId: subscription.accountId,
        projectId: subscription.projectId,
        userId: input.runAsUserId,
      }))
    )
      invalid(runAsIneligibleMessage(input.runAsUserId, subscription.projectId));
    const setup = input.config;
    if (
      Object.keys(input.config.messages).length !== types.length ||
      Object.keys(input.config.messages).some((type) => !input.trigger.eventTypes.includes(type))
    )
      invalid("Follow-up messages must include exactly the accepted event types");
    for (const type of types) {
      if (!type.resolveFollowUpOwner) invalid("Event type cannot resolve a follow-up owner");
      if (!type.ownerResolvers?.some((resolver) => resolver.key === setup.ownerResolver))
        invalid("Owner resolver is unsupported by an accepted event type");
      const message = input.config.messages[type.type];
      const payload = type.followUpPayloadSchema ?? payloadSchemas[type.type];
      if (message === undefined || !payload) invalid("Follow-up message is missing");
      checkLoop(message, payload, eventEnvelopeSchemaForType(type), false, true);
      checkMessageContent(message, type);
    }
    checkReplies(
      input.config.channelReplies,
      input.trigger.provider,
      input.config.attachAsChannel ? types : [],
      [],
      input.config.channelReplies.trim() !== "",
    );
    const revisionConfig: LoopRevisionConfig = {
      ...input.config,
      action: "follow_up",
      trigger,
    };
    return {
      subscriptionFields,
      revisionFields: {
        workflowId: null,
        runtimeId: null,
        runAsUserId: input.runAsUserId ?? null,
        workflowKind: null,
        runtimeRouting: "runtime" as const,
        labelId: null,
        config: revisionConfig,
      },
    };
  }
  const workflow = await lockWorkflowForKind(tx, input.workflowId, "share");
  if (!workflow || workflow.projectId !== subscription.projectId)
    invalid(`Workflow ${input.workflowId} is not in this project`);
  if (workflow.deletedAt) invalid(`Workflow ${workflow.name} is archived`);
  const workflowKind = resolveTaskKindForWorkflow(workflow);
  if (workflowKind === "goal" || workflowKind === "manager")
    invalid("Loops require a regular or collab workflow");
  if (input.runtimeRouting === "runtime") {
    if (input.runtimeId === null && !routing.seed) invalid("no_runtime_bound");
    if (input.runtimeId !== null) {
      const locked = await lockRuntimeForRouting(tx, {
        runtimeId: input.runtimeId,
        projectId: subscription.projectId,
        accountId: subscription.accountId,
        actorUserId: routing.actorUserId,
        creatorUserId: input.runAsUserId,
      });
      if (locked.kind === "blocked") invalid(locked.reason);
      const assessment = await assessRuntimeDispatchabilityFor(tx, {
        projectId: subscription.projectId,
        runtimeId: input.runtimeId,
        workflowId: input.workflowId,
        workerAgentOverrides: input.config.workerAgentOverrides,
        coordinatorAgentOverride: input.config.coordinatorAgentOverride,
      });
      if (assessment.kind === "blocked") invalid(assessment.reason);
    }
  }
  if (
    !(await isEligibleUncUser(tx, {
      accountId: subscription.accountId,
      projectId: subscription.projectId,
      userId: input.runAsUserId,
    }))
  )
    invalid(runAsIneligibleMessage(input.runAsUserId, subscription.projectId));
  if (input.labelId) {
    const [label] = await tx
      .select()
      .from(taskLabels)
      .where(
        and(eq(taskLabels.id, input.labelId), eq(taskLabels.projectId, subscription.projectId)),
      )
      .limit(1)
      .for("share");
    if (!label) invalid("Label not in project");
  }
  const setup = input.config;
  const baseBranch = normalizeBranchTemplate(setup.baseBranch);
  if (!baseBranch.ok) invalid(baseBranch.reason);
  if (
    setup.workOn === "trigger_pr_head" &&
    types.some((type) => !type.supportsWorkOnTriggerHead || !type.prepareCodeTarget)
  )
    invalid("Trigger-head work is unsupported");
  if (setup.followups.repeats.enabled && !setup.dedupeKeyTemplate?.trim())
    invalid("Repeats require a dedupe key");
  for (const type of types) {
    const payload = payloadSchemas[type.type];
    if (!payload) invalid("Payload schema is missing");
    const eventSchema = eventEnvelopeSchemaForType(type);
    checkLoop(setup.title, payload, eventSchema, true);
    checkLoop(setup.baseBranch ?? "", payload, eventSchema, true);
    checkLoop(setup.dedupeKeyTemplate ?? "", payload, eventSchema, true);
    for (const text of [setup.brief, setup.content]) checkLoop(text, payload, eventSchema);
    checkLoop(setup.followups.repeats.message, payload, eventSchema, false, true);
    if (setup.followups.repeats.enabled) checkMessageContent(setup.followups.repeats.message, type);
  }
  if (setup.channels.filter((channel) => !("provider" in channel)).length > 1)
    invalid("Only one trigger origin policy is allowed");
  for (const channel of setup.channels) {
    if (!("provider" in channel)) continue;
    const kind = getIntegrationProvider(channel.provider).channelKinds?.[channel.kind];
    if (kind?.coordinateSchema) {
      const coordinates = kind.coordinateSchema.safeParse(channel.destination);
      if (!coordinates.success) invalid("Invalid channel coordinates");
      channel.destination = coordinates.data;
    }
    if (
      !kind?.connectionKey(channel.destination) ||
      (kind.replyEventTypes.length &&
        !kind.conversationKey(channel.destination) &&
        !kind.outbound?.rootRequired(channel.destination))
    )
      invalid("Invalid channel coordinates");
  }
  checkReplies(
    setup.followups.replies.message,
    input.trigger.provider,
    types,
    setup.channels,
    setup.followups.replies.enabled,
  );
  const revisionConfig: LoopRevisionConfig = {
    ...setup,
    baseBranch: baseBranch.value,
    action: "create",
    trigger,
  };
  return {
    subscriptionFields,
    revisionFields: {
      workflowId: workflow.id,
      runtimeId: input.runtimeRouting === "runtime" ? input.runtimeId : null,
      runAsUserId: input.runAsUserId,
      workflowKind,
      runtimeRouting: input.runtimeRouting,
      labelId: input.labelId ?? null,
      config: revisionConfig,
    },
  };
}

function routingIdentity(row: RoutingSubscription) {
  return row.routingKey
    ? {
        accountId: row.accountId,
        provider: row.provider,
        connectionKey: row.connectionKey,
        routingKey: row.routingKey,
        projectId: row.projectId,
      }
    : null;
}
/** Semantic refcounts are recomputed under an absent-row-safe, globally ordered key lock. */
export async function updateRoutingKeyOwners(tx: Tx, rows: RoutingSubscription[]): Promise<void> {
  const identities = new Map(
    rows.flatMap((row) => {
      const identity = routingIdentity(row);
      return identity
        ? [
            [scopedKey(identity, "routing-key", identity.routingKey), identity] satisfies [
              string,
              typeof identity,
            ],
          ]
        : [];
    }),
  );
  for (const key of [...identities.keys()].sort())
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
  for (const identity of identities.values()) {
    const where = and(
      eq(projectRoutingKeys.accountId, identity.accountId),
      eq(projectRoutingKeys.provider, identity.provider),
      eq(projectRoutingKeys.connectionKey, identity.connectionKey),
      eq(projectRoutingKeys.routingKey, identity.routingKey),
    );
    const [owner] = await tx.select().from(projectRoutingKeys).where(where).limit(1);
    const references = await tx
      .select({ projectId: projectSubscriptions.projectId })
      .from(projectSubscriptions)
      .innerJoin(projectLoops, eq(projectLoops.id, projectSubscriptions.loopId))
      .where(
        and(
          eq(projectSubscriptions.accountId, identity.accountId),
          eq(projectSubscriptions.provider, identity.provider),
          eq(projectSubscriptions.connectionKey, identity.connectionKey),
          eq(projectSubscriptions.routingKey, identity.routingKey),
          isNull(projectLoops.deletedAt),
        ),
      );
    if (
      new Set(references.map((reference) => reference.projectId)).size > 1 ||
      (references.length && owner && owner.projectId !== references[0]?.projectId)
    )
      invalid("Routing key belongs to another project");
    if (!references.length) await tx.delete(projectRoutingKeys).where(where);
    else if (!owner) await tx.insert(projectRoutingKeys).values(identity);
  }
}
