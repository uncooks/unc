import { z } from "zod";
import { jsonValueSchema } from "@/lib/json-value";
import { integrationActorSchema } from "../routing/actor-schema";
import { forgePayloadSchema, forgeRemoteAuthoritySchema } from "./contracts";

const id = z.string().min(1);
const digest = z.string().regex(/^[0-9a-f]{64}$/);

export const forgeMutationDestinationSchema = z.strictObject({
  projectId: id,
  remoteId: id,
  activationEpoch: id,
});
export type ForgeMutationDestination = z.infer<typeof forgeMutationDestinationSchema>;

const candidateSchema = z.strictObject({
  subscriptionId: z.uuid(),
  projectId: id,
  loopId: z.uuid(),
  revisionId: z.uuid(),
  action: z.enum(["create", "follow_up"]),
  priority: z.number().int(),
  enabled: z.boolean(),
  routingKey: z.string().nullable().optional(),
});

const designationSchema = z.union([
  z.strictObject({ status: z.literal("valid"), projectId: id }),
  z.strictObject({ status: z.enum(["invalid", "ambiguous"]), slug: id }),
]);

export const tagWitnessSchema = z.strictObject({
  taskId: z.string(),
  projectId: z.string(),
  remoteId: z.string(),
  epoch: z.number(),
  witness: z.string(),
});

const hash = z.string().length(64);
export const revisionSchema = z.strictObject({
  base: hash,
  pushedAt: z.string().nullable(),
  semanticId: z.string(),
  legacyId: z.string(),
  key: hash,
  scope: hash.nullable(),
  message: hash.nullable(),
  fields: z.record(z.string(), hash),
});

const frozenRoutingSchema = z.strictObject({
  tagProof: z
    .strictObject({
      binding: z.uuid(),
      birth: z.uuid(),
      tag: id,
      commit: id,
      original: z.string().nullable(),
      witness: id,
      revision: revisionSchema,
      observations: z.array(z.strictObject({ id: z.uuid(), hash: digest })),
    })
    .optional(),
  semanticId: id,
  pendingOriginal: z.strictObject({ deliveryId: id, receiptId: id }).optional(),
  retraction: z.strictObject({ deliveryId: id, receiptId: id }).optional(),
  // Optional for retained version-one snapshots and inbox evidence.
  semanticHash: digest.optional(),
  designation: designationSchema.nullable(),
  destinations: z.array(forgeRemoteAuthoritySchema).max(512),
  createProjectId: id.nullable(),
  projectRefusal: id.nullable(),
  ownerRefusal: id.nullable(),
  owner: z
    .strictObject({
      taskId: id,
      projectId: id,
      remoteId: id,
      headPending: z.boolean(),
      pushId: z.string().min(1).optional(),
      codeTargetEpoch: z.number().int().nonnegative().optional(),
    })
    .nullable(),
  candidates: z.array(candidateSchema).max(2048),
});

/** Access evidence is explicit; scalar authority parsers cannot admit this shape. */
export const forgeRoutingEvidenceSchema = z.strictObject({
  mode: z.literal("remote_ingress"),
  authority: forgeRemoteAuthoritySchema,
  routing: frozenRoutingSchema,
});
export type ForgeRoutingEvidence = z.infer<typeof forgeRoutingEvidenceSchema>;

export const frozenOccurrenceSchema = z.strictObject({
  occurrenceId: id,
  payloadHash: digest,
  eventClass: z.enum(["fresh", "input_mutation", "state_fact"]),
  envelope: z.strictObject({
    ignoredReason: z.string().optional(),
    provider: z.enum(["github", "gitlab"]),
    type: id,
    subtype: z.string().optional(),
    actor: integrationActorSchema,
    text: z.string().optional(),
    url: z.string().optional(),
    subject: z.record(z.string(), jsonValueSchema),
    receivedAt: z.iso.datetime(),
    command: z.record(z.string(), jsonValueSchema).optional(),
  }),
  payload: forgePayloadSchema,
  routingKeys: z.array(z.strictObject({ scope: id, key: id })).max(32),
  subjectKey: id.optional(),
  conversationKey: id.optional(),
  parentSubjectKey: id.optional(),
  subjectRevision: id.optional(),
  isDelete: z.boolean().optional(),
  reopenAuthority: z.boolean().optional(),
  routing: frozenRoutingSchema,
});

export const forgeRoutingSnapshotSchema = z.strictObject({
  version: z.literal(1),
  authority: forgeRemoteAuthoritySchema.nullable(),
  machine: z.strictObject({ binding: z.uuid(), staged: z.string().min(1).optional() }).optional(),
  occurrences: z.array(frozenOccurrenceSchema).max(32),
});
export type ForgeRoutingSnapshot = z.infer<typeof forgeRoutingSnapshotSchema>;
