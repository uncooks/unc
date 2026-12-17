import type { ExternalFailureReport, ExternalSuccess } from "@/server/external-failure";
import type { RoutingAuthorityFence } from "./access-fence";
import { declareTaskEntitySources } from "@/server/task-state/entity-source-declarations";
import type { RoutingTitleProposal } from "./task-title";
import { ensureRoutingProviders } from "./providers";
import type {
  CapabilityReviewAuthority,
  CapabilityChannelOperations,
} from "./capability-preparation";
import type { ProviderDispatchLease } from "@/server/db/provider-dispatch-lease";
import type { ProviderAttemptOptions } from "../provider-registry";
import type { SQL } from "drizzle-orm";
import type { z } from "zod";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import type { AppDbOrTx } from "@/server/runtime/session-authority";
import type {
  ChannelSpec,
  ConnectionUserAuthorization,
  FullGitSha,
  IntegrationAccessTarget,
  IntegrationActor,
  IntegrationAttachmentDescriptor,
  IntegrationCapabilityTarget,
  IntegrationScopedKey,
  NormalizedEnvelope,
  PayloadSchema,
  SourceRepositoryIdentity,
  LoopRevisionConfig,
  OutboxDestinationSnapshot,
  OutboxOpType,
  OutboxOpPayload,
  OutboxReceipt,
} from "@/server/db/json-types";
import type {
  IntegrationDecision,
  IntegrationEventClass,
  TaskSource,
  IntegrationProvider as InstallationProvider,
  integrationInbox,
  integrationInboxDeliveries,
  projectSubscriptions,
  projectLoopRevisions,
  tasks,
  taskChannels,
  integrationOutbox,
} from "@/server/db/schema";
import type { Tx } from "@/server/task-state/tx";
import { channelLogicalKey } from "./channel-identity";

export { fullGitShaSchema } from "@/server/db/json-types";
export type { FullGitSha, PayloadSchema } from "@/server/db/json-types";
export type AttachmentDescriptor = IntegrationAttachmentDescriptor;
export type InboxOccurrence = Omit<typeof integrationInbox.$inferSelect, "taskId"> & {
  /** Worker-prepared parent provenance; never transport authority. */
  parentRootMarker?: string;
  ownRootEcho?: boolean;
  /** Read-only evaluator recursion guard; never persisted. */
  activeWakeBotRouting?: boolean;
  /** Selected destination hint; the listing and sponsor are revalidated under authority locks. */
  wakeBotDestinationSponsor?: { projectId: string; userId: string };
  /** Loaded from canonical delivery FKs, not provider data or prepared content. */
  wakeBotAuthority?: {
    entityId: string | null;
    sponsorUserId: string | null;
    projectId: string | null;
    deliveryId: string;
  };
};
export type InboxDelivery = typeof integrationInboxDeliveries.$inferSelect;
export type RoutingTask = typeof tasks.$inferSelect;
export type RoutingSubscription = typeof projectSubscriptions.$inferSelect;

export interface ConnectionIdentity {
  accountId: string;
  provider: string;
  connectionKey: string;
}

/** Unambiguous, project-independent namespace for adapter-defined local keys. */
export function scopedKey(identity: ConnectionIdentity, purpose: string, key: string): string {
  return JSON.stringify([
    identity.accountId,
    identity.provider,
    identity.connectionKey,
    purpose,
    key,
  ]);
}

/** Project rows already fenced by a batched HTTP admission. Never derived from payload data. */
export interface AdmissionProjectFence {
  readonly targetOnly?: string;
  assertHeld(tx: Tx | AppDb, ids: readonly string[]): void;
}

export interface NormalizedOccurrence extends ConnectionIdentity {
  occurrenceId: string;
  payloadHash: string;
  eventClass: IntegrationEventClass;
  envelope: NormalizedEnvelope;
  payload: JsonValue;
  receivedAt: Date;
  routingKeys: IntegrationScopedKey[];
  subjectKey?: string;
  conversationKey?: string;
  parentSubjectKey?: string;
  subjectRevision?: string;
  isDelete?: boolean;
  reopenAuthority?: boolean;
  capabilityTarget?: IntegrationCapabilityTarget;
  explicitTarget?: { taskId: string };
  /** Adapter-resolved project designation; admission revalidates its authority. */
  explicitProject?:
    | { status: "valid"; projectId: string }
    | { status: "invalid" | "ambiguous"; slug: string };
  attachments?: AttachmentDescriptor[];
  targetSubscriptionId?: string;
  /** Verified adapter evidence, not copied to the persisted payload. */
  authorityEvidence?: JsonValue;
}

export interface AuthorityRefusal {
  refused: string;
}
export type AuthorityCheck = { ok: true } | AuthorityRefusal;
export type AuthorityAdmission = { frozen: JsonValue } | AuthorityRefusal;
export type DestinationAuthorityCheck =
  | { ok: true; refreshedFrozen?: JsonValue }
  | AuthorityRefusal;
export interface PlaceholderContext {
  payload: PayloadSchema;
  event: PayloadSchema;
}
export interface SubscriptionAuthorityConfigInput {
  provider: string;
  accountId: string;
  projectId: string;
  /** Preallocated on create; stable across publication and rotation. */
  subscriptionId: string;
  config: JsonObject;
  stage: "create" | "publish" | "config_change";
  placeholderContext: PlaceholderContext;
}
export type ValidatedSubscriptionAuthority =
  | { ok: true; normalized: JsonObject; connectionKey: string }
  | AuthorityRefusal;
export interface DestinationAuthorityInput {
  subscriptionId?: string;
  accountId: string;
  frozen: JsonValue;
  projectId: string;
  stage: string;
}

export interface RoutingSubscriptionSnapshot {
  id: string;
  accountId: string;
  projectId: string;
  provider: string;
  eventTypes: string[];
  authorityKind: string;
  connectionKey: string;
  config: JsonObject;
  enabled: boolean;
  deletedAt: Date | null;
}

export interface SubscriptionLifecycleNotification {
  event: "publish" | "enable" | "disable" | "delete" | "connection_change";
  before: RoutingSubscriptionSnapshot | null;
  after: RoutingSubscriptionSnapshot;
  revisionId: string | null;
}

export interface DestinationAccessInput {
  subscriptionId?: string;
  accessTarget: IntegrationAccessTarget;
  projectId: string;
  actor: IntegrationActor;
}

export interface ConnectionOption {
  key: string;
  label: string;
  provider: string;
  authorityConfig: JsonObject;
}

export interface TriggerFilterField {
  key: string;
  label: string;
  kind: "text" | "select" | "multiselect" | "boolean" | "tags";
  options?: { value: string; label: string }[];
  routingKey?: boolean;
}

