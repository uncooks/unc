import { z } from "zod";

// Keep the shared bounds here so the durable schema does not load the event parser
// and its routing dependencies during initialization.
/** Each considered link costs database and provider reads; cap distinct accepted links. */
export const MAX_LINKS = 5;

/** A longer pasted link is dropped on its own so it cannot invalidate its siblings. */
export const MAX_LINK_URL_LENGTH = 2048;

const fence = {
  lifecycleRevision: z.number().int().nonnegative(),
  accessRevision: z.number().int().nonnegative(),
};

/** Authenticated state projection. No tokens, private URLs or free-form diagnostics. */
export const slackStatePayloadSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("app_uninstalled"), ...fence }),
  z.object({ type: z.literal("tokens_revoked"), botUserIds: z.array(z.string()), ...fence }),
  z.object({
    type: z.enum(["channel_rename", "group_rename"]),
    channelId: z.string().min(1),
    name: z.string().nullable(),
    ...fence,
  }),
  z.object({
    type: z.enum([
      "channel_archive",
      "group_archive",
      "channel_deleted",
      "group_deleted",
      "channel_left",
      "group_left",
      "channel_unarchive",
      "group_unarchive",
    ]),
    channelId: z.string().min(1),
    ...fence,
  }),
  z.object({
    type: z.literal("member_left_channel"),
    channelId: z.string().min(1),
    userId: z.string().min(1),
    ...fence,
  }),
  z.object({ type: z.literal("user_change"), userId: z.string().min(1), ...fence }),
  z.object({ type: z.literal("team_join"), userId: z.string().min(1), ...fence }),
  z.object({
    type: z.enum(["subteam_created", "subteam_updated", "subteam_members_changed"]),
    ...fence,
  }),
  z.object({
    type: z.literal("link_shared"),
    channelId: z.string().min(1),
    userId: z.string().min(1),
    messageTs: z.string().min(1),
    /** Exact accepted own-entity URLs; the `chat.unfurl` map is keyed by these strings. */
    urls: z.array(z.string().min(1).max(MAX_LINK_URL_LENGTH)).min(1).max(MAX_LINKS),
    ...fence,
  }),
  z.object({
    type: z.literal("app_rate_limited"),
    minute: z.number().int().nonnegative().nullable(),
    ...fence,
  }),
]);

/** @public Slack processor tests type inbox payloads through an import() type expression. */
export type SlackStatePayload = z.infer<typeof slackStatePayloadSchema>;
