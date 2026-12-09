import { z } from "zod";

/** Maximum UTF-8 payload stored in one durable pending-input row. */
export const PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES = 256 * 1024;

export function pendingAgentInputPayloadBytes(payload: string): number {
  return Buffer.byteLength(payload, "utf8");
}

export function assertPendingAgentInputPayload(payload: string): void {
  const bytes = pendingAgentInputPayloadBytes(payload);
  if (bytes > PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES) {
    throw new RangeError(
      `pending agent input payload is ${String(bytes)} bytes; maximum is ${String(PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES)} bytes`,
    );
  }
}

export function validatedPendingAgentInput<const T extends { payload: string }>(value: T): T {
  assertPendingAgentInputPayload(value.payload);
  return value;
}

export const pendingAgentInputPayloadSchema = z
  .string()
  .min(1)
  .superRefine((payload, ctx) => {
    const bytes = pendingAgentInputPayloadBytes(payload);
    if (bytes > PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES) {
      ctx.addIssue({
        code: "too_big",
        maximum: PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES,
        origin: "string",
        inclusive: true,
        message: `pending agent input payload exceeds ${String(PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES)} UTF-8 bytes`,
      });
    }
  });
