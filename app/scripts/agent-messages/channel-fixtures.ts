import type { ChannelAttachmentRequestJson } from "@/server/db/json-types";
import { describeChannel, renderChannelAttachedBlock } from "@/server/engine/messages/channels";
import type { ForgeFrozenAuthority } from "@/server/integrations/forge/contracts";
import { forgeItemChannel, forgeItemLinks } from "@/server/integrations/forge/items";

const frozen: ForgeFrozenAuthority = {
  provider: "github",
  accountId: "account",
  config: { via: "pat", projectId: "project" },
  repository: {
    host: "github.com",
    id: "42",
    fullPath: "example/scheduler",
    url: "https://github.com/example/scheduler",
  },
  lifecycleRevision: null,
  accessRevision: null,
  secretId: "secret",
  secretUpdatedAt: "2026-11-20T12:00:00.000Z",
};
const item = { targetKind: "issue", number: 13 } as const;
const { channel, coordinates } = forgeItemChannel(frozen, item);
export const MANUAL_FORGE_CHANNEL = describeChannel(
  {
    id: "11111111-1111-4111-8111-111111111111",
    provider: channel.provider,
    kind: channel.kind,
    coordinates,
    result: channel.result,
    side: false,
    privacy: "public",
  },
  null,
);

export const MANUAL_FORGE_NOTICE = renderChannelAttachedBlock(MANUAL_FORGE_CHANNEL);
export const CHANNEL_ATTACHMENT_REQUEST: ChannelAttachmentRequestJson = {
  version: 1,
  messages: ["May I attach the issue about the scheduler retry budget?"],
  items: [
    {
      ...item,
      ...forgeItemLinks(frozen, item),
      host: coordinates.host,
      repoId: coordinates.repoId,
      provider: frozen.provider,
      title: "Bound scheduler retries",
    },
  ],
};
