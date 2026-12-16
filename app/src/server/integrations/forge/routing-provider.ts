import { createForgeChannelRead } from "./channel-read";
import { decideDeliveredCi, prepareDeliveredCiReview } from "./ci-settle";
import { applicableForgeAutomation, currentForgeConnection } from "./automation";
import { forgeMutationStaging } from "./mutation-staging";
import { forgeFrozenAuthoritySchema } from "./contracts";
import { resolveForgeInputRecipient } from "./input-recipient";
import { registerGitProviderHooks } from "@/server/git/ci-observation";
import { onCiObserved } from "./ci-demand";
import { freezeForgeConnection, revalidateForgeConnection } from "./authority";
import { forgeConnectionKey } from "./contracts";
import { RoutingRetry } from "../routing/settlement";
import { createForgeRoutingRuntimeClient } from "./runtime-client";
import { remoteRoutingEvidence, checkFrozenForgeDestination } from "./remote-routing";
import { createForgeOutbound } from "./outbox-handlers";
import { createForgeChannelKinds } from "./channel-kinds";
import { createForgePrivateAccess } from "./private-access";
import { and, eq, inArray } from "drizzle-orm";
import { projects, tasks } from "@/server/db/schema";
import { evaluateRoutingDecision } from "../routing/decision";
import { senderLinkUnavailableReason } from "../routing/sender-linking";
import { formatConditionFailure } from "../routing/template-language/conditions";
import { readSubject } from "../routing/mutations";
import type { ForgeNormalizationContext } from "./normalize";
import type { AppDb } from "@/server/db/client";
import {
  registerAuthorityKind,
  registerIntegrationProvider,
  listIntegrationProviders,
  type IntegrationProvider,
  type ChannelOutboundSpec,
  type ChannelKindSpec,
  type NormalizedOccurrence,
} from "../routing/registry";
import { createForgeRepositoryAuthority, eligibleForgeProjects } from "./authority";
import { forgePayloadSchema, type ForgeProvider } from "./contracts";
import type { ForgeRoutingClientFactory } from "./client";
import { createForgeEventTypes, deriveForgeTriggerChannel } from "./routing-types";
import { createForgeOccurrenceEnricher } from "./enrich";
import {
  resolveForgeSender,
  createForgePermissionWitness,
  revalidateForgePermission,
  armForgeIdentityPending,
  inboxForgeRoutingAuthority,
} from "./sender";
import { forgeSenderLinkingAvailable } from "./sender-linking";
import { applyForgeStateFact, runForgeStateFactPostCommit } from "./state-facts";
import {
  FORGE_SEED_CATALOG_VERSION,
  createForgeSeedLoops,
  createForgeSeedTargetLister,
} from "./loop-seeds";
import { resolveForgeProjectDesignation } from "./project-designation";

