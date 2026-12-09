import type { JsonObject } from "@/lib/json-value";

/** `action_id` of the *Link my account* button. */
export const IDENTITY_LINK_ACTION_ID = "unc_identity_link";

/**
 * The line handing someone the id their admin needs to act on.
 *
 * Every one of these three bodies ends by pointing at an admin, and an admin
 * cannot act on a Slack account nobody named. Phrased without saying WHAT the
 * admin will do with it, because that differs by body: mapping for the two
 * unlinked ones, granting membership for the linked-but-not-a-member one.
 * Backticked so Slack renders it as code — an unfenced `U…` is a candidate for
 * autolinking, and code is also what makes it copyable on mobile.
 *
 * A separate `context` block rather than prose spliced into the body, because
 * `identityOfferHasClaimButton` decides the button by comparing the STORED body
 * against these constants — see the warning there.
 */
export function identityOfferIdHint(externalUserId: string): string {
  return `Your Slack ID is \`${externalUserId}\` — hand it to your unc admin when you ask.`;
}

/** The shared *Link my account* element used by ephemeral offers and App Home. */
export function identityLinkButton(): JsonObject {
  return {
    type: "button",
    action_id: IDENTITY_LINK_ACTION_ID,
    text: { type: "plain_text", text: "Link my account", emoji: true },
    style: "primary",
  };
}
