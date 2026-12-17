import type { z } from "zod";
import type { createLoopInput } from "@/server/trpc/routers/loop-input";
import type { seedProjectLoop } from "../routing/loop-publication";
import type { ForgeAutomation } from "@/lib/forge-automation";
import {
  forgeSeedSystemKey,
  type ForgeProvider,
  type ForgeRepository,
  type ForgeRemoteAuthorityConfig,
} from "./contracts";
import { FORGE_OWNER_RESOLVER } from "./routing-types";

export const CI_FOLLOWUP_TEMPLATE = "{payload.failureSummary}";

export interface ForgeSeedDefinition {
  definition: z.input<typeof createLoopInput>;
  options: NonNullable<Parameters<typeof seedProjectLoop>[3]>;
}

/** Authored definitions in publication order, including each CI upgrade. */
export function forgeSeedDefinitions(
  provider: ForgeProvider,
  project: { id: string },
  choices: ForgeAutomation,
  repository: ForgeRepository,
  config: ForgeRemoteAuthorityConfig,
  connectionKey: string,
  refreshUntouched?: boolean,
): ForgeSeedDefinition[] {
  const seeds: ForgeSeedDefinition[] = [];
  const collect = (
    definition: ForgeSeedDefinition["definition"],
    options: ForgeSeedDefinition["options"],
  ) => {
    seeds.push({ definition, options });
  };
  const createdBy = choices.runAsUserId;

  const standard = { id: choices.implementWorkflowId };
  const collab = { id: choices.converseWorkflowId };
  const subscriptionConfig = {
    ...config,
    repository: { host: repository.host, id: repository.id },
  };
  const systemKey = (suffix: string) =>
    forgeSeedSystemKey(provider, connectionKey, repository, suffix);
  const label = provider === "github" ? "GitHub" : "GitLab";
  // The settings list prints source and event under the name, so names state intent only.
  const renamed = (
    definition: ForgeSeedDefinition["definition"],
    version: number,
    name: string,
    key: string,
  ) => {
    collect(
      { ...definition, name },
      {
        refreshUntouched: refreshUntouched,
        systemKey: systemKey(key),
        enabled: true,
        version: version + 1,
        previous: { version, definition },
      },
    );
  };
  for (const event of ["comment.created", "issue.updated", "pr.updated", "review.submitted"])
    for (const intent of ["implement", "converse"] as const) {
      const workflow = intent === "implement" ? standard : collab;
      const definition = {
        projectId: project.id,
        name: `${label} @unc ${intent === "implement" ? "implement" : "(collab)"}${event === "comment.created" ? "" : event === "issue.updated" ? " — issue" : " — PR"}`,
        action: "create",
        runAsUserId: createdBy,
        workflowId: workflow.id,
        runtimeId: choices.runtimeId,
        runtimeRouting: "runtime",
        trigger: {
          provider,
          eventTypes: [`${provider}.${event}`],
          authorityConfig: subscriptionConfig,
          conditions: [{ path: "event.command.intent", op: "eq", value: intent }],
        },
        config: {
          title: event === "comment.created" ? "{event.text}" : "{payload.title}",
          brief: event === "comment.created" ? "{event.text}" : "{payload.body}",
          content: event === "comment.created" ? "{event.text}" : "{payload.body}",
          product: intent === "implement" ? "code" : "other",
          followups: {
            repeats: { enabled: false, message: "" },
            replies: { enabled: true, message: "{event.text}" },
          },
          channels: [{ triggerOrigin: true, result: true }],
        },
      } satisfies ForgeSeedDefinition["definition"];
      collect(definition, {
        refreshUntouched: refreshUntouched,
        systemKey: systemKey(`command:${event}:${intent}`),
        enabled: true,
        version: 1,
      });
      renamed(
        definition,
        1,
        intent === "implement" ? "@unc implement" : "@unc collab",
        `command:${event}:${intent}`,
      );
    }
  const labelDefinition = {
    projectId: project.id,
    name: `${label} Issue labeled unc`,
    action: "create",
    runAsUserId: createdBy,
    workflowId: standard.id,
    runtimeId: choices.runtimeId,
    runtimeRouting: "runtime",
    trigger: {
      provider,
      eventTypes: [`${provider}.issue.updated`],
      authorityConfig: subscriptionConfig,
      filter: { subject: { action: "labeled", label: "unc" } },
    },
    config: {
      title: "{payload.title}",
      brief: "{payload.body}",
      content: "{payload.body}",
      product: "code",
      followups: {
        repeats: { enabled: false, message: "" },
        replies: { enabled: true, message: "{event.text}" },
      },
      channels: [{ triggerOrigin: true, result: true }],
    },
  } satisfies ForgeSeedDefinition["definition"];
  collect(labelDefinition, {
    refreshUntouched: refreshUntouched,
    systemKey: systemKey("issue-label"),
    enabled: true,
    version: 1,
  });
  renamed(labelDefinition, 1, "Issue labeled unc", "issue-label");
  const renamedLabelDefinition = { ...labelDefinition, name: "Issue labeled unc" };
  const conditionedLabelDefinition = {
    ...renamedLabelDefinition,
    trigger: {
      provider,
      eventTypes: labelDefinition.trigger.eventTypes,
      authorityConfig: subscriptionConfig,
      conditions: [
        { path: "payload.action", op: "eq", value: "labeled" },
        { path: "payload.label", op: "eq", value: "unc" },
      ],
    },
  } satisfies ForgeSeedDefinition["definition"];
  collect(conditionedLabelDefinition, {
    refreshUntouched,
    systemKey: systemKey("issue-label"),
    enabled: true,
    version: 3,
    previous: { version: 2, definition: renamedLabelDefinition },
  });
  // GitLab reports an issue created with the label as `open`, without a label diff.
  collect(
    {
      ...conditionedLabelDefinition,
      trigger: {
        ...conditionedLabelDefinition.trigger,
        conditions: [
          { path: "payload.action", op: "in", value: ["labeled", "open"] },
          { path: "payload.label", op: "eq", value: "unc" },
        ],
      },
    },
    {
      refreshUntouched,
      systemKey: systemKey("issue-label"),
      enabled: true,
      version: 4,
      previous: { version: 3, definition: conditionedLabelDefinition },
    },
  );
  for (const event of [
    "comment.created",
    "review.submitted",
    "ci",
    "deployment",
    "release",
    "tag",
  ]) {
    const previousDefinition = {
      projectId: project.id,
      name: `${label} ${["pr.updated", "comment.created", "review.submitted"].includes(event) ? (provider === "github" ? "PR" : "MR") : "CI/deploy for task commits"} follow-up — ${event}`,
      action: "follow_up",
      runAsUserId: createdBy,
      trigger: {
        provider,
        eventTypes: [`${provider}.${event}`],
        authorityConfig: subscriptionConfig,
        ...(event === "pr.updated"
          ? {
              conditions: [
                {
                  path: "payload.action",
                  op: "in" as const,
                  value: [
                    "opened",
                    "reopened",
                    "synchronize",
                    "edited",
                    "open",
                    "reopen",
                    "update",
                    "approved",
                    "unapproved",
                    "approval",
                    "unapproval",
                  ],
                },
              ],
            }
          : {}),
      },
      config: {
        ownerResolver: FORGE_OWNER_RESOLVER,
        channelReplies: "{event.text}",
        messages: {
          [`${provider}.${event}`]:
            event === "pr.updated"
              ? "Pull request {payload.action}: {payload.title}\n\n{payload.body}"
              : event === "review.submitted"
                ? "Review {payload.reviewState}\n\n{payload.body}"
                : "{event.text}",
        },
        attachAsChannel: ["pr.updated", "comment.created", "review.submitted"].includes(event),
        afterClose: { mode: "reopen", ttlDays: 7 },
      },
    } satisfies z.input<typeof createLoopInput>;
    const definition =
      event === "ci"
        ? {
            ...previousDefinition,
            trigger: {
              ...previousDefinition.trigger,
              conditions: [{ path: "payload.outcome", op: "eq" as const, value: "failed" }],
            },
            config: {
              ...previousDefinition.config,
              messages: {
                [`${provider}.${event}`]:
                  "{event.text}\n\n{payload.failureSummary}\n\n{payload.uploadRefs}",
              },
              afterClose: { mode: "stop" as const, ttlDays: 0 },
            },
          }
        : provider === "gitlab" && event === "pr.updated"
          ? {
              ...previousDefinition,
              trigger: {
                ...previousDefinition.trigger,
                conditions: [
                  {
                    path: "payload.action",
                    op: "in" as const,
                    value: ["open", "reopen", "update"],
                  },
                ],
              },
            }
          : provider === "gitlab" && event === "review.submitted"
            ? {
                ...previousDefinition,
                config: {
                  ...previousDefinition.config,
                  messages: { [`${provider}.${event}`]: "{event.text}" },
                },
              }
            : previousDefinition;
    const upgraded =
      event === "ci" ||
      (provider === "gitlab" && ["pr.updated", "review.submitted"].includes(event));
    collect(definition, {
      refreshUntouched: refreshUntouched,
      systemKey: systemKey(`follow-up:${event}`),
      enabled: true,
      version: upgraded ? 2 : 1,
      ...(upgraded ? { previous: { version: 1, definition: previousDefinition } } : {}),
    });
    const name = ["pr.updated", "comment.created", "review.submitted"].includes(event)
      ? `${provider === "github" ? "PR" : "MR"} follow-up`
      : event === "ci"
        ? "CI failure follow-up"
        : `${event.charAt(0).toUpperCase()}${event.slice(1)} follow-up`;
    if (event === "ci") {
      // Advance through each authored seed version so untouched legacy seeds upgrade too.
      const logFirst = {
        ...definition,
        config: {
          ...definition.config,
          messages: {
            [`${provider}.${event}`]: "{payload.uploadRefs}\n\n{payload.failureSummary}",
          },
        },
      };
      collect(logFirst, {
        refreshUntouched: refreshUntouched,
        systemKey: systemKey(`follow-up:${event}`),
        enabled: true,
        version: 3,
        previous: { version: 2, definition },
      });
      renamed(logFirst, 3, name, `follow-up:${event}`);
      // The failure summary links every attachment itself, so nothing else is rendered.
      const renamedLogFirst = { ...logFirst, name };
      collect(
        {
          ...renamedLogFirst,
          config: {
            ...renamedLogFirst.config,
            messages: { [`${provider}.${event}`]: CI_FOLLOWUP_TEMPLATE },
          },
        },
        {
          refreshUntouched: refreshUntouched,
          systemKey: systemKey(`follow-up:${event}`),
          enabled: true,
          version: 5,
          previous: { version: 4, definition: renamedLogFirst },
        },
      );
    } else {
      renamed(definition, upgraded ? 2 : 1, name, `follow-up:${event}`);
      // Server wording is literal; only provider values are placeholders.
      const message =
        event === "deployment"
          ? "Deployment {payload.state} — environment {payload.environment}, commit {payload.headSha}\n{payload.url}"
          : event === "release"
            ? "Release {payload.tag} {payload.title} {payload.action}\n{payload.url}\n\n{payload.body}"
            : event === "tag"
              ? "Tag {payload.tag} {payload.action}, commit {payload.headSha}"
              : provider === "gitlab" && event === "review.submitted"
                ? "Review {payload.reviewState} by {event.subject.actorLogin} on MR #{payload.target.number}\n{payload.url}"
                : null;
      if (message !== null) {
        const renamedDefinition = { ...definition, name };
        const version = upgraded ? 3 : 2;
        collect(
          {
            ...renamedDefinition,
            config: {
              ...renamedDefinition.config,
              messages: { [`${provider}.${event}`]: message },
            },
          },
          {
            refreshUntouched: refreshUntouched,
            systemKey: systemKey(`follow-up:${event}`),
            enabled: true,
            version: version + 1,
            previous: { version, definition: renamedDefinition },
          },
        );
      }
    }
  }
  return seeds;
}
