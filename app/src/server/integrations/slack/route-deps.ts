import { getDb } from "@/server/db/client";
import type { SlackAfter, SlackIngressDeps } from "./ingress";
import { slackRoutingClientFactory } from "./routing-provider";

/** Shared authenticated ingress dependencies for both Slack HTTP routes. */
export function slackRouteDeps(after: SlackAfter): SlackIngressDeps {
  return { db: getDb(), after, pressClientFactory: slackRoutingClientFactory };
}
