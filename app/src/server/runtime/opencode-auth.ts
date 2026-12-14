/**
 * Control-plane side of `opencode auth`.
 *
 * Every credential op is one runtime command whose answer rides
 * `CommandAck.result`, so the whole flow works from settings with no agent
 * running. Credentials are pass-through: nothing is persisted here, and a
 * result carries only what a provider list needs.
 *
 * Catalog changes arrive separately through AdapterCatalogUpdated.
 */
import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import type { AppDb } from "@/server/db/client";
import type { SealedEnvelope } from "@/lib/sealed-secret";
import {
  OPENCODE_AUTH_TIMEOUT_MS,
  opencodeAuthCommand,
  sendRuntimeCommand,
} from "@/server/runtime/commands";
import {
  authorityForRuntime,
  isRuntimeConnected,
  runtimeHasCapability,
} from "@/server/runtime/connection";
import { runtimeUnavailableMessage } from "@/server/runtime/presence";
import { OPENCODE_AUTH_CAPABILITY, type OpencodeAuthOp } from "@/server/runtime/protocol";
import type { AppDbOrTx } from "@/server/runtime/session-authority";

/**
 * Refuse before anything reaches the wire.
 *
 * The capability check is not redundant with `sendRuntimeCommand`'s: that one
 * throws `CommandNotDispatchedError`, which reads as an internal fault. A
 * runtime whose host has no opencode binary is a configuration fact, and
 * saying so is the useful answer.
 */
export async function assertOpencodeAuthReady(db: AppDbOrTx, runtimeId: string): Promise<void> {
  if (!isRuntimeConnected(runtimeId)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: await runtimeUnavailableMessage(db, runtimeId, "Runtime is not connected"),
    });
  }
  if (!runtimeHasCapability(runtimeId, OPENCODE_AUTH_CAPABILITY)) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "This runtime cannot manage opencode credentials: it needs the opencode CLI installed, a repos directory, and Linux",
    });
  }
}

/**
 * Send one credential op and parse its result with the op's own schema.
 *
 * `commandAckSchema.result` is a generic record and validates nothing, so the
 * parse here is the only thing standing between a runtime's answer and the
 * UI. A result that does not match is an error rather than a silent partial:
 * every one of these answers drives a credential decision.
 */
export async function dispatchOpencodeAuth<S extends z.ZodType>(
  _db: AppDb,
  runtimeId: string,
  op: OpencodeAuthOp,
  sealedEnv: Record<string, SealedEnvelope>,
  schema: S,
): Promise<z.infer<S>> {
  // Capture the owning session before dispatch.
  const authority = authorityForRuntime(runtimeId);
  const ack = await sendRuntimeCommand(
    runtimeId,
    opencodeAuthCommand(op, sealedEnv),
    OPENCODE_AUTH_TIMEOUT_MS,
    authority ?? undefined,
  );
  const parsed = schema.safeParse(ack.result ?? {});
  if (!parsed.success) {
    throw new TRPCError({
      code: "INTERNAL_SERVER_ERROR",
      message: "Runtime returned an unrecognised opencode auth result",
    });
  }
  return parsed.data;
}
