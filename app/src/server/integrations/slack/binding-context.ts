import type { SlackBindingContext } from "@/server/integrations/slack/access";
import { flattenSlackBindingContext, type IntegrationRow } from "./client";

/** Build the client boundary row after the live binding access gate. */
export function slackClientIntegration(context: SlackBindingContext): IntegrationRow {
  return flattenSlackBindingContext(context);
}
