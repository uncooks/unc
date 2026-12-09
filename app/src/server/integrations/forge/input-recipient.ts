import { resolveAddressedInputRecipient } from "../routing/address-recipient";
import type { IntegrationProvider } from "../routing/registry";
import { parseCommentAddressing } from "./comment-command";
import { forgePayloadSchema } from "./contracts";

/** Provider-authored comment text supplies addresses, never quoted/code examples. */
export const resolveForgeInputRecipient: NonNullable<
  IntegrationProvider["resolveInputRecipient"]
> = async (tx, { inbox, task, coordinatorId }) => {
  const payload = forgePayloadSchema.safeParse(inbox.payload);
  if (!payload.success || payload.data.kind !== "comment")
    return { addressed: false, agentId: null };
  return resolveAddressedInputRecipient(tx, {
    tokens: parseCommentAddressing(payload.data.body),
    task,
    coordinatorId,
  });
};