export interface AuthorityKindSpec {
  kind: string;
  /** Stable principal namespace for business keys; omitted authorities retain shared keys. */
  dedupeScope?(input: { frozen: JsonValue }): string | undefined;
  /** Read-only authorization before reusing an existing task or settling its receipt. */
  checkTaskReuse?(
    tx: Tx,
    input: {
      accessTarget: IntegrationAccessTarget;
      accountId: string;
      task: Pick<RoutingTask, "id" | "projectId">;
    },
  ): Promise<AuthorityCheck>;
  /** Optional for inbound-only authorities; outbound kinds require this hook. */
  acquireSendAuthority?(
    tx: Tx,
    input: OutboundDestinationInput,
    evidence?: JsonValue,
  ): Promise<SendAuthorityProof | AuthorityRefusal>;
  /** Provider authority is held; core now owns task then channel. Mint for the current channel only. */
  finalizeSendAuthority?(
    tx: Tx,
    input: OutboundDestinationInput,
    proof: SendAuthorityProof,
  ): Promise<SendAuthorityProof | AuthorityRefusal>;
  /** Read-only local eligibility; preserve the supplied order and never perform provider I/O. */
  filterEligibleSubscriptions?(
    tx: Tx,
    input: { occurrence: NormalizedOccurrence; subscriptions: RoutingSubscription[] },
  ): Promise<string[]>;
  /** Authorized repository projects; lock source fences before projects when requested. */
  eligibleProjects?(
    tx: Tx,
    input: {
      occurrence: NormalizedOccurrence;
      lock: boolean;
      projectFence?: AdmissionProjectFence;
    },
  ): Promise<string[] | AuthorityRefusal>;
  readSubscriptionInvalidReason?(
    db: AppDb,
    subscription: RoutingSubscription,
  ): Promise<string | null>;
  /** Request-local, read-only diagnostic batch; not authority for mutation or provider I/O. */
  readSubscriptionInvalidReasons?(
    db: AppDb,
    subscriptions: RoutingSubscription[],
  ): Promise<Map<string, string | null>>;
  configSchema: z.ZodType<JsonObject>;
  /** Public connection choices with validated, non-secret subscription config. */
  listConnections?(
    db: Tx,
    input: { accountId: string; projectId: string },
  ): Promise<ConnectionOption[]>;
  admit(
    tx: Tx,
    input: {
      occurrence: NormalizedOccurrence;
      accountId: string;
      projectFence?: AdmissionProjectFence;
    },
  ): Promise<AuthorityAdmission>;
  lockForDestination(tx: Tx, input: DestinationAuthorityInput): Promise<DestinationAuthorityCheck>;
  /** Read-only local equivalent of destination authorization; no locks or provider I/O. */
  checkDestinationAccess(tx: Tx, input: DestinationAccessInput): Promise<AuthorityCheck>;
  /** Same-transaction notification; errors roll back the subscription write. No provider I/O. */
  onSubscriptionLifecycle?(tx: Tx, input: SubscriptionLifecycleNotification): Promise<void>;
  /** Public metadata only; never decrypt subscription secrets. */
  readSubscription?(
    subscription: RoutingSubscriptionSnapshot & { endpointId: string | null },
  ): Record<string, JsonValue> | null;
  validateSubscriptionConfig(
    tx: Tx,
    input: SubscriptionAuthorityConfigInput,
  ): Promise<ValidatedSubscriptionAuthority>;
  onSubscriptionCreated?(
    tx: Tx,
    input: { subscriptionId: string; config: JsonObject },
  ): Promise<{ revealOnce?: JsonValue }>;
  rotateCredentials?(tx: Tx, input: { subscriptionId: string }): Promise<{ revealOnce: JsonValue }>;
  redactConfig(config: JsonObject): JsonValue;
  testMatchAuthority(
    tx: Tx,
    input: {
      accountId: string;
      projectId: string;
      subscriptionId: string;
      config: JsonObject;
      actor?: IntegrationActor;
      occurrence?: NormalizedOccurrence;
      /** Synthetic preview input only; never transport authority. */
      payload?: JsonValue;
    },
  ): Promise<AuthorityCheck & { accessTarget?: IntegrationAccessTarget; actor?: IntegrationActor }>;
  /** Stable lock owner identity when it differs from the canonical connection key. */
  fenceIdentity?(input: { connection: ConnectionIdentity; frozen: JsonValue }): string;
}

export interface DecisionCandidate {
  taskId: string;
  label: string;
}
/** Adapter policy only; grouped delivery, selection, FIFO and leases are core-owned. */
export interface DecisionGroupSpec {
  key(inbox: InboxOccurrence): string | null;
  policy: import("@/server/db/json-types").DecisionGroupPolicy;
  continuationMs?: number;
  candidates(tx: Tx, inbox: InboxOccurrence, projectId: string): Promise<DecisionCandidate[]>;
  authorizeSelection(
    tx: Tx,
    input: {
      root: InboxDelivery;
      inbox: InboxOccurrence;
      actor: IntegrationActor;
      outcome: import("@/server/db/json-types").DecisionGroupOutcome;
      /** The locked ordinary-holder probe owns lifecycle/TTL eligibility in this mode. */
      mode?: "holder";
    },
  ): Promise<AuthorityCheck>;
  notify?(
    tx: Tx,
    input: { root: InboxDelivery; inbox: InboxOccurrence; reason: string },
  ): Promise<void>;
  activationGate?(
    tx: Tx,
    input: {
      root: InboxDelivery;
      inboxes: InboxOccurrence[];
      outcome: import("@/server/db/json-types").DecisionGroupOutcome;
    },
  ): Promise<import("@/server/db/json-types").IntegrationActivationGate | null>;
}
export type FollowUpOwner = { taskId: string } | AuthorityRefusal | null;
export type ParentRootResolution =
  | { resolved: string }
  | { pending: true }
  | { unknown: true }
  | { unrelated: true };

export interface PreparedTriggerHead {
  repository: SourceRepositoryIdentity;
  branch: string;
  headSha: FullGitSha;
  baseBranch: string;
  witness: JsonValue;
}

/** Routing keys are available only when a trigger declares their source field. */
export function supportsLoopRoutingKey(type: Pick<EventTypeSpec, "filterFields">): boolean {
  return type.filterFields?.some((field) => field.routingKey) ?? false;
}

export interface CodeTargetPreparationInput {
  inbox: InboxOccurrence;
  revision: typeof projectLoopRevisions.$inferSelect;
  effectiveUserId: string;
}

export interface EventAvailability {
  state: "available" | "unavailable" | "unknown";
  reasonCode: string | null;
  message: string | null;
  checkedAt: string | null;
}

