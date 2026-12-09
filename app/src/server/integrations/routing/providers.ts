import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { registerHandoffNotices } from "@/server/engine/handoff-notices";
import { registerForgeRoutingProvider } from "../forge/routing-provider";
import { registerTriggerHeadE2eProvider } from "./trigger-head-e2e";
import { registerRoutingStage } from "./processor";
import { routeInputMutation } from "./mutations";
import { routeCapabilityPress } from "./capabilities";
import { routeAwaitingDecision } from "./decisions";
import { installationAuthority } from "./authority/installation";
import { registerAuthorityKind } from "./registry";
import { registerWebhookSubscriptionAuthority } from "./authority/webhook-subscription";
import { registerOutgoingWebhookProvider } from "../outgoing-webhook/provider";
import { registerSlackRoutingProvider } from "../slack/routing-provider";
import { registerScheduleProvider } from "../schedule/provider";
import { registerWebhookProvider } from "../webhook/provider";

import { registerAttachmentRoutingStage } from "./attachments";

import { registerPendingRootRouting } from "./pending-root";

let registered = false;
let registering = false;

/** The sole built-in routing registration site; authority kinds precede providers. */
export function ensureRoutingProviders(): void {
  if (registering) return;
  registering = true;
  try {
    registerBuiltIns();
  } finally {
    registering = false;
  }
}

function registerBuiltIns(): void {
  if (e2eFixturesEnabled()) registerTriggerHeadE2eProvider();
  if (registered) return;
  registerHandoffNotices();
  registerAuthorityKind(installationAuthority);
  registerWebhookSubscriptionAuthority();
  registerWebhookProvider();
  registerScheduleProvider();
  registerOutgoingWebhookProvider();
  registerSlackRoutingProvider();
  registerForgeRoutingProvider("github");
  registerForgeRoutingProvider("gitlab");
  registerAttachmentRoutingStage();
  registerPendingRootRouting();
  registerRoutingStage("input_mutation", routeInputMutation);
  registerRoutingStage("capability_press", routeCapabilityPress);
  registerRoutingStage("decision", routeAwaitingDecision);
  registered = true;
}
