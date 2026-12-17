import { z } from "zod";
import { jsonValueSchema } from "@/lib/json-value";
import {
  forgeRoutingSnapshotSchema,
  type ForgeRoutingSnapshot,
} from "@/server/integrations/forge/remote-ingress-contracts";
import { remoteAnchorSchema } from "./remote-credential-contract";
import type { AppDb } from "@/server/db/client";
import type { Tx } from "@/server/task-state/tx";
import type { ResolvedGitCredential } from "./credentials";
import type { RemoteAnchor, RemoteRef } from "./remote-connection";

const id = z.string().min(1).max(1024);
const repositoryId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const httpsUrl = z.url({ protocol: /^https$/ }).max(4096);
const callbackUrl = z.url({ protocol: /^https?$/ }).max(4096);
const revision = z.number().int().nonnegative();

export const remoteHookTargetSchema = z.strictObject({
  accountId: id,
  projectId: id,
  remoteId: id,
  provider: z.enum(["github", "gitlab"]),
  origin: httpsUrl,
  repoUrl: httpsUrl,
  forgeRepoId: repositoryId,
});
export type RemoteHookTarget = z.infer<typeof remoteHookTargetSchema>;

export const remoteHookRegistrarKindSchema = z.enum(["git_pat", "gitlab_bot"]);
export type RemoteHookRegistrarKind = z.infer<typeof remoteHookRegistrarKindSchema>;
export const remoteHookRegistrarSchema = z.strictObject({
  kind: remoteHookRegistrarKindSchema,
  integrationId: id,
});
export type RemoteHookRegistrar = z.infer<typeof remoteHookRegistrarSchema>;

/** Exact slot time is a database string, not a millisecond Date conversion. */
export const remoteHookCredentialWitnessSchema = remoteHookRegistrarSchema.extend({
  lifecycleRevision: revision,
  accessRevision: revision,
  slot: z.strictObject({ secretId: id, updatedAt: z.iso.datetime(), kid: id }),
});
export type RemoteHookCredentialWitness = z.infer<typeof remoteHookCredentialWitnessSchema>;

export const remoteHookCallbackSchema = z.strictObject({
  route: z.enum(["legacy", "remote"]),
  url: callbackUrl,
});
export type RemoteHookCallback = z.infer<typeof remoteHookCallbackSchema>;

export const remoteHookOwnerClaimSchema = z.strictObject({
  claimToken: z.uuid(),
  demandGeneration: revision,
});

export const remoteHookRegistrationFenceSchema = z.strictObject({
  kind: z.literal("registration"),
  target: remoteHookTargetSchema,
  callback: remoteHookCallbackSchema,
  attemptId: z.uuid(),
  settings: z.strictObject({ userId: id, memberId: id, version: id }).optional(),
  expectedHookId: id.nullable(),
  expectedEventsVersion: revision.optional(),
  expectedInstalledGeneration: z.uuid().nullable(),
  restore: remoteHookOwnerClaimSchema.extend({ marker: id.nullable() }).optional(),
  credentialWitness: remoteHookCredentialWitnessSchema,
});
export type RemoteHookRegistrationFence = z.infer<typeof remoteHookRegistrationFenceSchema>;

export const remoteHookCleanupFenceSchema = z.strictObject({
  kind: z.literal("cleanup"),
  target: remoteHookTargetSchema,
  callback: remoteHookCallbackSchema,
  cleanupId: id,
  claimToken: z.uuid(),
  deletionRequestId: id.nullable(),
  deletionClaim: z.uuid().optional(),
  credentialWitness: remoteHookCredentialWitnessSchema,
});
export type RemoteHookCleanupFence = z.infer<typeof remoteHookCleanupFenceSchema>;

export const remoteHookDispatchFenceSchema = z.discriminatedUnion("kind", [
  remoteHookRegistrationFenceSchema,
  remoteHookCleanupFenceSchema,
]);
export type RemoteHookDispatchFence = z.infer<typeof remoteHookDispatchFenceSchema>;