export interface EventTypeSpec {
  type: string;
  label: string;
  description?: string;
  /** Declares types that can authenticate a machine instead of a human sender. */
  machineAuthenticated?: boolean;
  /** Local capability projection only; no provider I/O or locks. */
  availability?(
    db: Tx,
    input: { accountId: string; projectId: string; connection: ConnectionOption },
  ): Promise<EventAvailability>;
  catalogPayloadSchema?: PayloadSchema;
  filterFields?: TriggerFilterField[];
  /** Public projection still passes through generic bounds and secret-key redaction. */
  publicPayload?(inbox: InboxOccurrence): JsonValue;
  /** False identifies internal delivery events excluded from loop publication. */
  loopTrigger?: boolean;
  eventClass: IntegrationEventClass;
  authorityKind: string;
  filterSchema: z.ZodType<JsonValue>;
  payloadSchema(subscription: RoutingSubscription): PayloadSchema;
  payloadSchemaFromSample?: boolean;
  commandSchema?: PayloadSchema;
  /** False excludes commands from this type's envelope and preview controls. */
  carriesCommand?: boolean;
  /** Provider-written `event.subject` fields this type exposes to placeholders. */
  subjectFields?: Readonly<Record<string, PayloadSchema>>;
  /** Envelope paths this type never fills (e.g. `text`, `actor.uncUserId`); hidden from loops. */
  absentEnvelopeFields?: readonly string[];
  /**
   * Placeholders besides `event.text` that carry this event's content. A
   * follow-up message needs literal text, `event.text` or one of these.
   */
  contentPaths?: readonly string[];
  /** Pure projection of a canonical sample payload; no I/O, locks or enrichment. */
  normalizeSample?(
    payload: JsonValue,
  ): Pick<NormalizedOccurrence["envelope"], "subject" | "command" | "text" | "url" | "subtype">;
  previewLimitations?: string;
  /** Public, provider-owned normalized preview values; no credentials or real message content. */
  testMatchSample?(context: {
    projectSlug: string;
    repository?: { url: string; id: string | null };
  }): { command?: JsonObject; text?: string; payload?: JsonValue };
  followUpPayloadSchema?: PayloadSchema;
  /** All possible origin channels returned by this event type's provider. Validated lazily at publish. */
  triggerChannelKinds?: { provider: string; kind: string }[];
  keyPrecedence: string[];
  compareSubjectRevision?(left: string, right: string): number;
  /** Published resolver keys supported by this event type. */
  ownerResolvers?: { key: string; label: string }[];
  /** Read-only resolver, also invoked by routing preview. */
  resolveFollowUpOwner?(tx: Tx, inbox: InboxOccurrence, resolver?: string): Promise<FollowUpOwner>;
  /** Optional provider head fence around the existing, proof-authorized channel attachment. */
  attachOwnerChannel?(
    tx: Tx,
    input: {
      task: RoutingTask;
      inbox: InboxOccurrence;
      attachmentProof: import("./channels").TaskChannelAttachmentProof;
    },
  ): ReturnType<typeof import("./channels").attachTaskChannel>;
  resolveParentRoot?(tx: Tx, inbox: InboxOccurrence): Promise<ParentRootResolution>;
  needsDecision?(tx: Tx, inbox: InboxOccurrence): Promise<DecisionCandidate[] | null>;
  decisionGroup?: DecisionGroupSpec;
  taskTitle?: {
    initial?(inbox: InboxOccurrence, config: LoopRevisionConfig, rendered: string): string | null;
    promote?(
      tx: Tx,
      input: { inbox: InboxOccurrence; delivery: InboxDelivery; task: RoutingTask },
    ): Promise<RoutingTitleProposal | null>;
  };
  routing?: "standard" | "explicit_target" | "identity_only";
  /** Display-only association for identity-only audit rows; never a routing candidate. */
  identityEventsLoop?(tx: Tx, occurrence: NormalizedOccurrence): Promise<string | null>;
  authorizeExplicitTarget?(
    tx: Tx,
    inbox: InboxOccurrence,
    task: RoutingTask,
  ): Promise<AuthorityCheck>;
  supportsWorkOnTriggerHead?: boolean;
  prepareCodeTarget?: {
    /** Provider I/O is permitted before the routing transaction. */
    prepare(
      db: AppDb,
      input: CodeTargetPreparationInput,
    ): Promise<PreparedTriggerHead | AuthorityRefusal>;
    /** Under the source fence, compare the prepared head without provider I/O. */
    revalidate(
      tx: Tx,
      input: CodeTargetPreparationInput & { prepared: PreparedTriggerHead },
    ): Promise<AuthorityCheck>;
  };
}

export type AuthorityFenceIdentity = {
  authorityKind: string;
  lockOwner: string;
} & ({ projectId: string; subject?: "project" } | { projectId: null; subject: "connection_user" });

export interface InboxChannelDestinationInput {
  accountId: string;
  projectId: string;
  channel: ChannelSpec;
  actor: IntegrationActor;
  inbox: InboxOccurrence;
  stage: "materialize" | "followup" | "human_breakout";
}

export type ChannelDestinationInput =
  | InboxChannelDestinationInput
  | (Omit<InboxChannelDestinationInput, "inbox" | "stage"> & {
      stage: "human_manual";
    });

export type ResolvedChannelDestination = (
  | { privacy: "public"; ownerUserId: null }
  | { privacy: "private"; ownerUserId: string }
) & { accessRevision: number | null; bindingRevision: number | null; coordinates?: JsonObject };

export type ChannelDestinationCheck =
  | (ResolvedChannelDestination & { pending?: "permission_witness"[] })
  | AuthorityRefusal;

/** The origin variant also authorizes deliveries which do not have a task yet. */
export type PrivateChannelAccessTarget =
  | { origin: ChannelSpec; inbox: InboxOccurrence }
  | { channel: TaskChannelRow };
export type PrivateChannelAccessInput = PrivateChannelAccessTarget & {
  actorOrViewerUserId: string;
};
export interface PrivateChannelAccessSpec {
  /** Provider I/O is allowed only here, before the caller opens its transaction. */
  prepare(db: AppDb, input: PrivateChannelAccessInput): Promise<JsonValue | null>;
  /** Fence the frozen connection, linked identity and credential revisions; no provider I/O.
   * Evidence must be fresh and scoped to this user and exact origin/channel.
   */
  verify(tx: Tx, input: PrivateChannelAccessInput & { evidence: JsonValue }): Promise<boolean>;
}

export interface ChannelReadScope {
  accountId: string;
  projectId: string;
  taskId: string;
  kind: "agent" | "human";
  userId?: string;
  sourceChannelId?: string;
}
export type ChannelReadInput = ChannelReadScope & { channel: TaskChannelRow };
export interface ChannelReadOperation {
  prepare(tx: Tx, input: ChannelReadInput): Promise<{ witness: JsonValue } | AuthorityRefusal>;
  read(
    db: AppDb,
    input: ChannelReadInput,
    witness: JsonValue,
    signal: AbortSignal,
  ): Promise<JsonValue>;
  verify(tx: Tx, input: ChannelReadInput, witness: JsonValue): Promise<AuthorityCheck>;
  project?(tx: Tx, input: ChannelReadInput, raw: JsonValue): Promise<JsonValue>;
}
export interface ChannelRebindInput {
  accountId: string;
  projectId: string;
  bindingId: string;
  connectionKey: string;
  channel: typeof taskChannels.$inferSelect;
}
export interface ChannelRebindPreparation {
  fences: readonly import("./access-fence").RoutingAuthorityFence[];
  /** Re-read local authority under the prepared fences; no writes or provider IO. */
  resolve(
    tx: Tx,
    channel: typeof taskChannels.$inferSelect,
  ):
    | Promise<ResolvedChannelDestination | AuthorityRefusal>
    | ResolvedChannelDestination
    | AuthorityRefusal;
}

