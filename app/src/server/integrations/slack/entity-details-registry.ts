import { ensureRoutingProviders } from "../routing/providers";
import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import {
  isSlackUserId,
  defaultAccountSlackClientFactory,
  type AccountSlackClientFactory,
  type SlackAccountIntegrationRow,
  type SlackClient,
} from "./client";

export interface SlackCoreEntityDetailsRequest {
  user: string;
  triggerId: string;
  externalRef: { id: string; type: string };
  channel: string | null;
  messageTs: string | null;
  threadTs: string | null;
  entityUrl: string | null;
  appUnfurlUrl: string | null;
  userLocale: string | null;
}
export interface SlackCoreEntityDetailsContext {
  db: AppDb;
  integration: SlackAccountIntegrationRow;
  request: SlackCoreEntityDetailsRequest;
  client(): SlackClient;
}
export type SlackCoreEntityDetailsHandler = (input: SlackCoreEntityDetailsContext) => Promise<void>;
const handlers = new Map<string, SlackCoreEntityDetailsHandler>();
/** Feature modules own their linked-user, exact entity and channel authorization. */
export function registerSlackEntityDetailsHandler(
  type: string,
  handler: SlackCoreEntityDetailsHandler,
): void {
  if (!type || handlers.has(type)) throw new Error("slack_entity_details_handler_duplicate");
  handlers.set(type, handler);
}
export async function dispatchSlackEntityDetails(
  db: AppDb,
  integration: SlackAccountIntegrationRow,
  event: JsonObject,
  clientFactory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
): Promise<void> {
  if (integration.disabledAt || event.type !== "entity_details_requested") return;
  ensureRoutingProviders();
  const ref = event.external_ref && isJsonObject(event.external_ref) ? event.external_ref : null;
  const user = jsonStringField(event, "user");
  const triggerId = jsonStringField(event, "trigger_id");
  const id = ref ? jsonStringField(ref, "id") : null;
  const type = ref ? jsonStringField(ref, "type") : null;
  const handler = type ? handlers.get(type) : null;
  if (!handler || !type || !id || !user || !isSlackUserId(user) || !triggerId) return;
  await handler({
    db,
    integration,
    request: {
      user,
      triggerId,
      externalRef: { id, type },
      channel: jsonStringField(event, "channel"),
      messageTs: jsonStringField(event, "message_ts"),
      threadTs: jsonStringField(event, "thread_ts"),
      entityUrl: jsonStringField(event, "entity_url"),
      appUnfurlUrl: jsonStringField(event, "app_unfurl_url"),
      userLocale: jsonStringField(event, "user_locale"),
    },
    client: () => clientFactory(integration),
  });
}
