// Shared refusal copy and actor metadata for Slack identity-link presses.

import type { JsonObject } from "@/lib/json-value";
import { type ClaimIssueUnavailableReason } from "./claim";
import { type IntegrationRow } from "./client";
import { type AutoBindingIneligibility } from "./eligibility";
import { obj, str } from "./interactivity-payload";

/** The parts of the link-flow copy that name what the press was for. */
export interface IdentityLinkCopy {
  /** Completes "so I can't ...". */
  refused: string;
  /** The whole refusal for a bot actor. */
  botRefused: string;
  /** Completes "Once it's done, ...", without the final period. */
  retry: string;
}

export const BREAKOUT_LINK_COPY: IdentityLinkCopy = {
  refused: "open an unc side thread with you",
  botRefused: "Only people can open an unc side thread.",
  retry: "press *Continue in DM* again",
};

/** Why an unmapped presser cannot be let in. A dead button is a bug report; a refusal that says why is a feature. */
export function ineligibleText(
  reason: AutoBindingIneligibility,
  copy: IdentityLinkCopy = BREAKOUT_LINK_COPY,
): string {
  switch (reason) {
    case "guest":
      return `Slack lists you as a guest or a Slack Connect participant in this workspace, so I can't ${copy.refused}. An unc admin can map your account by hand if you should have access.`;
    case "external_workspace":
      return `Your Slack account belongs to a different workspace than the one unc is installed in, so I can't ${copy.refused}. An unc admin can map your account by hand if you should have access.`;
    case "deleted":
      return `Your Slack account is deactivated, so I can't ${copy.refused}.`;
    case "bot":
      return copy.botRefused;
  }
}

/**
 * Is the actor a bot?
 *
 * Three separate checks because a `block_actions` payload can carry bot-ness in
 * three places, and each alone misses cases: `actorId` already refuses a `B…`
 * id, `bot_id` on the payload or on the actor object marks an app-driven
 * interaction, and our OWN bot user id is a person-shaped id that is not a
 * person. A bot must never be handed a private thread that reads a project's
 * memories.
 */
export function isBotActor(
  payload: JsonObject,
  slackUserId: string,
  integration: Pick<IntegrationRow, "botUserId">,
): boolean {
  const user = obj(payload.user);
  if (str(payload.bot_id) != null) return true;
  if (user && str(user.bot_id) != null) return true;
  return slackUserId === integration.botUserId;
}

/**
 * An unmapped presser: route them to a claim, or refuse and say why.
 *
 * **No breakout is minted on either path.** "No unc account" means the person
 * never has to open the unc web app — not that they can be unmapped: a private
 * DM with an agent that reads a project's memories is equivalent to read access
 * to that project, so granting it to someone the admin never approved would undo
 * W5b's guest/Connect exclusion.
 */
export type IdentityLinkOutcome =
  | { kind: "lookup_failed"; claimButton: false }
  | { kind: "ineligible"; reason: AutoBindingIneligibility; claimButton: false }
  | { kind: "self_serve_disabled"; claimButton: false }
  | { kind: "claim_unavailable"; reason: ClaimIssueUnavailableReason; claimButton: boolean }
  | { kind: "success"; claimButton: true };

export function homeIdentityOutcomeText(outcome: IdentityLinkOutcome): string {
  switch (outcome.kind) {
    case "lookup_failed":
      return "I couldn't look you up in Slack just now. Try again in a moment.";
    case "ineligible":
      return ineligibleText(outcome.reason);
    case "self_serve_disabled":
      return "Self-service linking is turned off for this workspace. Ask an unc admin to map your Slack account.";
    case "claim_unavailable":
      return `I couldn't send you a link (${outcome.reason}). Ask an unc admin to map your Slack account instead.`;
    case "success":
      return "Check your DMs for the link to connect your Slack account.";
  }
}