export interface ChannelKindSpec {
  readChannel?: ChannelReadOperation;
  listParticipants?: ChannelReadOperation;
  /** Pure discovery. Authority fences run before the owning task is locked. */
  prepareRebind?(input: ChannelRebindInput): ChannelRebindPreparation;
  /** Public coordinates only; persistence and authority checks retain the full snapshot. */
  projectCoordinates?(coordinates: JsonObject): JsonObject;
  kind: string;
  /** Pure stable conversation identity; default is all coordinates (including for unregistered kinds). */
  logicalCoordinates?(coordinates: JsonObject): JsonObject;
  /** Replaces owner equality for access-scoped private conversations. */
  privateAccess?: PrivateChannelAccessSpec;
  /** Local structural validation, required for outbound root-required declarations. */
  coordinateSchema?: z.ZodType<JsonObject>;
  outbound?: ChannelOutboundSpec;
  /** Automatic lifecycle/Result routing for tasks created from this channel kind. */
  automaticResultDelivery?: "origin";
  /** Threaded continuation replies must identify an active task-bound source channel. */
  requiresBoundContinuationSource?: boolean;
  spawnsThreads: boolean;
  connectionKey(coordinates: JsonObject): string | null;
  conversationKey(coordinates: JsonObject): string | null;
  replyEventTypes: string[];
  /** Pure identity descriptor so core can sort all authority fences before taking locks. */
  destinationFence(input: InboxChannelDestinationInput): AuthorityFenceIdentity;
  /** Read current local destination rules without locks, writes or provider I/O.
   * Qualify unresolved provider permission evidence with pending; retain known privacy/owner metadata.
   */
  checkDestination(tx: Tx, input: InboxChannelDestinationInput): Promise<ChannelDestinationCheck>;
  /** Recheck the same local rules under the destination fence and resolve pending permission evidence. */
  resolveDestination(
    tx: Tx,
    input: InboxChannelDestinationInput,
  ): Promise<ResolvedChannelDestination | AuthorityRefusal>;
  followUpPayloadSchema?: PayloadSchema;
}

export interface IntegrationIngressContext {
  db: AppDb;
  rawBody: Uint8Array;
  receivedAt: Date;
  params: Record<string, string>;
}
export interface VerifiedIntegrationIngress extends ConnectionIdentity {
  evidence: JsonValue;
}
export interface IntegrationIngress {
  verify(
    request: Request,
    context: IntegrationIngressContext,
  ): Promise<VerifiedIntegrationIngress | AuthorityRefusal>;
  normalize(
    verified: VerifiedIntegrationIngress,
    context: IntegrationIngressContext,
  ): Promise<NormalizedOccurrence[]>;
}

export type SenderResolution = string | null | { pending_identity: true };

/** Pending senders never acquire a principal. */
export function narrowSenderResolution(value: SenderResolution | undefined): string | null {
  return typeof value === "string" ? value : null;
}
export interface SeedTarget {
  /** Explicit binding changes may refresh hash-proven untouched seed definitions. */
  refreshUntouched?: boolean;
  connection: ConnectionIdentity;
  projectId: string;
  createdBy: string;
  /** Present only in the staged Forge composition, never inferred from project state. */
  remoteAuthority?: import("../forge/contracts").ForgeRemoteAuthority;
}
export type EnrichedOccurrenceProjection =
  import("@/server/db/json-types").IntegrationPreparedOccurrence;
export interface IdentityPendingInput {
  inbox: InboxOccurrence;
  delivery: InboxDelivery;
  holdId: string;
  generation: number;
  expiresAt: Date;
  witness: JsonValue | null;
}
/** Frozen local authority for publication, without fabricated inbox/source evidence. */
export interface PublicationFenceResolution {
  accountId: string;
  connectionKey: string;
  fence(tx: Tx): Promise<void>;
}

export interface HumanDocumentIngressInput {
  /** Canonical admitted source ids from the existing source-authorization proof, never payload discovery. */
  sourceChannelIds: readonly string[];
  inbox: InboxOccurrence;
  deliveryId: string;
  taskId: string;
  userId: string;
  mode: "message" | "mutation";
}
export interface HumanDocumentIngressContribution {
  documentMention?: {
    provider: InstallationProvider;
    originalDocumentIds: readonly string[];
  };
}
export interface TaskChannelLifecycleNotification {
  reason:
    | "attach"
    | "close"
    | "rebind"
    | "confinement"
    | "root_materialized"
    | "root_dismissed"
    | "root_retired";
  taskId: string;
  before: typeof taskChannels.$inferSelect | null;
  after: typeof taskChannels.$inferSelect;
}

export interface IntegrationProvider {
  /** Read-only preparation before the destination authority and task locks. */
  prepareOwnerInput?(
    tx: Tx,
    input: { inbox: InboxOccurrence; task: RoutingTask },
  ): Promise<{ fences: RoutingAuthorityFence[]; prelock(tx: Tx): Promise<void> } | null>;
  /** Called only alongside actual owner input insertion, under routing authority/task locks. */
  onOwnerInput?(
    tx: Tx,
    input: { inbox: InboxOccurrence; task: RoutingTask; requireHeldPrelock?: boolean },
  ): Promise<((db: AppDb) => Promise<void>)[]>;

