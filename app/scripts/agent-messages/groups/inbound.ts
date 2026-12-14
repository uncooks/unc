import { normalizeWebhookOccurrence } from "@/server/integrations/webhook/provider";
import { createLoopInput, type LoopDefinition } from "@/server/trpc/routers/loop-input";
import type {
  LoopRevisionConfig,
  LoopCreateRevisionConfig,
  RenderedField,
} from "@/server/db/json-types";
import { slackSeedDefinitions } from "@/server/integrations/slack/seed-definitions";
import { forgeSeedDefinitions } from "@/server/integrations/forge/seed-definitions";
import { forgeConnectionKey, forgePayloadSchema } from "@/server/integrations/forge/contracts";
import { forgeEventFields } from "@/server/integrations/forge/normalize";
import { slackDmTitlePolicy } from "@/server/integrations/slack/dm-title-policy";
import { scheduleOccurrence } from "@/server/integrations/schedule/provider";
import type { InboxOccurrence, RoutingSubscription } from "@/server/integrations/routing/registry";
import { render, formatForAgent } from "@/server/integrations/routing/template-language/render";
import type { TemplateEnvironment } from "@/server/integrations/routing/template-language/paths";
import { composeTaskFieldForAgent } from "@/server/integrations/routing/agent-text";
import { routingMessageTemplate } from "@/server/integrations/routing/claim-profile";
import { renderDeliveryMessage } from "@/server/integrations/routing/message-render";
import { forgeRepository, forgeSample, SAMPLE_TIME } from "../inbound-fixtures";
import { sample, sourceEntry, renderReadFixture } from "../render-fixtures";
import type { Entry, Group, Variant } from "../types";

interface Seed {
  definition: Parameters<typeof createLoopInput.parse>[0];
  options: { systemKey: string; version?: number };
}
export interface SeedMessageField {
  key: string;
  template: string;
  active: boolean;
}
export function currentSeedDefinitions(): Seed[] {
  const slack = slackSeedDefinitions("project", "member", "workflow", "runtime", "connection");
  const forge = (["github", "gitlab"] as const).flatMap((provider) => {
    const repository = forgeRepository(provider),
      config = { via: "pat" as const, projectId: "project" };
    const connectionKey = forgeConnectionKey(provider, config);
    return forgeSeedDefinitions(
      provider,
      { id: "project" },
      {
        provider,
        connectionKey,
        host: repository.host,
        repositoryId: repository.id,
        runtimeId: "runtime",
        implementWorkflowId: "implement",
        converseWorkflowId: "converse",
        runAsUserId: "member",
      },
      repository,
      config,
      connectionKey,
    );
  });
  const current = new Map<string, Seed>();
  for (const seed of [...slack, ...forge]) current.set(seed.options.systemKey, seed);
  return [...current.values()];
}
function revisionConfig(definition: LoopDefinition): LoopRevisionConfig {
  const trigger = { ...definition.trigger, connectionKey: "fixture", payloadSchemas: {} };
  return definition.action === "create"
    ? { ...definition.config, action: "create", trigger }
    : { ...definition.config, action: "follow_up", trigger };
}
export function seedMessageFields(seed: Seed): SeedMessageField[] {
  const definition = createLoopInput.parse(seed.definition),
    config = revisionConfig(definition);
  const prefix = seed.options.systemKey;
  return config.action === "create"
    ? ["title", "brief", "content"]
        .map((field) => ({
          key: `${prefix}.config.${field}`,
          template: config[field as "title" | "brief" | "content"],
          active: true,
        }))
        .concat(
          (["repeats", "replies"] as const).map((row) => ({
            key: `${prefix}.config.followups.${row}.message`,
            template: config.followups[row].message,
            active: config.followups[row].enabled,
          })),
        )
    : [
        ...Object.entries(config.messages).map(([event, template]) => ({
          key: `${prefix}.config.messages[${event}]`,
          template,
          active: true,
        })),
        {
          key: `${prefix}.config.channelReplies`,
          template: config.channelReplies,
          active: config.attachAsChannel,
        },
      ];
}

export async function renderCreateFields(
  config: LoopCreateRevisionConfig,
  environment: TemplateEnvironment,
  trusted: boolean,
  dmInbox?: InboxOccurrence,
): Promise<Variant[]> {
  const fields: Record<"title" | "brief" | "content", RenderedField> = {
    title: render(config.title, environment, {
      mode: "plain",
      singleLine: true,
      maxLength: 200,
      trustedEventText: trusted,
    }),
    brief: await renderDeliveryMessage(renderReadFixture(), "delivery", config.brief, environment, {
      mode: "markdown",
      trustedEventText: trusted,
    }),
    content: await renderDeliveryMessage(
      renderReadFixture(),
      "delivery",
      config.content,
      environment,
      { mode: "markdown", trustedEventText: trusted },
    ),
  };
  const override = dmInbox
    ? slackDmTitlePolicy.initial?.(dmInbox, config, fields.title.text)
    : null;
  if (override != null)
    fields.title = { text: override, segments: [{ text: override, trusted: false }] };
  const task = {
    title: fields.title.text,
    brief: fields.brief.text,
    content: fields.content.text,
    integrationProvenance: {
      title: fields.title.segments,
      brief: fields.brief.segments,
      content: fields.content.segments,
    },
    loopRevisionId: "revision",
  };
  return (["title", "brief", "content"] as const).map((field) =>
    sample(
      `config.${field}${override != null && field === "title" ? " — DM title policy override" : ""}`,
      composeTaskFieldForAgent(task, field),
    ),
  );
}

