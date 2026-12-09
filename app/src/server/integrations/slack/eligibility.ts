// Who may be bound to an unc user AUTOMATICALLY.
//
// This is an authorization boundary wearing a directory costume. Binding a
// Slack id to an unc user makes every message that person writes carry that
// user's identity; the self-serve claim goes further and grants ACCOUNT
// MEMBERSHIP, which reaches every project, task, memory and repo in the
// account. So the question "is this person actually part of the organisation
// that installed the app?" has to be answered before either happens.
//
// Slack workspace membership is NOT the org boundary. A workspace routinely
// contains multi-channel guests, single-channel guests, and Slack Connect
// participants from other companies — any of whom can sit in a channel, mention
// the bot, and receive a claim DM. A single-workspace test environment makes
// none of this visible, which is exactly why this predicate is pure and tested
// directly against both shapes.
//
// **The `selfServeClaimEnabled` toggle cannot switch this off.** That flag
// governs whether self-serve exists at all; this decides who is inside the
// organisation. Admin mapping is the deliberate exception — a human choosing to
// bind an external collaborator is a decision, not an accident — and it is the
// only route that skips this check.
import type { IntegrationRow, SlackAuthTest, SlackUser } from "./client";
import { isSlackBotUser } from "./client";

export type AutoBindingIneligibility = "bot" | "deleted" | "guest" | "external_workspace";

export type EligibilityResult =
  | { eligible: true }
  | { eligible: false; reason: AutoBindingIneligibility };

export function isSlackUserEligibleForAutoBinding(
  user: SlackUser,
  ctx: { integration: Pick<IntegrationRow, "externalWorkspaceId">; authTest: SlackAuthTest },
): EligibilityResult {
  if (isSlackBotUser(user)) return { eligible: false, reason: "bot" };
  if (user.deleted === true) return { eligible: false, reason: "deleted" };
  // Multi-channel / single-channel guests, and Connect participants Slack has
  // told us are foreign. `is_stranger` is the explicit one; the restricted
  // flags cover guests who are nominally "in" the workspace.
  if (user.is_restricted === true || user.is_ultra_restricted === true) {
    return { eligible: false, reason: "guest" };
  }
  if (user.is_stranger === true) return { eligible: false, reason: "guest" };

  // Which workspace/org does this user belong to?
  //
  // Under an ORG-WIDE (Enterprise Grid) install the per-user `team_id` is the
  // member's home WORKSPACE, which need not equal the `externalWorkspaceId` the
  // binding was created against — comparing them there would fail every Grid
  // user and kill self-serve on exactly the deployment lazy-first resolution
  // exists for. The org identity is the right comparison there.
  if (ctx.authTest.is_enterprise_install === true && ctx.authTest.enterprise_id) {
    const userEnterpriseId = user.enterprise_user?.enterprise_id;
    return userEnterpriseId === ctx.authTest.enterprise_id
      ? { eligible: true }
      : { eligible: false, reason: "external_workspace" };
  }

  // Single-workspace install: the user's team must be the bound workspace. A
  // Connect participant from another company carries a different `team_id` even
  // when Slack has not set `is_stranger`.
  return user.team_id === ctx.integration.externalWorkspaceId
    ? { eligible: true }
    : { eligible: false, reason: "external_workspace" };
}
