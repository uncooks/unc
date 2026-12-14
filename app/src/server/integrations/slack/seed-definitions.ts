import type { seedProjectLoop } from "../routing/loop-publication";
export interface SlackSeedDefinition {
  definition: Parameters<typeof seedProjectLoop>[1];
  options: NonNullable<Parameters<typeof seedProjectLoop>[3]>;
}
/** Authored Slack seed definitions shared by publication and catalogue rendering. */
export function slackSeedDefinitions(
  projectId: string,
  createdBy: string,
  workflowId: string,
  runtimeId: string | null,
  connectionId: string,
): SlackSeedDefinition[] {
  const seeds: SlackSeedDefinition[] = [];
  const collect = (
    definition: SlackSeedDefinition["definition"],
    options: SlackSeedDefinition["options"],
  ) => {
    seeds.push({ definition, options });
  };
  for (const mode of ["mention", "dm"] as const) {
    collect(
      {
        projectId: projectId,
        name: mode === "mention" ? "Slack mention" : "Slack DM",
        action: "create",
        runAsUserId: createdBy,
        workflowId: workflowId,
        runtimeId,
        runtimeRouting: "runtime",
        trigger: {
          provider: "slack",
          eventTypes: [mode === "mention" ? "slack.mention" : "slack.dm_message"],
          authorityConfig: { connectionId: connectionId },
          conditions:
            mode === "mention" ? [{ path: "event.command.addressed", op: "eq", value: true }] : [],
        },
        config: {
          title: "{event.text}",
          brief: "{event.text}",
          content: "{event.text}",
          followups: {
            repeats: { enabled: false, message: "" },
            replies: { enabled: true, message: "{event.text}" },
          },
          channels: [{ triggerOrigin: true, result: true }],
        },
      },
      {
        systemKey: `slack:${connectionId}:${mode}`,
        version: mode === "dm" ? 2 : 1,
        enabled: true,
        enableUntouched: mode === "dm",
      },
    );
  }
  return seeds;
}
