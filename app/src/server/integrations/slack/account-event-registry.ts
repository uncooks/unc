import { ensureRoutingProviders } from "../routing/providers";
import { jsonStringField, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import type { AccountSlackClientFactory, SlackAccountIntegrationRow } from "./client";
import { slackRoutingClientFactory } from "./routing-provider";

export interface SlackAccountEventContext {
  db: AppDb;
  integration: SlackAccountIntegrationRow;
  event: JsonObject;
  clientFactory: AccountSlackClientFactory;
  now?: () => Date;
}
type Handler = (context: SlackAccountEventContext) => Promise<void>;
const handlers = new Map<string, Handler>();

/** Non-content adapter events run after authenticated installation refresh, outside legacy intake. */
export function registerSlackAccountEventHandler(type: string, handler: Handler): void {
  if (!type || handlers.has(type)) throw new Error("slack_account_event_handler_duplicate");
  handlers.set(type, handler);
}
export async function dispatchSlackAccountEvent(
  db: AppDb,
  integration: SlackAccountIntegrationRow,
  event: JsonObject,
  options: { clientFactory?: AccountSlackClientFactory; now?: () => Date } = {},
): Promise<boolean> {
  ensureRoutingProviders();
  if (integration.disabledAt || !integration.healthCheckedAt || integration.healthError)
    return false;
  const handler = handlers.get(jsonStringField(event, "type") ?? "");
  if (!handler) return false;
  await handler({
    db,
    integration,
    event,
    clientFactory: options.clientFactory ?? slackRoutingClientFactory,
    ...(options.now ? { now: options.now } : {}),
  });
  return true;
}
