import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";

export const WEBHOOK_HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/;
export const webhookHeaderNameSchema = z
  .string()
  .regex(WEBHOOK_HEADER_NAME, "Invalid HTTP header name")
  .transform((name) => name.toLowerCase());

export const webhookConfigSchema = z
  .object({
    authMode: z.enum(["static_header", "hmac_sha256"]),
    authHeaderName: webhookHeaderNameSchema,
    timestampHeaderName: webhookHeaderNameSchema.optional(),
    occurrenceIdSource: z
      .object({ kind: z.enum(["header", "template"]), value: z.string().min(1).max(2_000) })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.timestampHeaderName && config.authMode !== "hmac_sha256")
      ctx.addIssue({ code: "custom", message: "Timestamps require HMAC authentication" });
    if (config.timestampHeaderName === config.authHeaderName)
      ctx.addIssue({ code: "custom", message: "Signature and timestamp headers must differ" });
    if (
      config.occurrenceIdSource?.kind === "header" &&
      !webhookHeaderNameSchema.safeParse(config.occurrenceIdSource.value).success
    )
      ctx.addIssue({ code: "custom", message: "Invalid occurrence-id header" });
  });

export type WebhookConfig = z.infer<typeof webhookConfigSchema>;

/** Equal-length digests keep header comparison independent of the provided secret's length. */
function constantTimeEqual(left: string, right: string): boolean {
  return timingSafeEqual(
    createHash("sha256").update(left).digest(),
    createHash("sha256").update(right).digest(),
  );
}

/** Every endpoint lookup performs crypto work, including unknown and deleted endpoints. */
export function performWebhookDummyHmac(): void {
  createHmac("sha256", Buffer.alloc(32)).update("unc-webhook-endpoint").digest();
}

export function authenticateWebhook(
  request: Request,
  rawBody: string,
  config: WebhookConfig,
  secret: string,
  nowMs = Date.now(),
): boolean {
  const provided = request.headers.get(config.authHeaderName);
  if (config.authMode === "static_header")
    return constantTimeEqual(provided ?? "", secret) && provided !== null;
  const timestamp = config.timestampHeaderName
    ? request.headers.get(config.timestampHeaderName)
    : null;
  const body = config.timestampHeaderName ? `${timestamp ?? ""}.${rawBody}` : rawBody;
  const expected = createHmac("sha256", secret).update(body, "utf8").digest("hex");
  const digest = provided?.replace(/^sha256=/, "") ?? "";
  const signatureValid =
    constantTimeEqual(digest.toLowerCase(), expected) && /^[a-fA-F0-9]{64}$/.test(digest);
  if (!config.timestampHeaderName) return signatureValid;
  const seconds = timestamp !== null && /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : NaN;
  return (
    signatureValid && Number.isSafeInteger(seconds) && Math.abs(nowMs / 1_000 - seconds) <= 300
  );
}
