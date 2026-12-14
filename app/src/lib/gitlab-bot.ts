/** Browser-safe GitLab bot copy and access-level names. */

/** GitLab Developer: the lowest level that can push, and the coverage threshold. */
export const GITLAB_DEVELOPER_ACCESS_LEVEL = 30;

export const GITLAB_BOT_NOT_A_BOT_MESSAGE =
  "Use a project or group access token, or a service account.";

/** Non-blocking project warning when the selected bot cannot manage webhooks. */
export const GITLAB_BOT_WEBHOOK_DENIED_MESSAGE =
  "The GitLab bot needs Maintainer to manage webhooks; events won't reach unc.";
export const GITLAB_BOT_WEBHOOK_DENIED_WARNING = "gitlab_bot_webhook_denied";

const ACCESS_LEVEL_NAMES: Record<number, string> = {
  5: "Minimal access",
  10: "Guest",
  15: "Planner",
  20: "Reporter",
  30: "Developer",
  40: "Maintainer",
  50: "Owner",
};

export function gitlabAccessLevelName(level: number): string {
  return ACCESS_LEVEL_NAMES[level] ?? `Level ${String(level)}`;
}

export function gitlabAccessCanPush(level: number): boolean {
  return level >= GITLAB_DEVELOPER_ACCESS_LEVEL;
}