  /** Authenticated human admission only; original delivery provenance owns document authority. */
  contributeHumanDocumentIngress?(
    tx: Tx,
    input: HumanDocumentIngressInput,
  ): Promise<HumanDocumentIngressContribution>;
  /** Append demand only: no new locks, core mutations or provider I/O. */
  onTaskChannelLifecycle?(tx: Tx, input: TaskChannelLifecycleNotification): Promise<void>;
  id: string;
  label?: string;
  source: TaskSource;
  ingress?: IntegrationIngress;
  resolvePublicationFence?(
    db: AppDb,
    input: {
      project: typeof import("@/server/db/schema").projects.$inferSelect;
      connection: import("@/server/git/connection").ProjectConnection;
    },
  ): Promise<PublicationFenceResolution | null>;
  eventTypes: Record<string, EventTypeSpec>;
  channelKinds?: Record<string, ChannelKindSpec>;
  pruneOutboundProjections?(db: AppDb, input: { cutoff: Date; limit: number }): Promise<void>;
  listDestinations?(
    db: AppDb,
    input: { accountId: string; projectId: string },
  ): Promise<ChannelDestinationOption[]>;
  resolveInputRecipient?(
    tx: Tx,
    input: { inbox: InboxOccurrence; task: RoutingTask; coordinatorId: number },
  ): Promise<{ addressed: boolean; agentId: number | null }>;
  /** DB-only gate before enrichment and again before identity work with prepared owner evidence. */
  routingAvailability?(
    tx: Tx,
    input: {
      inbox: InboxOccurrence;
      delivery: InboxDelivery;
      prepared: boolean;
      senderLinkingUnavailable: boolean;
    },
  ): Promise<string | null>;
  /** Local configuration only. Does not resolve the sender or call the provider. */
  senderLinkingUnavailable?(db: AppDbOrTx, inbox: InboxOccurrence): Promise<boolean>;
  /** Taskless mutations fence and persist provider authority before subject writes. */
  mutationStaging?: {
    /** DB-only snapshot before enrichment or permission I/O. */
    prepare(
      db: AppDb,
      input: { inbox: InboxOccurrence; delivery: InboxDelivery },
    ): Promise<JsonObject | null>;
    /** Compare the snapshot under destination locks in the subject-writing transaction. */
    lock(
      tx: Tx,
      input: { inbox: InboxOccurrence; delivery: InboxDelivery; authority: JsonValue | null },
    ): Promise<JsonObject>;
    /** Read-only projection check, repeated under the consumer's destination locks. */
    check(
      tx: Tx,
      input: { inbox: InboxOccurrence; authority: JsonValue | null; projectId?: string },
    ): Promise<boolean>;
  };
  /** Identity prompts require a summons; channel attachment can also admit a human continuation. */
  isAddressedOccurrence?(
    inbox: InboxOccurrence,
    purpose: "identity" | "channel_attachment",
  ): boolean;
  supportsPendingIdentity?: boolean;
  connectionUser?: ChannelOutboundSpec;
  taskUser?: ChannelOutboundSpec;
  resolveSender?(
    tx: Tx,
    inbox: InboxOccurrence,
    options?: { lock?: boolean },
  ): Promise<SenderResolution>;
  armIdentityPending?(tx: Tx, input: IdentityPendingInput): Promise<{ expiresAt: Date | null }>;
  /** Pure adapter refusal after enrichment, including replay of a frozen prepared projection. */
  validatePreparedOccurrence?(inbox: InboxOccurrence): AuthorityCheck;
  /** Original type from authenticated mutation evidence, for passive staging before an original. */
  passiveContextOriginalEventType?(inbox: InboxOccurrence): string | null;
  /** Frozen, untrusted context appended only when materializing a new task. */
  initialTaskContext?(inbox: InboxOccurrence): string | null;
  enrichOccurrence?(
    db: AppDb,
    input: { inbox: InboxOccurrence; signal: AbortSignal; senderLinkingUnavailable?: boolean },
  ): Promise<EnrichedOccurrenceProjection>;
  /**
   * Best-effort follow-up once an occurrence reached dispatch and its outcome committed.
   * Runs outside the delivery context; read the settled delivery for the outcome. Never
   * affects routing: a throw is logged and dropped.
   */
  afterRouted?(db: AppDb, input: { inbox: InboxOccurrence; deliveryId: string }): Promise<void>;
  applyStateFact?(
    tx: Tx,
    input: { inbox: InboxOccurrence; delivery: InboxDelivery },
  ): Promise<{ decision: "action" | "ignored"; reason: string | null; postCommit?: JsonValue[] }>;
  /**
   * Provider I/O a state fact needs before its settlement transaction, run outside any
   * transaction under `signal`. Every durable write must call `fence(tx)` (live delivery
   * claim) before commit. Throw `RoutingDeferred` to retry the delivery later.
   */
  prepareStateFact?(
    db: AppDb,
    input: {
      inbox: InboxOccurrence;
      delivery: InboxDelivery;
      signal: AbortSignal;
      fence: (tx: Tx) => Promise<void>;
    },
  ): Promise<void>;
  /** Provider-owned JSON descriptors are published only after the fact settlement commits. */
  runStateFactPostCommit?(db: AppDb, descriptors: JsonValue[]): Promise<void>;
  listSeedTargets?(
    db: AppDb,
    input: { cursor?: string; limit: number; projectId?: string; includeSettled?: boolean },
  ): Promise<{ targets: SeedTarget[]; nextCursor: string | null }>;
  permissionWitness?(db: AppDb, occurrence: NormalizedOccurrence): Promise<JsonValue | null>;
  revalidatePermission?(
    tx: Tx,
    input: { inbox: InboxOccurrence; projectId: string; userId: string; witness: JsonValue },
  ): Promise<AuthorityCheck>;
  deriveTriggerChannel?(inbox: InboxOccurrence): ChannelSpec | null;
  statusTarget?(inbox: InboxOccurrence): { messageId: string; addressed: boolean } | null;
  /** Advance with any authored seed-catalog change, including per-seed upgrades. */
  seedCatalogVersion?: number;
  /** Published means the entire catalog completed under authority, including preserved owner edits.
   * Deferred means no completed publication; the caller must retain recovery work. */
  seedLoops?(tx: Tx, input: SeedTarget): Promise<"published" | "deferred">;
}

export interface PreparedAttachment {
  storageKey: string;
}
export interface AttachmentPreparer {
  prepare(descriptor: AttachmentDescriptor): Promise<PreparedAttachment>;
  policy: { maxBytes: number; allowedMimeTypes?: string[] };
}

/** Preparation is read-only; prelock may acquire locks but performs no writes or I/O. */
export interface CapabilityPreparation {
  /** Root-only Canvas participants, before account/provider ownership. */
  beforeAuthority?(tx: Tx): Promise<void>;
  fences?: readonly import("./access-fence").RoutingAuthorityFence[];
  prelock?(tx: Tx): Promise<void>;
  attachments?: readonly {
    channel: ChannelSpec;
    loopRevisionId: string | null;
    recipientAgentId?: number;
  }[];
  closeChannelIds?: readonly string[];
  review?: boolean;
}
export interface CapabilityAuthorizationContext {
  /** Parent identity from routing's existing task discovery; rechecked under child ownership. */
  taskGoalTaskId?: string | null;
  occurrence: NormalizedOccurrence;
  target: IntegrationCapabilityTarget;
  /** Current mapped principal, never an identity asserted by a retained payload. */
  actor: Readonly<IntegrationActor>;
}
export interface CapabilityContext extends CapabilityAuthorizationContext {
  inbox: InboxOccurrence;
  channels: CapabilityChannelOperations;
  review: CapabilityReviewAuthority | null;
  /** Non-durable publication only; durable inputs, lifecycle facts and outbox intents stay in tx. */
  afterCommit(publish: (db: AppDb) => Promise<void>): void;
}
export interface CapabilityAuthorizationOptions {
  mode: "execute" | "replay";
}
export interface CapabilityHandler {
  /** Read-only ingress validation; execution still rechecks final transactional authority. */
  prevalidate?(
    db: AppDb,
    context: CapabilityAuthorizationContext,
  ): Promise<AuthorityCheck | undefined>;
  actorScoped?: boolean;
  /** Read-only exact completed-command proof; expiry never permits execution or modal refresh. */
  authorizeExpiredReplay?(tx: Tx, context: CapabilityAuthorizationContext): Promise<AuthorityCheck>;
  /** An authorized replay may re-present a modal using a fresh transient trigger. */
  opensModal?: boolean;
  /** Rebuild transient UI after replay authorization; must not repeat lifecycle side effects. */
  replayResult?(
    tx: Tx,
    context: CapabilityAuthorizationContext,
    result: JsonValue,
  ): Promise<JsonValue>;
  prepare?(tx: Tx, context: CapabilityAuthorizationContext): Promise<CapabilityPreparation>;
  authorize(
    tx: Tx,
    context: CapabilityAuthorizationContext,
    options: CapabilityAuthorizationOptions,
  ): Promise<AuthorityCheck>;
  execute(tx: Tx, input: CapabilityContext & { deliveryId: string }): Promise<JsonValue>;
  /** Runs outside the rolled-back press transaction, only for an execute error. */
  afterRollback?(
    db: AppDb,
    input: CapabilityAuthorizationContext,
    error: Error,
  ): Promise<AuthorityCheck | undefined>;
  /** Only committed executions publish; replays never repeat mutation postcommit work. */
  postcommit?(db: AppDb, input: CapabilityAuthorizationContext, result: JsonValue): Promise<void>;
}
export interface MaterializationContext {
  task: RoutingTask;
  inbox: InboxOccurrence;
  delivery: InboxDelivery;
  revision: LoopRevisionConfig;
}
export type MaterializationHook = (tx: Tx, context: MaterializationContext) => Promise<void>;

export type OutboxRow = typeof integrationOutbox.$inferSelect;
export type TaskChannelRow = typeof taskChannels.$inferSelect;

