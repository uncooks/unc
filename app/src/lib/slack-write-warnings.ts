/**
 * Stable codes for warnings Slack attaches to a successful write.
 *
 * Slack's warning text is provider response text: it never reaches storage or
 * UI, only these codes do. The write-warnings log line carries both.
 */
export const SLACK_WRITE_WARNING_CODES = [
  "rich_preview_type_unsupported",
  "provider_warning",
] as const;

export type SlackWriteWarningCode = (typeof SLACK_WRITE_WARNING_CODES)[number];

export const SLACK_WRITE_WARNING_COPY: Record<SlackWriteWarningCode, string> = {
  rich_preview_type_unsupported:
    "Slack reported that the app does not declare the Task Work Object type, so the card may show as plain text. Update the Slack app from the current manifest.",
  provider_warning: "Slack accepted the card with a warning.",
};

export function slackWriteWarningCodes(
  raw: readonly string[] | undefined,
): SlackWriteWarningCode[] {
  const codes = new Set<SlackWriteWarningCode>();
  for (const warning of raw ?? []) {
    codes.add(
      /does not support rich preview type/i.test(warning)
        ? "rich_preview_type_unsupported"
        : "provider_warning",
    );
  }
  return [...codes].sort();
}

export function slackWriteWarningCopy(codes: readonly SlackWriteWarningCode[]): string {
  return codes.map((code) => SLACK_WRITE_WARNING_COPY[code]).join(" ");
}
