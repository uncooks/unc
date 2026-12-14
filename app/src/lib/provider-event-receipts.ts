import { z } from "zod";
import type { JsonValue } from "@/lib/json-value";

export const providerEventKindEnum = ["pull_request_merged", "pull_request_closed"] as const;
export type ProviderEventKind = (typeof providerEventKindEnum)[number];

export const providerEventProviderEnum = ["github", "gitlab", "slack"] as const;
export type ProviderEventProvider = (typeof providerEventProviderEnum)[number];

export const providerEventSubjectKindEnum = ["pull_request"] as const;
export type ProviderEventSubjectKind = (typeof providerEventSubjectKindEnum)[number];

export const providerEventResolutionEnum = [
  "pending",
  "matched",
  "unmatched",
  "ignored",
  "conflicted",
] as const;
export type ProviderEventResolution = (typeof providerEventResolutionEnum)[number];

const providerPullRequestPayloadFields = {
  providerPullRequestId: z.string().min(1).max(255),
  number: z.number().int().positive(),
  headBranch: z.string().min(1).max(1_024),
  terminalHeadSha: z.string().regex(/^[0-9a-f]{7,64}$/i, "expected a Git object id"),
  mergeCommitSha: z
    .string()
    .regex(/^[0-9a-f]{7,64}$/i, "expected a Git object id")
    .nullable()
    .optional(),
  occurredAt: z.iso.datetime(),
} as const;

export const pullRequestMergedProviderPayloadSchema = z
  .object({
    ...providerPullRequestPayloadFields,
  })
  .strict();
export const pullRequestClosedProviderPayloadSchema = z
  .object({
    ...providerPullRequestPayloadFields,
  })
  .strict();

export type ProviderEventPayload = z.infer<typeof pullRequestMergedProviderPayloadSchema>;

export const providerEventPayloadSchemaByKind = {
  pull_request_merged: pullRequestMergedProviderPayloadSchema,
  pull_request_closed: pullRequestClosedProviderPayloadSchema,
} satisfies Record<ProviderEventKind, z.ZodType<ProviderEventPayload>>;

export function parseProviderEventPayload(
  eventKind: ProviderEventKind,
  payload: JsonValue,
): ProviderEventPayload {
  return providerEventPayloadSchemaByKind[eventKind].parse(payload);
}
