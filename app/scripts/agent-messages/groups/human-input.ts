import {
  formatChannelContextBundle,
  formatSlackInitialThreadContext,
  formatSlackSharedMessage,
  formatUiUserMessage,
  formatUserChatInput,
} from "@/server/engine/messages";
import { formatIntegrationInputSource } from "@/server/engine/messages/channels";
import { MANUAL_FORGE_CHANNEL, MANUAL_FORGE_NOTICE } from "../channel-fixtures";
import { AT_MS, USER_WIRE } from "../fixtures";
import type { Group } from "../types";

const INBOUND_TEXT = "Can the retry budget land this week, or does the scheduler work block it?";
const CHAT_EVENT = {
  createdAt: new Date(AT_MS),
  payload: { type: "UserChat" as const, userId: "member", text: INBOUND_TEXT },
};
export const HUMAN_INPUT_GROUP: Group = {
  slug: "human-input-crossing-the-pty",
  title: "Human input crossing the PTY",
  blurb:
    "Text a person typed, on its way into an agent's terminal. The recurring decision here is whether to fence it. A signed-in account member is the same authority the agent already works under, so their words are attributed and left plain. A stranger in a Slack workspace is not, so their words are wrapped in markers and labelled untrusted.",
  entries: [
    {
      symbol: "formatIntegrationInputSource",
      module: "channels.ts",
      onBarrel: false,
      what: "The server-authored source line preceding integration input, including a posting warning for closed channels and a privacy marker for owner-only sources.",
      senders: [
        "server/integrations/routing/mailbox.ts",
        "server/integrations/routing/mutations.ts",
      ],
      recipient: "the agent receiving an integration delivery",
      trigger: "an external occurrence is admitted into an existing task",
      branches: [
        {
          id: "B1",
          when: "an authorized member authored the message",
          source: "#formatIntegrationInputSource",
        },
        {
          id: "B2",
          when: "an external bot authored the message",
          source: "#formatIntegrationInputSource",
        },
        { id: "B3", when: "a machine event occurred", source: "#formatIntegrationInputSource" },
        {
          id: "B4",
          when: "the source is a closed task channel",
          source: "#formatIntegrationInputSource",
        },
        {
          id: "B5",
          when: "the source is an active task channel",
          source: "#formatIntegrationInputSource",
        },
        {
          id: "B6",
          when: "the source is outside the task channels (message)",
          source: "#formatIntegrationInputSource",
        },
        {
          id: "B7",
          when: "the source is outside the task channels (event)",
          source: "#formatIntegrationInputSource",
        },
      ],
      variants: [
        {
          label: "Member on a task channel",
          when: "the sender is a mapped member and the arrival channel is active",
          covers: ["B1", "B5"],
          text: formatIntegrationInputSource({
            sender: { kind: "member", handle: USER_WIRE },
            provider: "github",
            arrival: { channelId: MANUAL_FORGE_CHANNEL.id, closed: false },
            ownerOnly: false,
          }),
        },
        {
          label: "Owner-only source",
          when: "an authorized source channel is private",
          covers: ["B1", "B5"],
          text: formatIntegrationInputSource({
            sender: { kind: "member", handle: USER_WIRE },
            provider: "github",
            arrival: { channelId: MANUAL_FORGE_CHANNEL.id, closed: false },
            ownerOnly: true,
          }),
        },
        {
          label: "Closed source channel",
          when: "the arrival channel is closed",
          covers: ["B1", "B4"],
          text: formatIntegrationInputSource({
            sender: { kind: "member", handle: USER_WIRE },
            provider: "github",
            arrival: { channelId: MANUAL_FORGE_CHANNEL.id, closed: true },
            ownerOnly: false,
          }),
        },
        {
          label: "No task channel",
          when: "no unique active or closed arrival channel belongs to the task",
          covers: ["B1", "B6"],
          text: formatIntegrationInputSource({
            sender: { kind: "member", handle: USER_WIRE },
            provider: "github",
            arrival: null,
            ownerOnly: false,
          }),
        },
        {
          label: "Bot message",
          when: "a sponsored bot message arrives on a task channel",
          covers: ["B2", "B5"],
          text: formatIntegrationInputSource({
            sender: { kind: "bot" },
            provider: "slack",
            arrival: { channelId: MANUAL_FORGE_CHANNEL.id, closed: false },
            ownerOnly: false,
          }),
        },
        {
          label: "Machine event on a channel",
          when: "the machine event matches a task channel",
          covers: ["B3", "B5"],
          text: formatIntegrationInputSource({
            sender: { kind: "event", eventType: "github.ci" },
            provider: "github",
            arrival: { channelId: MANUAL_FORGE_CHANNEL.id, closed: false },
            ownerOnly: false,
          }),
        },
        {
          label: "Machine event outside task channels",
          when: "the machine event has no arrival channel",
          covers: ["B3", "B7"],
          text: formatIntegrationInputSource({
            sender: { kind: "event", eventType: "webhook.request" },
            provider: "webhook",
            arrival: null,
            ownerOnly: false,
          }),
        },
      ],
    },
    {
      symbol: "formatChannelContextBundle",
      module: "slack.ts",
      onBarrel: true,
      what: "Earlier task-channel discussion, fenced as untrusted, delivered ahead of the current sender's message.",
      senders: [
        "server/integrations/routing/channel-context.ts",
        "server/integrations/routing/owner-delivery.ts",
      ],
      recipient: "the coordinator receiving an integration delivery",
      trigger: "an inbound channel message arrives with unconsumed channel context",
      branches: [
        {
          id: "B1",
          when: "messages or text were omitted from the bounded excerpt",
          source: "#formatChannelContextBundle",
        },
      ],
      variants: [
        {
          label: "Bounded excerpt",
          when: "older messages were omitted",
          covers: ["B1"],
          text: formatChannelContextBundle({
            lines: ["U024BE7LH: Is the retry budget configurable?", "U0G9QF9C6: Not yet."],
            omittedCount: 3,
            truncated: true,
          }),
        },
      ],
    },
    {
      symbol: "formatSlackInitialThreadContext",
      module: "slack.ts",
      onBarrel: true,
      what: "Frozen preceding discussion for a task summoned inside an existing Slack thread.",
      senders: ["server/integrations/slack/enrich.ts"],
      recipient: "the initial coordinator through the task content",
      trigger: "a threaded mention creates a task",
      notes: [
        "`server/integrations/slack/enrich.ts#precedingThreadContext` sets `truncated` when message/text/page bounds or best-effort reads omit context, or more than 30 messages were collected. `formatSlackInitialThreadContext` appends the bounded-excerpt notice when `input.truncated` is true.",
      ],
      branches: [
        {
          id: "B1",
          when: "`input.truncated` is true (the bounded excerpt omits messages or text)",
          source: "#formatSlackInitialThreadContext",
        },
      ],
      variants: [
        {
          label: "Complete preceding discussion",
          when: "the discussion fits within the enrichment bounds",
          covers: [],
          text: formatSlackInitialThreadContext({
            lines: ["U04ABC: Serialize updates under the destination lock."],
            truncated: false,
          }),
        },
        {
          label: "Bounded preceding discussion",
          when: "messages or text are omitted",
          covers: ["B1"],
          text: formatSlackInitialThreadContext({
            lines: ["U04ABC: Serialize updates under the destination lock."],
            truncated: true,
          }),
        },
      ],
    },
    {
      symbol: "formatUiUserMessage",
      module: "followup.ts",
      onBarrel: true,
      what: "A message typed into the task chat. Attributed with sender and time: this came from an account member with project access, and a task with several people in it still needs to know which of them spoke.",
      senders: ["server/engine/messages/followup.ts"],
      recipient: "the task's coordinator",
      trigger: "a user sends a message in the unc task chat",
      branches: [
        {
          id: "B1",
          when: "`options.resultReview` is true (a submitted Result attempt owns the task's review)",
          source: "#formatUiUserMessage",
        },
      ],
      notes: [
        "The header identifies UI input without advertising a Slack destination. Outbound provider delivery requires a current core channel and subscription.",
        "The composer sets `resultReview` while the task is in assess with a Result attempt owning review: the chat keeps that review, so the note tells the coordinator only a change to the Result's frozen inputs reopens execution.",
      ],
      variants: [
        {
          label: "UI message",
          when: "always",
          covers: [],
          text: formatUiUserMessage(USER_WIRE, INBOUND_TEXT, AT_MS),
        },
        {
          label: "UI message during Result review",
          when: "a submitted Result attempt owns the task's review",
          covers: ["B1"],
          text: formatUiUserMessage(USER_WIRE, INBOUND_TEXT, AT_MS, {
            resultReview: true,
          }),
        },
      ],
    },
    {
      symbol: "formatUserChatInput",
      module: "followup.ts",
      onBarrel: true,
      what: "Coordinator chat uses its durable UserChat event, including any notice for channels attached with the message.",
      senders: [
        "server/engine/chat-retry.ts",
        "server/engine/followup-repair.ts",
        "server/trpc/routers/task-orchestration.ts",
      ],
      recipient: "the task's coordinator",
      trigger: "coordinator-addressed UI chat is delivered, retried or carried into a follow-up",
      branches: [
        {
          id: "B1",
          when: "the UserChat event carries an attachment notice",
          source: "#formatUserChatInput",
        },
      ],
      notes: ["Chat for workers or people only uses a separate coordinator attachment notice."],
      variants: [
        {
          label: "Coordinator chat without an attachment",
          when: "the event has no new channel notice",
          covers: [],
          text: formatUserChatInput(CHAT_EVENT, USER_WIRE),
        },
        {
          label: "Coordinator chat with a new forge attachment",
          when: "the user attached a forge item with the message",
          covers: ["B1"],
          text: formatUserChatInput(
            {
              ...CHAT_EVENT,
              payload: {
                ...CHAT_EVENT.payload,
                attachedChannelIds: [MANUAL_FORGE_CHANNEL.id],
                channelAttachmentNotice: MANUAL_FORGE_NOTICE,
              },
            },
            USER_WIRE,
          ),
        },
      ],
    },
    {
      symbol: "formatSlackSharedMessage",
      module: "slack.ts",
      onBarrel: true,
      what: "A Slack message quoted from somewhere else, forwarded into the conversation.",
      senders: ["server/integrations/slack/blocks.ts"],
      recipient: "the conversation's coordinator",
      trigger: "a user shares a message from another Slack conversation",
      notes: [
        "`server/integrations/slack/blocks.ts#renderSharedMessages` sets `truncatedAt` to `SHARED_MESSAGE_TEXT_MAX` when the raw shared body exceeds that bound, otherwise null. `formatSlackSharedMessage` appends its notice exactly when `input.truncatedAt !== null` (independently of the channel).",
      ],
      branches: [
        { id: "B1", when: "a known channel is named", source: "#formatSlackSharedMessage" },
        {
          id: "B2",
          when: "`input.truncatedAt !== null` appends a truncation notice",
          source: "#formatSlackSharedMessage",
        },
      ],
      variants: [
        {
          label: "Shared from a known channel",
          when: "`channel` is set",
          covers: ["B1"],
          text: formatSlackSharedMessage({
            who: "Robin Vale",
            channel: "#platform",
            body: "We are freezing scheduler changes until the migration lands.",
            truncatedAt: null,
          }),
        },
        {
          label: "Shared from an unknown channel",
          when: "`channel` is null",
          covers: ["B2"],
          text: formatSlackSharedMessage({
            who: "Robin Vale",
            channel: null,
            body: "We are freezing scheduler changes until the migration lands.",
            truncatedAt: 12000,
          }),
        },
      ],
    },
  ],
};