export interface ForgeRoutingComposition {
  clientFactory: ForgeRoutingClientFactory;
  channelKinds: Record<string, ChannelKindSpec>;
  identityPrompt: ChannelOutboundSpec;
}
/** I/O-free composition; registration and ingress cutover are separate boot-time decisions. */
export function createForgeRoutingProvider(
  provider: ForgeProvider,
  deps: ForgeRoutingComposition = defaultForgeRoutingComposition(provider),
): IntegrationProvider {
  const eventTypes = createForgeEventTypes(provider, deps.clientFactory);
  return {
    id: provider,
    source: provider,
    label: provider === "github" ? "GitHub" : "GitLab",
    resolveInputRecipient: resolveForgeInputRecipient,
    isAddressedOccurrence(inbox) {
      if (inbox.actor.machine) return false;
      return (
        Boolean(inbox.envelope.command) ||
        (inbox.eventType === `${provider}.issue.updated` &&
          (inbox.envelope.subject.action === "labeled" ||
            inbox.envelope.subject.action === "open") &&
          inbox.envelope.subject.label === "unc")
      );
    },
    eventTypes,
    channelKinds: deps.channelKinds,
    connectionUser: deps.identityPrompt,
    async resolvePublicationFence(db, { project, connection }) {
      if (!project.repoUrl || !project.forgeRepoId || project.gitProvider !== provider) return null;
      const url = new URL(project.repoUrl);
      const frozen = await freezeForgeConnection(db, {
        accountId: project.accountId,
        projectId: project.id,
        provider,
        repository: {
          host: url.host,
          id: project.forgeRepoId,
          url: project.repoUrl,
          fullPath: url.pathname
            .replace(/^\//, "")
            .replace(/\/+$/, "")
            .replace(/\.git$/i, ""),
        },
        config: connection.integrationId
          ? { via: "installation", integrationId: connection.integrationId }
          : { via: "pat", projectId: project.id },
      });
      if (!frozen) return null;

      return {
        accountId: project.accountId,
        connectionKey: forgeConnectionKey(provider, frozen.config),
        async fence(tx) {
          if (!(await revalidateForgeConnection(tx, frozen, project.id)))
            throw new RoutingRetry("connection_changed");
        },
      };
    },
    mutationStaging: forgeMutationStaging,
    passiveContextOriginalEventType(inbox) {
      if (inbox.eventClass !== "input_mutation") return null;
      const payload = forgePayloadSchema.safeParse(inbox.payload);
      if (!payload.success || payload.data.kind !== "comment") return null;
      return `${provider}.${payload.data.source === "review" ? "review.submitted" : "comment.created"}`;
    },
    async senderLinkingUnavailable(db, inbox) {
      const authority = inboxForgeRoutingAuthority(inbox);
      return (
        authority !== null &&
        !(await forgeSenderLinkingAvailable(db, {
          accountId: authority.accountId,
          provider: authority.provider,
          host: authority.repository.host,
        }))
      );
    },
    async routingAvailability(tx, { inbox, delivery, prepared, senderLinkingUnavailable }) {
      const remote = remoteRoutingEvidence(inbox);
      if (remote) {
        const owner = remote.routing.owner;
        if (remote.routing.ownerRefusal) return null;
        for (const destination of remote.routing.destinations) {
          const projectId = destination.anchor.projectId;
          if (owner && owner.projectId !== projectId) continue;
          if (!("refused" in (await checkFrozenForgeDestination(tx, remote, { projectId }))))
            return null;
        }
        return "forge_automation_not_configured";
      }
      const frozen = forgeFrozenAuthoritySchema.safeParse(inbox.accessTarget.frozen);
      if (!frozen.success) return null;
      const eligible = await eligibleForgeProjects(tx, frozen.data, false);
      const configured = async (id: string) => {
        const current = await currentForgeConnection(tx, id);
        return Boolean(
          current &&
          applicableForgeAutomation(current.project.forgeAutomation, current) &&
          current.host === frozen.data.repository.host &&
          current.repositoryId === frozen.data.repository.id &&
          current.connectionKey === inbox.connectionKey,
        );
      };
      if (inbox.eventClass === "input_mutation" && inbox.subjectKey) {
        const subject = await readSubject(tx, inbox);
        if (subject?.taskId) {
          const [owner] = await tx
            .select({ projectId: tasks.projectId })
            .from(tasks)
            .where(eq(tasks.id, subject.taskId));
          return owner && eligible.includes(owner.projectId) && (await configured(owner.projectId))
            ? null
            : "forge_automation_not_configured";
        }
        if (delivery.routingTrace.some((entry) => entry.step === "project_selection"))
          return "forge_automation_not_configured";
        // Only the selected project authorizes ownerless staging, never another
        // eligible project. The staging transaction repeats this check under locks.
        if (delivery.createProjectId)
          return eligible.includes(delivery.createProjectId) &&
            (await configured(delivery.createProjectId))
            ? null
            : "forge_automation_not_configured";
      }
      if (!eligible.length) return null;
      if (prepared && (inbox.eventClass === "fresh" || inbox.eventClass === "state_fact")) {
        // Shared planning selects claims and mixed create/follow-up priority before
        // destination preflight checks activation. Unselected candidates cannot veto it.
        const plan = await evaluateRoutingDecision(tx, delivery, inbox, {
          beforeIdentity: true,
          senderLinkingUnavailable,
        });
        if (plan.reason === "forge_automation_not_configured") return plan.reason;
        const catalogMiss =
          plan.decision === "ignored" &&
          !plan.candidate &&
          !plan.targetTaskId &&
          ([
            "no_loop",
            "no_match",
            "no_create_project",
            "loop_disabled",
            senderLinkUnavailableReason,
          ].includes(plan.reason ?? "") ||
            plan.conditionResults.some(
              (result) => !result.matched && plan.reason === formatConditionFailure(result),
            ));
        if (catalogMiss) {
          // A catalog miss has no destination preflight. The canonical subject owner
          // precedes the frozen create/default selection, never unrelated candidates.
          const subject = inbox.subjectKey ? await readSubject(tx, inbox) : null;
          const [owner] = subject?.taskId
            ? await tx
                .select({ projectId: tasks.projectId })
                .from(tasks)
                .where(eq(tasks.id, subject.taskId))
            : [];
          const projectId = owner?.projectId ?? delivery.createProjectId;
          if (projectId && eligible.includes(projectId) && !(await configured(projectId)))
            return "forge_automation_not_configured";
        }
        return null;
      }
      // Preparation may discover an owner; an eligible project's activation permits
      // that read-only work, not delivery to any other project.
      for (const id of eligible) if (await configured(id)) return null;
      return "forge_automation_not_configured";
    },
    prepareOwnerInput: prepareDeliveredCiReview,
    onOwnerInput: decideDeliveredCi,
    supportsPendingIdentity: true,
    resolveSender: resolveForgeSender,
    permissionWitness: createForgePermissionWitness(deps.clientFactory),
    revalidatePermission: revalidateForgePermission,
    armIdentityPending: armForgeIdentityPending,
    deriveTriggerChannel: deriveForgeTriggerChannel,
    enrichOccurrence: createForgeOccurrenceEnricher(deps.clientFactory),
    validatePreparedOccurrence(inbox) {
      const payload = forgePayloadSchema.safeParse(inbox.payload);
      if (!payload.success) return { refused: "invalid_forge_payload" };
      return "routingRefusal" in payload.data && payload.data.routingRefusal
        ? { refused: payload.data.routingRefusal }
        : { ok: true };
    },
    applyStateFact: applyForgeStateFact,
    runStateFactPostCommit: runForgeStateFactPostCommit,
    seedCatalogVersion: FORGE_SEED_CATALOG_VERSION,
    seedLoops: createForgeSeedLoops(provider),
    listSeedTargets: createForgeSeedTargetLister(provider),
  };
}
export function registerForgeRoutingProvider(
  provider: ForgeProvider,
  deps: ForgeRoutingComposition = defaultForgeRoutingComposition(provider),
): void {
  registerGitProviderHooks(provider, { onCiObserved });
  if (listIntegrationProviders().some((entry) => entry.id === provider)) return;
  registerAuthorityKind(createForgeRepositoryAuthority(provider));
  registerIntegrationProvider(createForgeRoutingProvider(provider, deps));
}
/** Resolve commands before BEGIN; invalid/ambiguous designations survive admission and never fall back. */
export async function prepareForgeProjectDesignations(
  db: AppDb,
  occurrences: NormalizedOccurrence[],
): Promise<NormalizedOccurrence[]> {
  return Promise.all(
    occurrences.map(async (occurrence) => {
      const payload = forgePayloadSchema.parse(occurrence.payload);
      const projectSlug = "command" in payload ? payload.command?.projectSlug : undefined;
      if (!projectSlug || (occurrence.provider !== "github" && occurrence.provider !== "gitlab"))
        return occurrence;
      return {
        ...occurrence,
        ...(await resolveForgeProjectDesignation(db, {
          accountId: occurrence.accountId,
          provider: occurrence.provider,
          connectionKey: occurrence.connectionKey,
          repository: payload.repository,
          projectSlug,
        })),
      };
    }),
  );
}

/** Local reads only; normalize remains pure and cannot discover ungranted project names. */
export async function prepareForgeNormalizationContext(
  db: AppDb,
  context: ForgeNormalizationContext,
): Promise<ForgeNormalizationContext> {
  if ("mode" in context.authority) return context;
  const ids = await eligibleForgeProjects(db, context.authority);
  const rows = ids.length
    ? await db
        .select({ slug: projects.slug })
        .from(projects)
        .where(and(eq(projects.accountId, context.authority.accountId), inArray(projects.id, ids)))
    : [];
  return { ...context, projectSlugs: rows.map((project) => project.slug) };
}

/** A forwarding async boundary adapts the pinned synchronous runtime factory for inbound hooks. */
export const defaultForgeRoutingClientFactory: ForgeRoutingClientFactory = (db, frozen, options) =>
  createForgeRoutingRuntimeClient(db, frozen, options);

export function defaultForgeRoutingComposition(provider: ForgeProvider): ForgeRoutingComposition {
  const { outbound, identityPrompt } = createForgeOutbound(provider);
  return {
    clientFactory: defaultForgeRoutingClientFactory,
    channelKinds: createForgeChannelKinds(
      provider,
      outbound,
      createForgePrivateAccess(defaultForgeRoutingClientFactory),
      createForgeChannelRead(),
    ),
    identityPrompt,
  };
}
