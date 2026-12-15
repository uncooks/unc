import {
  providerOpResultSchemas,
  type CommandAckMessage,
  type RuntimeCommandBody,
} from "./protocol";

/** Verification ACKs carry only validated evidence or a fixed, inconclusive refusal. */
export function safeGitPatVerificationAck(
  command: RuntimeCommandBody,
  ack: CommandAckMessage,
): CommandAckMessage {
  if (command.type !== "ProviderOp" || command.op.type !== "verifyGitPatRepository") return ack;
  const { v, kind, commandId, accepted } = ack;
  if (!accepted) return { v, kind, commandId, accepted, error: "Git PAT verification rejected" };
  const result = providerOpResultSchemas.verifyGitPatRepository.safeParse(ack.result);
  return {
    v,
    kind,
    commandId,
    accepted,
    ...(result.success && result.data.ok ? { result: result.data } : {}),
  };
}