/** Bound forms only. The runtime wire schema also accepts legacy unbound calls. */
export const remoteHookOperationSchema = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("registerWebhook"),
    expectedRepositoryId: repositoryId,
    webhookUrl: callbackUrl,
    secret: z.string().min(1).max(1024),
    signingSecret: z.string().min(1).max(1024).optional(),
    deferActivation: z.boolean().optional(),
    registrationId: z.uuid().optional(),
  }),
  z.strictObject({
    type: z.literal("findWebhookRegistration"),
    expectedRepositoryId: repositoryId,
    webhookUrl: callbackUrl,
    registrationId: z.uuid(),
  }),
  z.strictObject({
    type: z.literal("updateWebhookEvents"),
    expectedRepositoryId: repositoryId,
    webhookUrl: callbackUrl,
    webhookId: id,
    secret: z.string().min(1).max(1024),
    disabled: z.boolean().optional(),
  }),
  z.strictObject({
    type: z.literal("deleteWebhook"),
    expectedRepositoryId: repositoryId,
    webhookUrl: callbackUrl,
    webhookId: id,
  }),
]);
export type RemoteHookOperation = z.infer<typeof remoteHookOperationSchema>;

export interface PreparedRemoteHookAdmin {
  target: RemoteHookTarget;
  anchor: RemoteAnchor;
  credentialWitness: RemoteHookCredentialWitness;
  credential: ResolvedGitCredential;
}

export interface RemoteHookDispatchInput {
  onReserved?: (witness: RemoteHookCredentialWitness) => void;
  fence: RemoteHookDispatchFence;
  operation: RemoteHookOperation;
}

export interface RemoteHookOperationResults {
  registerWebhook: { id: string; signed?: boolean; pendingActivation?: boolean };
  findWebhookRegistration: { id: string | null };
  updateWebhookEvents: null;
  deleteWebhook: { notFound?: boolean } | null;
}

export interface RemoteHookDispatchApi {
  prepare(db: AppDb, ref: RemoteRef): Promise<PreparedRemoteHookAdmin>;
  send<Operation extends RemoteHookOperation>(
    db: AppDb,
    input: RemoteHookDispatchInput & { operation: Operation },
  ): Promise<RemoteHookOperationResults[Operation["type"]]>;
}

export const remoteHookManualBlockSchema = z.strictObject({
  generation: z.uuid(),
  code: z.enum([
    "registration_unconfirmed",
    "callback_changed",
    "cleanup_unconfirmed",
    "credential_unavailable",
  ]),
});
export type RemoteHookManualBlock = z.infer<typeof remoteHookManualBlockSchema>;
export const remoteHookManualResolutionSchema = z.strictObject({
  generation: z.uuid(),
  actorUserId: id,
  resolvedAt: z.iso.datetime(),
  /** Operator-attested evidence, not provider payloads, tokens, or callback secrets. */
  evidence: z.string().trim().min(1).max(512),
});
export type RemoteHookManualResolution = z.infer<typeof remoteHookManualResolutionSchema>;

export type RemoteHookManualOwner =
  | { kind: "registration"; attemptId: string }
  | { kind: "cleanup"; cleanupId: string };

export type RemoteHookManualResolutionInput = RemoteRef & {
  actorUserId: string;
  generation: string;
  evidence: string;
  requestId?: string;
} & RemoteHookManualOwner;

/** Frozen cleanup coordinates are independent of a live remote/project FK. */
export interface RemoteHookCleanupTarget {
  target: RemoteHookTarget;
  callback: RemoteHookCallback;
  credentialWitness: RemoteHookCredentialWitness;
  installedGeneration: string | null;
  hookId: string;
  registrationId?: string;
}

export interface RemoteHookStatus {
  isSet: boolean;
  source: "github_app" | "remote" | null;
  authentication?: "signed" | "secret_token";
  registrar: RemoteHookRegistrar | null;
  manualBlock: (RemoteHookManualBlock & { owner: RemoteHookManualOwner }) | null;
}

export type RemoteHookSetupOutcome =
  | "registered"
  | "no_public_origin"
  | "bot_denied"
  | "app_delivery"
  | "manual";

export type RemoteHookDrainStatus =
  | { kind: "settled" }
  | { kind: "pending"; notBefore: Date | null }
  | { kind: "manual"; block: RemoteHookManualBlock };

/** Server-only contracts; callers authorize status/register, and workers revalidate dispatch. */
export interface RemoteHookRegistrationApi {
  status(db: AppDb, ref: RemoteRef): Promise<RemoteHookStatus>;
  register(db: AppDb, ref: RemoteRef): Promise<RemoteHookSetupOutcome>;
  acknowledgeManualResolution(db: AppDb, input: RemoteHookManualResolutionInput): Promise<boolean>;
}

