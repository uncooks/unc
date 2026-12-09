import { isJsonObject, jsonStringField, type JsonObject } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { loadSlackAccountIntegration } from "./provider-storage";
import {
  asSlackAccountIntegration,
  type AccountIntegrationRow,
  type AccountSlackClientFactory,
  type SlackClientFactory,
} from "./client";
import { slackRoutingClientFactory, withSlackRoutingClientFactory } from "./routing-provider";
import { publishAppHomeConnectNotice } from "./app-home";
import { handleCoreResultCardLink } from "./result-card-link";
import { slackDmChildPayload, slackPressContext } from "./press-normalize";
import { respondToSlackPress } from "./press-response";
import { requestSlackIdentityLink, slackIdentityFeedback } from "./identity-intake";
import { homeIdentityOutcomeText } from "./identity-link-press";
import { isSlackUserEligibleForAutoBinding } from "./eligibility";
import { resolveUsableExternalPublicOrigin } from "@/server/lib/external-origin";

/** The compatibility bridge admits onboarding intent only, never a task control. */
export async function handleSlackDmChildInteractivity(
  deps: {
    db: AppDb;
    clientFactory?: SlackClientFactory;
    accountClientFactory?: AccountSlackClientFactory;
  },
  args: { integration: AccountIntegrationRow; payload: JsonObject },
): Promise<void> {
  const payload = slackDmChildPayload(args.payload);
  if (!payload) return;
  const current = await loadSlackAccountIntegration(deps.db, args.integration.id);
  if (
    !current ||
    current.accountId !== args.integration.accountId ||
    current.lifecycleRevision !== args.integration.lifecycleRevision ||
    current.accessRevision !== args.integration.accessRevision ||
    current.disabledAt ||
    !current.healthCheckedAt ||
    current.healthError
  )
    return;
  const integration = asSlackAccountIntegration(current);
  if (await handleCoreResultCardLink(deps, integration, payload)) return;
  const action = Array.isArray(payload.actions) ? payload.actions[0] : null;
  if (!action || !isJsonObject(action) || action.action_id !== "unc_identity_link") return;
  const home =
    payload.container && isJsonObject(payload.container) && payload.container.type === "view";
  const clientFactory = deps.accountClientFactory ?? slackRoutingClientFactory;
  let result: Awaited<ReturnType<typeof requestSlackIdentityLink>> = null;
  try {
    result = await withSlackRoutingClientFactory(clientFactory, () =>
      requestSlackIdentityLink(deps.db, integration, payload, home ? "home" : "link"),
    );
  } catch {
    /* Durable inbox demand retries independently of transient feedback. */
  }
  if (home) {
    const sender =
      payload.user && isJsonObject(payload.user) ? jsonStringField(payload.user, "id") : null;
    if (!sender) return;
    const view = payload.view && isJsonObject(payload.view) ? payload.view : null;
    const hash = view ? jsonStringField(view, "hash") : null;
    let notice = slackIdentityFeedback(result);
    let claimButton = result?.decision === "awaiting_identity" && integration.selfServeClaimEnabled;
    if (result?.decision === "awaiting_identity") {
      try {
        const client = clientFactory(integration);
        const eligibility = isSlackUserEligibleForAutoBinding(await client.usersInfo(sender), {
          integration,
          authTest: await client.authTest(),
        });
        if (!eligibility.eligible) {
          notice = homeIdentityOutcomeText({
            kind: "ineligible",
            reason: eligibility.reason,
            claimButton: false,
          });
          claimButton = false;
        } else if (!resolveUsableExternalPublicOrigin()) {
          notice = homeIdentityOutcomeText({
            kind: "claim_unavailable",
            reason: "no_public_origin",
            claimButton: false,
          });
          claimButton = false;
        } else if (!integration.selfServeClaimEnabled) {
          notice = homeIdentityOutcomeText({ kind: "self_serve_disabled", claimButton: false });
        } else {
          notice =
            "Check your DMs for an account link or admin-help instructions. No task action has been taken.";
        }
      } catch {
        notice = homeIdentityOutcomeText({ kind: "lookup_failed", claimButton: false });
        claimButton = false;
      }
    }
    await publishAppHomeConnectNotice({
      client: clientFactory(integration),
      slackUserId: sender,
      claimButton,
      notice,
      ...(hash ? { hash } : {}),
    });
  } else {
    const transient = slackPressContext(payload);
    if (transient)
      await respondToSlackPress(
        integration,
        transient,
        {
          decision: "action",
          reason: null,
          actionResult: { ui: "feedback", text: slackIdentityFeedback(result) },
        },
        { clientFactory },
      );
  }
}
