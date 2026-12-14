import { z } from "zod";

export const PROVIDER_DISPATCH_MARGIN_MS = 5_000;
/** Includes all default Slack retries, capped sleeps, and request-body consumption. */
export const SLACK_PROVIDER_CALL_MAX_MS = 220_000;

export const providerDispatchOwnerSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("action_step"),
    id: z.string(),
    receiptId: z.string(),
    dispatchToken: z.string(),
  }),
  z.object({ kind: z.literal("canvas_import"), id: z.string(), leaseToken: z.string() }),
  z.object({ kind: z.literal("canvas_pull"), id: z.string(), leaseToken: z.string() }),
  z.object({
    kind: z.literal("canvas_work"),
    id: z.string(),
    bindingId: z.string(),
    leaseToken: z.string(),
  }),
  z.object({ kind: z.literal("member_merge"), id: z.string(), claimToken: z.string().optional() }),
  z.object({ kind: z.literal("effect"), id: z.string(), leaseToken: z.string() }),
  z.object({ kind: z.literal("outbox"), id: z.string(), claimToken: z.string() }),
  z.object({ kind: z.literal("webhook_registration"), id: z.string() }),
  z.object({ kind: z.literal("hook_cleanup"), id: z.string(), claimToken: z.string() }),
]);
export type ProviderDispatchOwner = z.infer<typeof providerDispatchOwnerSchema>;
export const providerDispatchLeaseSchema = z.object({
  owner: providerDispatchOwnerSchema,
  accountId: z.string(),
  projectId: z.string().nullable(),
  startedAt: z.iso.datetime(),
  deadlineAt: z.iso.datetime(),
});
export type ProviderDispatchLease = z.infer<typeof providerDispatchLeaseSchema> & {
  /** Process-local admission hint; SQL timestamps remain the dispatch authority. */
  monotonicDeadlineAt?: number;
};

/** Dependency-free constructor for runtime policy prototype registration. */
export class ProviderDispatchLeaseExpired extends Error {
  readonly code = "provider_dispatch_lease_expired";
  constructor() {
    super("Provider dispatch lease expired");
    this.name = "ProviderDispatchLeaseExpired";
  }
}
