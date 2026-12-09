import { slackWriteWarningCodes, type SlackWriteWarningCode } from "@/lib/slack-write-warnings";
import type { SlackWriteEcho } from "./client";

export interface SlackWriteWarningContext {
  surface: "result_card" | "details_panel";
  method: "chat.postMessage" | "chat.update" | "entity.presentDetails";
  opId?: string;
  projectionId?: string;
}

/** Bounds on the raw warnings one log line carries. */
const RAW_WARNINGS_MAX = 10;
const RAW_WARNING_CHARS_MAX = 500;

/**
 * The only place raw Slack warning text is read. The log line carries the
 * codes and Slack's own strings, so an unmapped warning still names its cause;
 * only the codes return to the caller for storage and UI.
 */
export function logSlackWriteWarnings(
  context: SlackWriteWarningContext,
  echo: SlackWriteEcho,
): SlackWriteWarningCode[] {
  const codes = slackWriteWarningCodes(echo.warnings);
  if (codes.length > 0) {
    const rawWarnings = [...new Set(echo.warnings)]
      .slice(0, RAW_WARNINGS_MAX)
      .map((warning) => warning.slice(0, RAW_WARNING_CHARS_MAX));
    console.warn("[slack-work-object] write warnings", {
      ...context,
      warnings: codes,
      rawWarnings,
    });
  }
  return codes;
}
