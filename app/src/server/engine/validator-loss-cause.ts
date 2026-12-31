import type { agents } from "@/server/db/schema";
import { describeAgentErrorState } from "@/lib/agent-error-copy";
import { FORK_SETUP_FAILED_STOP_REASON } from "@/server/db/lifecycle";
import type { RuntimeSignal } from "@/server/runtime/protocol";

/** What a lost pass records about its validator. */
export type ValidatorLossCode = "validator_stopped" | "validator_session_lost";

export interface ValidatorLossCause {
  /** Completes "Validation could not complete because …". */
  reason: string;
  code: ValidatorLossCode;
}

type LossValidator = Pick<
  typeof agents.$inferSelect,
  | "state"
  | "shutdownRequestedAt"
  | "dreamingRequestedAt"
  | "stopReason"
  | "lastErrorKind"
  | "errorType"
  | "lastErrorMessage"
  | "retryNotBefore"
>;

type RuntimeExit = Pick<
  Extract<RuntimeSignal, { type: "AgentExited" }>,
  "exitReason" | "exitCode" | "signal"
>;

/**
 * Why a validator's running passes are lost. The coordinator's stop comes
 * first: its marker commits before the stop is sent, so whichever settlement
 * runs first finds it, and the exit it causes is not the cause.
 */
export function validatorLossCause(
  /** The validator row at the lost generation, or null when it is gone or replaced. */
  validator: LossValidator | null,
  evidence: {
    stated?: { reason: string; code?: ValidatorLossCode };
    exit?: RuntimeExit;
  } = {},
): ValidatorLossCause {
  if (validator !== null && isCoordinatorStop(validator))
    return { reason: "the coordinator stopped the validator", code: "validator_stopped" };
  if (evidence.stated !== undefined)
    return {
      reason: evidence.stated.reason,
      code: evidence.stated.code ?? "validator_session_lost",
    };
  if (validator?.state === "errored")
    return {
      reason: `the validator agent errored: ${describeAgentErrorState(validator)}`,
      code: "validator_session_lost",
    };
  const { exit } = evidence;
  if (exit?.exitReason === "error" && (exit.signal !== null || exit.exitCode !== null))
    return {
      reason: `the validator agent exited with ${exit.signal !== null ? `signal ${exit.signal}` : `code ${String(exit.exitCode)}`}`,
      code: "validator_session_lost",
    };
  return { reason: "the validator agent became unavailable", code: "validator_session_lost" };
}

/** A failed fork setup sets the same marker without anyone stopping the validator. */
function isCoordinatorStop(validator: LossValidator): boolean {
  return (
    validator.shutdownRequestedAt !== null &&
    validator.dreamingRequestedAt === null &&
    validator.stopReason !== FORK_SETUP_FAILED_STOP_REASON
  );
}

export function validatorLossMessage(cause: ValidatorLossCause): string {
  return `Validation could not complete because ${cause.reason.replace(/\.$/, "")}.`;
}