export interface ChannelDestinationOption {
  provider: string;
  kind: string;
  label: string;
  destination: JsonObject;
}

interface OutboundDestinationScope {
  /** Reconciliation is read-only; its proof cannot authorize dispatch. Defaults to send. */
  purpose?: "send" | "reconcile" | "enqueue";
  accountId: string;
  outboxRow: OutboxRow;
}

export type OutboundDestinationInput = OutboundDestinationScope &
  (
    | {
        subject: "provider_projection";
        projectId: string;
        destination: OutboxDestinationSnapshot;
        accessRevision: number | null;
        bindingRevision: number | null;
      }
    | { subject: "task_channel"; projectId: string; channelRow: TaskChannelRow }
    | {
        subject: "pre_task";
        projectId: string;
        deliveryId: string;
        destination: OutboxDestinationSnapshot;
        accessRevision: number | null;
        bindingRevision: number | null;
      }
    | {
        subject: "task_user";
        projectId: string;
        taskId: string;
        connection: ConnectionIdentity;
        principalUserId: string;
        recipientProviderUserId: string;
      }
    | {
        subject: "connection_user";
        projectId: null;
        connection: ConnectionIdentity;
        recipientProviderUserId: string;
        originChannel: string | null;
        authorization: ConnectionUserAuthorization;
      }
  );

const sendAuthorityBrand: unique symbol = Symbol("outbound-send-authority");
export interface SendAuthorityProof {
  readonly [sendAuthorityBrand]: true;
}
const sendAuthorities = new WeakMap<
  SendAuthorityProof,
  { tx: Tx; identity: string; input: OutboundDestinationInput }
>();

function sendAuthorityIdentity(input: OutboundDestinationInput): string {
  const channel = input.subject === "task_channel" ? input.channelRow : null;
  const destination =
    input.subject === "pre_task" ? input.destination : input.outboxRow.destination;
  return JSON.stringify([
    input.accountId,
    input.projectId,
    input.subject,
    input.purpose ?? "send",
    input.subject === "connection_user"
      ? [
          input.connection.accountId,
          input.connection.provider,
          input.connection.connectionKey,
          input.recipientProviderUserId,
          input.originChannel,
          input.authorization,
        ]
      : null,
    input.subject === "provider_projection"
      ? [input.outboxRow.taskId, input.destination, input.accessRevision, input.bindingRevision]
      : null,
    input.outboxRow.id,
    input.outboxRow.op,
    input.outboxRow.subjectKind,
    input.outboxRow.recipientProviderUserId,
    input.outboxRow.originChannel,
    input.outboxRow.identityHoldId,
    input.outboxRow.userNoticeId,
    input.outboxRow.principalUserId,
    input.subject === "task_user" &&
    "op" in input.outboxRow.payload &&
    input.outboxRow.payload.op === "open_private_channel"
      ? input.outboxRow.payload.intentId
      : null,
    input.subject === "task_user"
      ? [input.taskId, input.connection, input.principalUserId, input.recipientProviderUserId]
      : null,
    input.outboxRow.disclosureGrantId,
    input.outboxRow.disclosureGeneration,
    channel?.id ?? (input.subject === "pre_task" ? input.deliveryId : null),
    channel?.taskId ?? null,
    channel?.loopRevisionId ?? null,
    destination.connection.accountId,
    destination.connection.provider,
    destination.connection.connectionKey,
    destination.logicalKey,
    channelLogicalKey({
      provider: destination.provider,
      kind: destination.kind,
      destination: destination.coordinates,
      result: false,
      triggerOrigin: false,
    }),
    input.outboxRow.accessRevision,
    input.outboxRow.bindingRevision,
    channelLogicalKey({
      provider: channel?.provider ?? destination.provider,
      kind: channel?.kind ?? destination.kind,
      destination: channel?.coordinates ?? destination.coordinates,
      result: false,
      triggerOrigin: false,
    }),
    channel?.accessRevision ?? (input.subject === "pre_task" ? input.accessRevision : null),
    channel?.bindingRevision ?? (input.subject === "pre_task" ? input.bindingRevision : null),
  ]);
}

/** Authorities mint only after acquiring their complete destination fence. */
export function mintSendAuthorityProof(
  tx: Tx,
  input: OutboundDestinationInput,
): SendAuthorityProof {
  const proof: SendAuthorityProof = { [sendAuthorityBrand]: true };
  sendAuthorities.set(proof, { tx, identity: sendAuthorityIdentity(input), input });
  return proof;
}

export function assertSendAuthorityProof(
  tx: Tx,
  input: OutboundDestinationInput,
  proof: SendAuthorityProof,
): void {
  const scope = sendAuthorities.get(proof);
  if (!scope || scope.tx !== tx || scope.identity !== sendAuthorityIdentity(input))
    throw new Error("outbound_send_authority_proof_missing");
}

/** Read only a proof minted for this transaction; never manufacture authority from a channel id. */
export function readSendAuthorityProof(
  tx: Tx,
  proof: SendAuthorityProof,
): OutboundDestinationInput {
  const scope = sendAuthorities.get(proof);
  if (!scope || scope.tx !== tx) throw new Error("outbound_send_authority_proof_missing");
  assertSendAuthorityProof(tx, scope.input, proof);
  return scope.input;
}

export interface OutboxHandlerContext extends ProviderAttemptOptions {
  dispatchLease?: ProviderDispatchLease;
  notice?: import("../outbound/notice-kinds").NoticePresentation;
  db: AppDb;
  signal: AbortSignal;
  checkpoint(value: JsonValue): Promise<void>;
  /**
   * Register best-effort local bookkeeping the processor runs once provider I/O
   * ends, outside its deadline under a short budget of its own and before
   * settlement, while the claim is still held. Failures and overruns are
   * ignored. Absent when a caller dispatches without the processor.
   */
  beforeSettle?(work: () => Promise<void>): void;
}
export interface OutboxReconcileContext extends ProviderAttemptOptions {
  dispatchLease?: ProviderDispatchLease;
  db: AppDb;
  signal: AbortSignal;
  readonly providerCheckpoint: JsonValue | null;
}
export type DispatchOutcome = {
  /**
   * Local follow-up the processor runs after settlement, outside the provider
   * deadline. It must be safe to run late or after a lost settlement claim:
   * invalidation only, never a write that depends on settlement order.
   */
  afterSettle?: () => Promise<void>;
  /** Local pre-I/O owner or credential supersession: uncharged, proven no-send. */
  admissionSuperseded?: true;
  providerContacted?: boolean;
  external?: ExternalFailureReport;
  externalSuccess?: ExternalSuccess;
} & (
  | { sent: true; providerMessageId?: string; receipt?: OutboxReceipt }
  /** `runtimeRequired`: no serving runtime socket; a wait for one charges no attempt. */
  | { not_sent: true; retryable: true; runtimeRequired?: true }
  /** No `retryAfterMs`: the receiver gave no usable hint; the processor backs off. */
  | { rate_limited: true; retryAfterMs?: number }
  | { rejected: true; code: string }
  | { ambiguous: true; code?: string }
);

