import { resolveAddressedInputRecipient } from "../routing/address-recipient";
import { isJsonObject } from "@/lib/json-value";
import type { IntegrationProvider } from "../routing/registry";
import { parseSlackAddressing } from "./blocks";
import { loadSlackAccountIntegration } from "./provider-storage";

/** Preserve Slack's ordered, first-resolving @role/@unc addressing without owning side-channel policy. */
export const resolveSlackInputRecipient: NonNullable<
  IntegrationProvider["resolveInputRecipient"]
> = async (tx, { inbox, task, coordinatorId }) => {
  const installation = await loadSlackAccountIntegration(tx, inbox.connectionKey);
  if (!installation || installation.accountId !== inbox.accountId)
    return { addressed: false, agentId: null };
  const payload = isJsonObject(inbox.payload) ? inbox.payload : null;
  const candidate = payload?.message ?? null;
  const message = isJsonObject(candidate) ? candidate : null;
  const { tokens } = parseSlackAddressing({
    botUserId: installation.botUserId,
    message: {
      text: typeof message?.text === "string" ? message.text : (inbox.envelope.text ?? ""),
      ...(message?.blocks ? { blocks: message.blocks } : {}),
    },
  });
  return resolveAddressedInputRecipient(tx, { tokens, task, coordinatorId });
};