export interface RemoteHookCleanupApi {
  recordTarget(
    tx: Tx,
    input: RemoteHookCleanupTarget & { disabledCandidateAttemptId?: string },
    deletionRequestId?: string,
  ): Promise<void>;
  retirementStatus(tx: Tx, ref: RemoteRef): Promise<RemoteHookDrainStatus>;
}

export const remoteHookInstallationSourceSchema = z.strictObject({
  kind: z.literal("installation"),
  installationId: repositoryId,
  integrationId: id,
  lifecycleRevision: revision,
  accessRevision: revision,
  forgeRouting: forgeRoutingSnapshotSchema.optional(),
});
export type RemoteHookInstallationSource = z.infer<typeof remoteHookInstallationSourceSchema>;
export const remoteHookDeliverySourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("direct"),
    callback: remoteHookCallbackSchema,
    hookId: id,
    installedGeneration: z.uuid(),
  }),
  remoteHookInstallationSourceSchema,
]);
const signedEvent = z.strictObject({
  version: z.literal(1),
  event: z.string().min(1).max(128),
  action: z.string().max(128).nullable(),
  bodySha256: z.string().regex(/^[0-9a-f]{64}$/),
  receivedAt: z.iso.datetime(),
  payload: z.record(z.string(), jsonValueSchema),
  appSlug: z.string().min(1).max(256).optional(),
});
export const remoteHookInstallationEnvelopeSchema = signedEvent.extend({
  installationId: repositoryId,
});
export type RemoteHookInstallationEnvelope = z.infer<typeof remoteHookInstallationEnvelopeSchema>;
export const remoteHookRetryEnvelopeSchema = signedEvent.extend({
  deliveryId: z.string().min(1).max(1024),
  /** Standard Webhooks authenticates the GitLab message ID together with the body. */
  signedGitlabMessage: z.literal(true).optional(),
  target: remoteHookTargetSchema,
  source: remoteHookDeliverySourceSchema,
  /** Written by first binding, never accepted from the webhook caller. */
  forgeRouting: forgeRoutingSnapshotSchema.optional(),
  /** Written only by transport at first direct binding; null records no winner. */
  automationWitness: z
    .strictObject({
      kind: z.enum(["github_app", "gitlab_bot", "pat"]),
      integrationId: id,
      installationId: repositoryId.nullable(),
      lifecycleRevision: revision,
      accessRevision: revision,
      slot: remoteAnchorSchema.shape.slot.optional(),
    })
    .nullable()
    .optional(),
});
export type RemoteHookRetryEnvelope = z.infer<typeof remoteHookRetryEnvelopeSchema>;

export const remoteHookTerminalOutcomeSchema = z.enum([
  "admitted",
  "duplicate",
  "rejected",
  "deletion_cancelled",
  "exhausted",
]);
export type RemoteHookTerminalOutcome = z.infer<typeof remoteHookTerminalOutcomeSchema>;

export interface RemoteHookAdmittedDelivery {
  selected?: NonNullable<
    Awaited<
      ReturnType<typeof import("@/server/integrations/forge/remote-authority").readForgeRemote>
    >
  > & { slug: string };
  input: RemoteHookRetryEnvelope;
  /** Ingress revalidates this authority independently of the authenticated source. */
  automation: RemoteAnchor | null;
}

export interface RemoteHookConsumer {
  signedStages?: boolean;
  installation?: (
    tx: Tx,
    deliveries: readonly RemoteHookAdmittedDelivery[],
    overflow: boolean,
  ) => Promise<void>;
  (tx: Tx, delivery: RemoteHookAdmittedDelivery): Promise<"admitted" | "duplicate" | "rejected">;
  /** DB-only, after transport authentication and once per initially bound target. */
  firstBind?: (tx: Tx, delivery: RemoteHookAdmittedDelivery) => Promise<ForgeRoutingSnapshot>;
}

export type RemoteHookAdmissionOutcome = "admitted" | "duplicate" | "rejected" | "in_progress";

export interface RemoteHookDeliveryApi {
  ingest(
    db: AppDb,
    input: RemoteHookRetryEnvelope,
    consumer: RemoteHookConsumer,
  ): Promise<RemoteHookAdmissionOutcome>;
}
