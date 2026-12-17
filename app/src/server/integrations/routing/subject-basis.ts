import { z } from "zod";
import type { LoopRevisionConfig } from "@/server/db/json-types";
import type { ForgeTargetAdoption, integrationSubjects } from "@/server/db/schema";

const targetAdoption = z.object({
  taskId: z.string(),
  originalId: z.string(),
  remoteId: z.string(),
  projectId: z.string(),
  pushId: z.string(),
  branch: z.string(),
  head: z.string(),
  artifactId: z.string(),
  number: z.number(),
  epoch: z.number(),
  launchEpoch: z.number(),
  eventId: z.string(),
}) satisfies z.ZodType<ForgeTargetAdoption>;

const routingBasisSchema = z.object({
  resolverEpoch: z.number().optional(),
  targetAdoption: targetAdoption.optional(),
  revisionId: z.string().nullable(),
  originalId: z.string().optional(),
  originalUserId: z.string().optional(),
  reopen: z.boolean().optional(),
  claimId: z.string().nullable().optional(),
  admittedAt: z.iso.datetime(),
  sourceChannelId: z.string().nullable(),
});

/** Frozen routing provenance lives as long as the subject arbitration slot. */
export function subjectRoutingBasis(subject: typeof integrationSubjects.$inferSelect) {
  const parsed = routingBasisSchema.safeParse(subject.winningContent?.routingBasis);
  return parsed.success ? parsed.data : null;
}

const followUpAttachmentConfigSchema = z.object({
  action: z.literal("follow_up"),
  attachAsChannel: z.boolean(),
});

export function readFollowUpAttachmentPolicy(config: LoopRevisionConfig | null): boolean | null {
  return followUpAttachmentConfigSchema.safeParse(config).data?.attachAsChannel ?? null;
}

const channelContextSchema = z.object({
  taskChannelId: z.string(),
  originalActorId: z.string(),
  originalEventType: z.string(),
  state: z.enum(["pending", "consumed"]),
});

/** Passive context keeps subject arbitration without granting an input obligation. */
export function subjectChannelContext(subject: typeof integrationSubjects.$inferSelect) {
  const parsed = channelContextSchema.safeParse(subject.winningContent?.channelContext);
  return parsed.success ? parsed.data : null;
}

const previousChannelContextSchema = z.object({
  channelId: z.string(),
  text: z.string(),
  omittedCount: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

/** A carrier edit retains its frozen aggregate; a correction never replays it. */
export function subjectPreviousChannelContext(subject: typeof integrationSubjects.$inferSelect) {
  const parsed = previousChannelContextSchema.safeParse(
    subject.winningContent?.previousChannelContext,
  );
  return parsed.success ? parsed.data : null;
}