export type ReconcileOutcome = {
  /**
   * Local follow-up the processor runs after settlement, outside the provider
   * deadline. It must be safe to run late or after a lost settlement claim:
   * invalidation only, never a write that depends on settlement order.
   */
  afterSettle?: () => Promise<void>;
  /** Local pre-I/O owner or credential supersession preserves ambiguous send state. */
  admissionSuperseded?: true;
  providerContacted?: boolean;
  external?: ExternalFailureReport;
  externalSuccess?: ExternalSuccess;
} & (
  | { not_sent: true; retryable: true }
  | { rate_limited: true; retryAfterMs?: number }
  | { rejected: true; code: string }
  | { found: true; providerMessageId: string; receipt: OutboxReceipt }
  | { not_found: true }
  | { deferred: true; retryAt: number }
  | { unknown: true }
);

export interface OutboxOpHandler {
  dispatch(
    op: OutboxRow,
    destination: OutboundDestinationInput,
    ctx: OutboxHandlerContext,
  ): Promise<DispatchOutcome>;
}
export interface ReconcileHandler {
  /** Earliest safe read from durable provider state; null preserves immediate reconciliation. */
  notBefore?(op: OutboxRow): Date | null;
  reconcile(
    op: OutboxRow,
    destination: OutboundDestinationInput,
    ctx: OutboxReconcileContext,
  ): Promise<ReconcileOutcome>;
}
export type PrepareSendResult = {
  providerContacted?: boolean;
  external?: ExternalFailureReport;
} & (
  | { evidence: JsonValue }
  /** `runtimeRequired`: no serving runtime socket; a wait for one charges no attempt. */
  | { retryable: true; code: string; retryAfterMs?: number; runtimeRequired?: true }
  | AuthorityRefusal
);

export interface ChannelOutboundSpec {
  /** DB-only gate before preparation/network reads; seed from the supplied persisted clock. */
  externalAdmission?(
    db: AppDb,
    row: OutboxRow,
    context: { intent: "send" | "reconcile"; firstFailedAt: Date | null; now: Date },
  ): Promise<import("@/server/external-failure/types").ExternalAdmission | null>;
  /** Network preflight before dispatch fencing. Authorities verify evidence under their lock.
   * Bind evidence to op id, resend/root generation, destination and credential snapshot.
   */
  prepareSend?(
    db: AppDb,
    snapshot: OutboundDestinationInput,
    context: {
      signal: AbortSignal;
      dispatchLease?: ProviderDispatchLease;
      onProviderContact?: () => void;
    },
  ): Promise<PrepareSendResult>;
  /** Adapter-owned Result fanout. Shared callbacks run once per lifecycle fact across channel kinds. */
  armResultNotice?: (
    db: AppDb | Tx,
    input: { attemptId: string; deleted?: boolean },
  ) => Promise<void>;
  refreshPublishedResultForDocument?: (db: AppDb | Tx, documentId: string) => Promise<void>;
  /** Scalar source channel id with the same persisted identity checks as resolveFailureVisibility, for pre-pagination reads. */
  failureSourceChannelSql?(): SQL;
  /** Resolve metadata visibility for operations without a direct task-channel subject. */
  resolveFailureVisibility?(tx: Tx, op: OutboxRow): Promise<{ sourceTaskChannelId?: string }>;
  /** Read a human destination name after visibility succeeds; no provider I/O. */
  resolveDisplayName?(
    db: AppDb | Tx,
    input: {
      accountId: string;
      projectId: string | null;
      coordinates: JsonObject;
    },
  ): Promise<string>;

  bindOffer?(tx: Tx, offerId: string, outboxId: string): Promise<void>;
  createOffer?(
    tx: Tx,
    input: {
      taskId: string;
      channelId: string;
      agentId: number;
      kind: "breakout" | "summary";
      text: string;
      idempotencyKey: string;
    },
  ): Promise<string>;
  /** Fixed provider refusal codes; never diagnostic text. */
  errorCodes?: readonly string[];
  supportedOps: readonly OutboxOpType[];
  /** Explicit same-message withdrawal support; undeclared destinations cannot receive disclosures. */
  revocable?: boolean;
  postable: boolean;
  composerStatus?: boolean;
  handlers: Partial<Record<OutboxOpType, OutboxOpHandler>>;
  reconcile?: ReconcileHandler;
  rootRequired(coordinates: JsonObject): boolean;
  threadCoordinates?(coordinates: JsonObject, receipt: OutboxReceipt): JsonObject;
  sendAuthorityKind: string;
  sendFence(input: OutboundDestinationInput): AuthorityFenceIdentity;
  recheckDestination(
    tx: Tx,
    input: OutboundDestinationInput,
    proof: SendAuthorityProof,
  ): Promise<AuthorityCheck>;
  inPlaceStatus?: {
    maxProcessingMs: number;
    applyLatest(
      state: OutboxOpPayload,
      seq: number,
      destination: OutboundDestinationInput,
      ctx: OutboxHandlerContext,
    ): Promise<DispatchOutcome>;
  };
  label(coordinates: JsonObject): string;
}

export interface AdmissionResult {
  actionResult?: JsonValue | null;
  inboxId: string | null;
  deliveryId: string | null;
  receiptId: string;
  duplicate: boolean;
  conflict: boolean;
  decision: IntegrationDecision | null;
  reason: string | null;
  taskId: string | null;
}
export interface ProcessedAdmissionResult extends AdmissionResult {
  decision: IntegrationDecision;
}
export interface DestinationAccessContext {
  subscriptionId?: string;
  inbox: InboxOccurrence;
  projectId: string;
  stage: string;
}
export type { IntegrationAccessTarget };

const providers = new Map<string, IntegrationProvider>();
const authorities = new Map<string, AuthorityKindSpec>();
const attachmentPreparers = new Map<string, AttachmentPreparer>();
const capabilities = new Map<string, CapabilityHandler>();
const materializationHooks = new Map<string, MaterializationHook>();

function registerEntry<T>(registry: Map<string, T>, id: string, entry: T): void {
  if (!id) throw new Error("Routing registry ids must not be empty");
  if (registry.has(id)) throw new Error(`Routing registry id already registered: ${id}`);
  registry.set(id, entry);
}