export async function inboundGroup(): Promise<Group> {
  const entries: Entry[] = [];
  for (const seed of currentSeedDefinitions()) {
    const definition = createLoopInput.parse(seed.definition),
      config = revisionConfig(definition);
    const provider = definition.trigger.provider,
      event = definition.trigger.eventTypes[0];
    if (!event) throw new Error("Seed has no event type");
    const normalized =
      provider === "slack"
        ? null
        : forgeSample(provider === "github" ? "github" : "gitlab", event.replace(/^[^.]+\./, ""));
    const environment: TemplateEnvironment = normalized
      ? { event: normalized.envelope, payload: normalized.payload }
      : {
          event: {
            provider: "slack",
            type: event,
            text: "Please bound scheduler retries.",
            actor: { providerUserId: "U42", machine: false, isBot: false },
          },
          payload: { senderName: "Alice" },
        };
    const trusted = normalized
      ? !normalized.envelope.actor.machine && !normalized.envelope.actor.isBot
      : true;
    const variants: Variant[] = [];
    if (config.action === "create") {
      variants.push(...(await renderCreateFields(config, environment, trusted)));
      for (const row of ["repeats", "replies"] as const) {
        if (!config.followups[row].enabled) continue;
        const template = routingMessageTemplate(config, event, { followupRow: row });
        variants.push(
          sample(
            `config.followups.${row}.message`,
            formatForAgent(
              render(template, environment, { mode: "markdown", trustedEventText: trusted })
                .segments,
            ),
          ),
        );
      }
      if (provider === "slack" && event === "slack.dm_message") {
        const dm = {
          actor: { providerUserId: "U42", machine: false, isBot: false },
          envelope: { text: "Hi\nPlease bound scheduler retries." },
          payload: { senderName: "Alice" },
        } as object as InboxOccurrence;
        variants.push(
          ...(
            await renderCreateFields(config, { event: dm.envelope, payload: dm.payload }, true, dm)
          ).map((v) => ({ ...v, label: `Short DM: ${v.label}`, when: `Short DM: ${v.when}` })),
        );
        const longDm = {
          ...dm,
          envelope: { text: "Please bound scheduler retries." },
        } as object as InboxOccurrence;
        variants.push(
          ...(await renderCreateFields(config, environment, true, longDm)).map((v) => ({
            ...v,
            label: `Long DM: ${v.label}`,
            when: `Long DM: ${v.when}`,
          })),
        );
      }
    } else {
      variants.push(
        sample(
          `config.messages[${event}]`,
          formatForAgent(
            render(routingMessageTemplate(config, event), environment, {
              mode: "markdown",
              trustedEventText: trusted,
            }).segments,
          ),
        ),
      );
      const release = normalized ? forgePayloadSchema.safeParse(normalized.payload) : null;
      if (normalized && release?.success && release.data.kind === "release") {
        // Release notes are optional; the message still names the release.
        const payload = { ...release.data, body: "" };
        const bare = forgeEventFields(payload);
        variants.push(
          sample(
            `config.messages[${event}] (release without notes)`,
            formatForAgent(
              render(
                routingMessageTemplate(config, event),
                { event: { ...normalized.envelope, text: bare.text ?? "" }, payload },
                { mode: "markdown", trustedEventText: trusted },
              ).segments,
            ),
          ),
        );
      }
      if (config.attachAsChannel)
        variants.push(
          sample(
            "config.channelReplies",
            formatForAgent(
              render(
                routingMessageTemplate(config, event, { followupRow: "replies" }),
                environment,
                { mode: "markdown", trustedEventText: trusted },
              ).segments,
            ),
          ),
        );
    }
    for (const variant of variants) {
      const field = variant.label.split(" (")[0];
      if (field?.startsWith("config.")) variant.loopFields = [`${seed.options.systemKey}.${field}`];
    }
    const sourceModule = `server/integrations/${provider === "slack" ? "slack" : "forge"}/seed-definitions.ts`;
    entries.push(
      sourceEntry(
        `${definition.name} — ${event}`,
        sourceModule,
        `Seed version ${String(seed.options.version ?? 1)}.`,
        mergeIdenticalFields(variants),
        [
          sourceModule,
          "server/integrations/routing/materialize.ts",
          "server/integrations/routing/owner-delivery.ts",
        ],
      ),
    );
  }
  // DM chooser confirmation retains the revision for either creation or an existing-channel reply.
  const slackSeed = currentSeedDefinitions().find(
    (seed) => createLoopInput.parse(seed.definition).name === "Slack DM",
  );
  if (!slackSeed) throw new Error("Missing Slack seed");
  const slackConfig = revisionConfig(createLoopInput.parse(slackSeed.definition));
  if (slackConfig.action !== "create") throw new Error("Slack seed must create");
  const chooserInbox = {
    actor: { providerUserId: "U42", machine: false, isBot: false },
    envelope: { text: "Hi\nPlease bound scheduler retries." },
    payload: { senderName: "Alice" },
  } as object as InboxOccurrence;
  const chooserEnvironment = { event: chooserInbox.envelope, payload: chooserInbox.payload };
  entries.push(
    sourceEntry(
      "Slack chooser confirmation",
      "server/integrations/slack/seed-definitions.ts",
      "A DM choice retains the revision: create renders seed fields and DM title policy; an existing conversation renders its replies profile.",
      [
        ...(await renderCreateFields(slackConfig, chooserEnvironment, true, chooserInbox)),
        sample(
          "Existing conversation: config.followups.replies.message",
          formatForAgent(
            render(
              routingMessageTemplate(slackConfig, "slack.dm_message", { followupRow: "replies" }),
              chooserEnvironment,
              { mode: "markdown", trustedEventText: true },
            ).segments,
          ),
        ),
      ],
      ["server/integrations/slack/dm-chooser.ts"],
    ),
  );
  for (const provider of ["webhook", "schedule"] as const) {
    const definition = createLoopInput.parse({
      projectId: "project",
      name: `${provider} example`,
      action: "create",
      runAsUserId: "member",
      workflowId: "workflow",
      runtimeId: "runtime",
      trigger: {
        provider,
        eventTypes: [provider === "schedule" ? "tick" : "request"],
        authorityConfig: {},
      },
      config: {
        title: "Run {payload.job}",
        brief: "{payload.description}",
        content: "{payload.description}",
        followups: {
          repeats: { enabled: true, message: "Update: {payload.description}" },
          replies: { enabled: false, message: "" },
        },
      },
    });
    const config = revisionConfig(definition);
    if (config.action !== "create") throw new Error("Expected create");
    const scheduled =
      provider === "schedule"
        ? scheduleOccurrence(
            {
              id: "subscription",
              accountId: "account",
              connectionKey: "schedule",
              scheduleGeneration: 1,
            } as RoutingSubscription,
            new Date(SAMPLE_TIME),
            new Date(SAMPLE_TIME),
          )
        : null;
    const payload = { job: "retry-budget", description: "Check *retry* limits." };
    const normalized =
      scheduled ??
      normalizeWebhookOccurrence({
        subscription: {
          id: "subscription",
          accountId: "account",
          secretRevision: 1,
          endpointId: "endpoint",
        } as RoutingSubscription,
        config: { authMode: "static_header", authHeaderName: "x-token" },
        headers: new Headers(),
        rawBody: JSON.stringify(payload),
        payload,
        receivedAt: new Date(SAMPLE_TIME),
      });
    const environment = { event: normalized.envelope, payload: normalized.payload };
    if (scheduled) {
      config.title = "Scheduled {payload.nominalFireAt}";
      config.brief = "Run the scheduled retry audit.";
      config.content = "Run the scheduled retry audit.";
      config.followups.repeats.message = "Scheduled occurrence {payload.nominalFireAt}";
    }
    const variants = await renderCreateFields(config, environment, false);
    variants.push(
      sample(
        "config.followups.repeats.message (user-authored example)",
        formatForAgent(
          render(
            routingMessageTemplate(config, normalized.envelope.type, { followupRow: "repeats" }),
            environment,
            { mode: "markdown", trustedEventText: false },
          ).segments,
        ),
      ),
    );
    entries.push(
      sourceEntry(
        `${provider} create and continuation`,
        `server/integrations/${provider}/provider.ts`,
        "User-authored example loop, not a system seed. Machine event text and payload substitutions remain untrusted.",
        variants,
        [
          `server/integrations/${provider}/provider.ts`,
          "server/integrations/routing/explicit-target.ts",
        ],
      ),
    );
  }
  return {
    slug: "template-rendered-inbound-messages",
    title: "Template-rendered inbound messages",
    blurb:
      "Production seed fields and representative user-authored loops, rendered through creation provenance and continuation claim policy. Mapped human event.text is trusted; payload and machine insertions are not. Labels name loop fields; fields with identical output share one block (`a = b`), and disabled follow-up fields, which deliver nothing, are omitted.",
    entries,
  };
}

/** One block per distinct output: seed fields that render identically share a label. */
function mergeIdenticalFields(variants: Variant[]): Variant[] {
  const merged: Variant[] = [];
  for (const variant of variants) {
    const same = merged.find(
      (existing) =>
        existing.text === variant.text && existing.byteEncoding === variant.byteEncoding,
    );
    if (!same) {
      merged.push({ ...variant });
      continue;
    }
    const label = `${same.label} = ${variant.label}`;
    // `when` defaults to the label, and the renderer prints it only when it differs.
    if (same.when === same.label) same.when = label;
    same.label = label;
    same.loopFields = [...(same.loopFields ?? []), ...(variant.loopFields ?? [])];
  }
  return merged;
}