export function registerAuthorityKind(spec: AuthorityKindSpec): void {
  if (typeof spec.checkDestinationAccess !== "function")
    throw new Error(`Authority kind lacks checkDestinationAccess: ${spec.kind}`);
  registerEntry(authorities, spec.kind, spec);
}
export function getAuthorityKind(kind: string): AuthorityKindSpec {
  ensureRoutingProviders();
  const spec = authorities.get(kind);
  if (!spec) throw new Error(`Unknown routing authority kind: ${kind}`);
  return spec;
}
export function registerIntegrationProvider(provider: IntegrationProvider): void {
  if (
    provider.supportsPendingIdentity &&
    (!provider.resolveSender ||
      !provider.armIdentityPending ||
      !provider.connectionUser?.handlers.identity_prompt)
  )
    throw new Error("Pending identity provider lacks identity prompt support");
  if (provider.connectionUser) {
    const spec = provider.connectionUser;
    if (
      (spec.errorCodes?.length ?? 0) > 32 ||
      spec.errorCodes?.some((code) => !/^[a-z][a-z0-9_]{0,63}$/.test(code))
    )
      throw new Error("Outbound error codes must be bounded fixed identifiers");
    if (
      !spec.supportedOps.length ||
      spec.supportedOps.some(
        (op) => !["identity_prompt", "user_notice"].includes(op) || !spec.handlers[op],
      )
    )
      throw new Error("Connection user subject only supports identity_prompt/user_notice");
    if (!getAuthorityKind(spec.sendAuthorityKind).acquireSendAuthority)
      throw new Error("Connection user authority lacks acquireSendAuthority");
  }
  if (
    provider.taskUser &&
    (provider.taskUser.supportedOps.some((op) => op !== "open_private_channel") ||
      !provider.taskUser.handlers.open_private_channel ||
      !getAuthorityKind(provider.taskUser.sendAuthorityKind).acquireSendAuthority)
  )
    throw new Error("Task user subject only supports open_private_channel");
  for (const kind of Object.values(provider.channelKinds ?? {})) {
    if (
      kind.privateAccess &&
      (typeof kind.privateAccess.prepare !== "function" ||
        typeof kind.privateAccess.verify !== "function")
    )
      throw new Error(`Private channel kind lacks access preparation/verification: ${kind.kind}`);
    if (kind.outbound) {
      if (
        kind.outbound.supportedOps.some(
          (op) => op === "identity_prompt" || op === "user_notice" || op === "open_private_channel",
        )
      )
        throw new Error("User notice/identity prompt requires a connection user subject");
      if (
        (kind.outbound.errorCodes?.length ?? 0) > 32 ||
        kind.outbound.errorCodes?.some((code) => !/^[a-z][a-z0-9_]{0,63}$/.test(code))
      )
        throw new Error("Outbound error codes must be bounded fixed identifiers");
      if (!getAuthorityKind(kind.outbound.sendAuthorityKind).acquireSendAuthority)
        throw new Error(`Outbound authority lacks acquireSendAuthority: ${kind.kind}`);
      if (!kind.coordinateSchema)
        throw new Error(`Outbound channel kind lacks coordinateSchema: ${kind.kind}`);
      for (const op of kind.outbound.supportedOps)
        if (!kind.outbound.handlers[op])
          throw new Error(`Outbound channel kind lacks op handler: ${kind.kind}:${op}`);
      if (kind.outbound.supportedOps.includes("create_root") && !kind.outbound.reconcile)
        throw new Error(`Root channel kind lacks reconciliation: ${kind.kind}`);
    }
    if (typeof kind.conversationKey === "function" && typeof kind.connectionKey !== "function") {
      throw new Error(`Channel kind lacks connectionKey: ${kind.kind}`);
    }
    if (
      typeof kind.destinationFence !== "function" ||
      typeof kind.checkDestination !== "function" ||
      typeof kind.resolveDestination !== "function"
    )
      throw new Error(`Channel kind lacks destination resolution: ${kind.kind}`);
  }
  for (const [key, spec] of Object.entries(provider.eventTypes)) {
    getAuthorityKind(spec.authorityKind);
    if (spec.eventClass === "provider_state_fact" && !provider.applyStateFact)
      throw new Error("Provider state fact type lacks applyStateFact");
    if (spec.commandSchema && spec.commandSchema.type !== "object")
      throw new Error("Event command schema must be an object");
    if (
      spec.supportsWorkOnTriggerHead &&
      (typeof spec.prepareCodeTarget?.prepare !== "function" ||
        typeof spec.prepareCodeTarget.revalidate !== "function")
    )
      throw new Error(`Trigger-head event type lacks code target preparation: ${key}`);
    if (key !== spec.type) throw new Error(`Event type registry key differs from type: ${key}`);
    if (spec.routing === "explicit_target" && !spec.authorizeExplicitTarget) {
      throw new Error(`Explicit-target event type lacks authorization: ${key}`);
    }
  }
  registerEntry(providers, provider.id, provider);
}
/** Authority revisions and other adapter-declared mutable metadata need not rename a conversation. */
export function channelIdentityCoordinates(channel: ChannelSpec): JsonObject {
  ensureRoutingProviders();
  const kind = providers.get(channel.provider)?.channelKinds?.[channel.kind];
  return kind?.logicalCoordinates?.(channel.destination) ?? channel.destination;
}
export function getIntegrationProvider(id: string): IntegrationProvider {
  ensureRoutingProviders();
  const provider = providers.get(id);
  if (!provider) throw new Error(`Unknown integration provider: ${id}`);
  return provider;
}
/** Unregistered or undeclared origin kinds cannot acquire a task channel. */
export function deriveDeclaredTriggerChannel(inbox: InboxOccurrence): {
  channel: ChannelSpec | null;
  reason: string | null;
} {
  const provider = getIntegrationProvider(inbox.provider);
  const channel = provider.deriveTriggerChannel?.(inbox);
  if (!channel) return { channel: null, reason: null };
  const declared = provider.eventTypes[inbox.eventType]?.triggerChannelKinds ?? [];
  if (!declared.some((entry) => entry.provider === channel.provider && entry.kind === channel.kind))
    return { channel: null, reason: "trigger_channel_undeclared" };
  if (!providers.get(channel.provider)?.channelKinds?.[channel.kind])
    return { channel: null, reason: "trigger_channel_unknown" };
  return { channel, reason: null };
}
export function listIntegrationProviders(): IntegrationProvider[] {
  ensureRoutingProviders();
  return [...providers.values()];
}
export function loopEventTypes(provider: string): EventTypeSpec[] {
  return Object.values(getIntegrationProvider(provider).eventTypes).filter(
    (type) => type.loopTrigger !== false,
  );
}
export function registerAttachmentPreparer(provider: string, preparer: AttachmentPreparer): void {
  registerEntry(attachmentPreparers, provider, preparer);
}
export function getAttachmentPreparer(provider: string): AttachmentPreparer | undefined {
  ensureRoutingProviders();
  return attachmentPreparers.get(provider);
}
export function registerCapabilityHandler(kind: string, handler: CapabilityHandler): void {
  registerEntry(capabilities, kind, handler);
}
export function getCapabilityHandler(kind: string): CapabilityHandler | undefined {
  ensureRoutingProviders();
  return capabilities.get(kind);
}
export function registerMaterializationHook(id: string, hook: MaterializationHook): void {
  registerEntry(materializationHooks, id, hook);
}
export function getMaterializationHooks(): MaterializationHook[] {
  ensureRoutingProviders();
  return [...materializationHooks.values()];
}

/** Admission and read-only preview agree on the registered event-class boundary. */
export function acceptsEventClass(
  type: Pick<EventTypeSpec, "eventClass"> | undefined,
  eventClass: NormalizedOccurrence["eventClass"],
): boolean {
  return type?.eventClass === eventClass;
}

/** Called after an effective channel write, inside its existing owner transaction. */
export async function notifyTaskChannelLifecycle(
  tx: Tx,
  input: TaskChannelLifecycleNotification,
): Promise<void> {
  if (input.after.taskId !== input.taskId || (input.before && input.before.taskId !== input.taskId))
    throw new Error("Task-channel lifecycle identity mismatch");
  await declareTaskEntitySources(tx, input.taskId, ["task_channels"]);
  const providerIds = new Set([input.before?.provider, input.after.provider]);
  for (const provider of listIntegrationProviders()) {
    if (providerIds.has(provider.id)) await provider.onTaskChannelLifecycle?.(tx, input);
  }
}
