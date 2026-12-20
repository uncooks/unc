import {
  parseResultAcceptanceRefusalReason,
  resultAcceptanceRefusalWarning,
} from "@/lib/result-acceptance-refusal";
import { providerLabel, senderLinkUnavailableEventCopy } from "@/lib/sender-linking";

/** Keep internal routing and transport codes out of settings copy. */
export function humanizeLoopCode(code: string): string {
  if (!/^[a-z][a-z0-9_-]*$/.test(code)) return code;
  const text = code.replaceAll("_", " ").replaceAll("-", " ");
  return text ? text[0]?.toUpperCase() + text.slice(1) : "—";
}

const LOOP_DECISION_LABELS: Record<string, string> = {
  created: "Created",
  followup: "Follow-up",
  deduped: "Deduplicated",
  action: "Action",
  ignored: "Ignored",
  refused: "Refused",
  awaiting_decision: "Awaiting choice",
  awaiting_identity: "Awaiting sign-in",
  held: "Held",
  pending: "Pending",
};

const LOOP_PREVIEW_VERDICTS: Record<string, string> = {
  created: "Would create a task",
  followup: "Would follow up on the owning task",
  deduped: "Would skip duplicate work",
  action: "Would run the loop action",
  ignored: "Would be ignored",
  refused: "Would be refused",
  awaiting_decision: "Would ask the sender to choose a conversation",
  awaiting_identity: "Would wait for the sender to link their account",
  held: "Would be held",
};

export function loopDecisionLabel(decision: string | null): string {
  if (!decision) return "Pending";
  return ownLabel(LOOP_DECISION_LABELS, decision) ?? humanizeLoopCode(decision);
}

export function loopPreviewVerdict(decision: string): string {
  return (
    ownLabel(LOOP_PREVIEW_VERDICTS, decision) ??
    `Would end as ${humanizeLoopCode(decision).toLowerCase()}`
  );
}

function ownLabel(labels: Record<string, string>, code: string): string | undefined {
  return Object.hasOwn(labels, code) ? labels[code] : undefined;
}

function identityAccount(provider?: string | null) {
  if (provider === "github" || provider === "gitlab")
    return {
      account: `their ${providerLabel(provider)} account`,
      link: " (Profile → Linked accounts)",
      sender: `this ${providerLabel(provider)} user`,
    };
  if (provider === "slack")
    return { account: "their Slack account", link: "", sender: "this Slack user" };
  return { account: "their account", link: "", sender: "the sender" };
}

const REASONLESS_DECISIONS: Record<string, string> = {
  created: "Created a task.",
  followup: "Delivered to the owning task.",
  deduped: "Already handled by an earlier matching event.",
  action: "Ran the loop action.",
  ignored: "Ignored. No reason was recorded for this event.",
  refused: "Refused. No reason was recorded for this event.",
  awaiting_decision: "Waiting for the sender to choose a conversation.",
  held: "Held until it can be routed.",
  pending: "Processing.",
};
export const LOOP_REASON_LABELS: Record<string, string> = {
  tag_proof_expired: "The verification for this tag expired.",
  tag_history_incomplete: "The forge did not return enough history to verify this tag.",
  tag_admission_pending: "Waiting for permission to verify this tag.",
  tag_observation_changed: "The tag changed during verification.",
  owner_unverified: "unc could not verify the repository owner.",
  tag_evidence_busy: "Another check is verifying this tag.",
  forge_automation_not_configured:
    "Forge automation isn't connected for this project. Connect it in Project Settings → Repository & Git.",
  no_pull_request: "No open pull or merge request was found for this branch.",
  subject_origin_unverified: "unc couldn't verify which repository the original message came from.",
  subject_origin_not_settled:
    "The original message hasn't been delivered as task input, so unc can't apply this change.",
  forge_occurrence_conflict:
    "This repository event conflicts with an earlier event with the same identifier.",
  forge_semantic_duplicate: "unc already handled the same repository event in another delivery.",
  late_forge_owner:
    "unc found the task that owns this repository conversation while routing the event.",
  delivery_lane_changed: "The way this event is routed changed during delivery.",
  remote_forge_decision_unsupported:
    "This repository event doesn't support asking the sender to choose a conversation.",
  remote_forge_pending_root_unsupported:
    "This repository event can't be routed while the original conversation is unconfirmed.",
  remote_forge_reopen_unsupported: "This repository event can't reopen a closed task.",
  remote_forge_state_fact_unsupported:
    "This repository connection doesn't support provider state updates.",
  remote_forge_rearm_unsupported: "This repository input can't be scheduled for delivery again.",
  refused: "unc declined to route this event.",
  account_is_being_deleted: "This organization is being deleted, so unc didn't route the event.",
  project_is_being_deleted: "This project is being deleted, so unc didn't route the event.",
  invalid_base_branch:
    "The loop rendered an invalid base branch. Check the branch in the loop settings.",
  invalid_code_target:
    "The selected code target is invalid. Choose another target in the loop settings.",
  invalid_subject: "The event doesn't identify a valid conversation.",
  code_target_preparation_stale: "The code target changed before unc could use it. Try again.",
  target_missing: "The task this event targeted could not be found.",
  target_closed: "The task this event targeted is closed.",
  owner_other_project: "The task that owns this conversation belongs to another project.",
  staged_sender_ineligible: "The original sender doesn't have access to the task.",
  owner_closed_before_delivery: "The task closed before unc could deliver the event.",
  channel_identity_unknown: "unc couldn't verify which channel this event belongs to.",
  outbound_only: "This channel can send messages but can't receive them as task input.",
  activation_gate_pending:
    "unc is waiting for the moved-message quote before delivering the input.",
  already_selected: "The sender already made this routing choice. No new action was taken.",
  blocked_pending_disposition: "unc is waiting for the task to finish closing.",
  burst_expired: "This event arrived after the window for grouping messages ended.",
  decision_authority_changed: "Access changed. unc will check the routing choice again.",
  decision_expiry_pending: "The choice expired. unc is finishing the routing decision.",
  decision_fallback_authority: "unc is checking access before routing the remaining messages.",
  decision_fallback_missing: "The remaining message could not be found, so it couldn't be routed.",
  decision_group_changed: "The message group changed. unc will try preparing the input again.",
  decision_group_pending:
    "These messages are held while unc waits for the sender's routing choice.",
  decision_leader_changed:
    "The first message in the group changed. unc will try preparing the input again.",
  decision_lease_lost: "Another worker is handling this routing choice.",
  decision_not_due: "unc is holding this routing choice until it's due.",
  decision_policy_missing: "unc couldn't find the routing settings for this group of messages.",
  scalar_predecessor: "unc is waiting for confirmation of an earlier delivery to this task.",
  mailbox_predecessor: "unc is waiting for the task to process an earlier queued message.",
  decision_predecessor_pending: "unc is waiting for the earlier message to finish routing.",
  decision_loop_changed: "The selected loop changed before unc could apply the routing choice.",
  failed: "unc couldn't apply the routing choice.",
  previous_activation_failed:
    "The earlier choice couldn't be applied. unc will route this message again.",
  runtime_offline: "Waiting for the task runtime to reconnect.",
  target_channel_closed: "The selected conversation is closed. Choose an active conversation.",
  decision_awaiting: "Waiting for the sender to choose a conversation.",
  decision_selected: "Choice recorded. Waiting to deliver the input.",
  decision_activating:
    "Choice recorded. unc is preparing the quoted messages before delivering the input.",
  decision_active: "The selected messages have been delivered.",
  decision_failed: "The choice couldn't be applied. unc will route the remaining messages again.",
  decision_settled: "This routing choice has been finalized.",
  decision_selection_invalid:
    "This routing choice is no longer valid. Choose from the available options.",
  decision_expired: "The routing choice expired. Send the message again if it's still needed.",
  decision_missing: "unc couldn't find this routing choice. Open the latest message and try again.",
  decision_not_root: "Only the original message can select a routing choice.",
  decision_leader_refused: "unc declined the routing choice for the first message in this group.",
  destination_deleted: "The destination was deleted. Select another destination.",
  destination_disabled: "The destination is disabled. Enable it or choose another one.",
  integration_disabled_or_missing:
    "The integration is disabled or unavailable. Check the project's integrations.",
  integration_missing: "unc couldn't find the integration. Check the project's integrations.",
  integration_rotated: "The integration credentials changed. Retry with the current connection.",
  identity_linked: "The sender's account is linked. No task action was requested.",
  decision_capacity_exceeded:
    "The held message limit was reached. Choose a destination and resend this message.",
  quote_failed: "unc couldn't post the moved-message quote, but continued delivering the input.",
  quote_timeout: "The moved-message quote timed out, but unc continued delivering the input.",
  decision_retry_exhausted: "unc couldn't apply the routing choice after several attempts.",
  identity_expired:
    "The sender didn't link their account in time, so the event was dropped. After linking, they can post again.",
  identity_scrubbed:
    "The sender's identity link was removed. Link the account again to route new events.",
  identity_without_membership:
    "The sender isn't a member of this organization. An admin can invite them.",
  unknown_capability: "This action is unavailable. Try opening the latest control.",
  deleted_before_decision: "The event was removed before the sender could choose where it goes.",
  access_revision_refreshed: "unc refreshed the connection's access before continuing.",
  delivery_committed: "unc delivered the event to its destination.",
  delivery_failed: "unc couldn't deliver the event.",
  dropped: "unc stopped processing this event without delivering it.",
  ingress_failed:
    "unc couldn't receive this event. Check the source connection before sending it again.",
  revision_comparator_missing: "unc couldn't determine the order of the event revisions.",
  stale_generation:
    "The event came from an expired connection. Send it through the current connection.",
  wake_failed: "unc couldn't resume the task. Check its runtime before trying again.",
  no_match: "No loop matched this event. Check the loop's trigger filters if you expected a match.",
  no_create_project: "No project is selected for new tasks from this connection.",
  loop_disabled: "The matching loop is disabled. Enable it if new events should start work.",
  initiator_runtime_unavailable:
    "The person who triggered this has no eligible Dedicated runtime that can run this workflow.",
  runtime_ineligible:
    "This runtime can't run tasks for this person or project. Select an eligible runtime.",
  no_runtime_bound: "Needs a runtime — choose a runtime.",
  models_unavailable:
    "The runtime doesn't have the required models. Check the workflow's models and runtime.",
  runtime_disconnected: "The runtime is disconnected. Reconnect it to run work.",
  owner_missing: "unc couldn't find the task that owns this event.",
  owner_unauthorized: "unc couldn't verify access to the task that owns this event.",
  owner_closed: "The task that owns this event is closed.",
  owner_reopen_expired:
    "The task can no longer be reopened by a follow-up because its reopen window ended.",
  followup_disabled: "The owning task isn't configured to accept follow-ups from this event.",
  empty_message:
    "The loop rendered an empty message, so there was nothing to deliver. Check its message template.",
  max_repeats: "The owning task reached its repeat limit. No new repeat was delivered.",
  task_terminal: "The task has already finished and can't accept this input.",
  holder_profile_rejects: "The owning task's routing settings don't accept this event.",
  claim_filter_mismatch: "The event doesn't match the owning task's filter.",
  context_only: "unc kept the event as context without starting or waking a task.",
  tombstoned: "This event's conversation was removed, so unc didn't route it.",
  ambiguous: "More than one task could own this event, so unc didn't pick one.",
  empty_dedupe_key: "The loop's dedupe key rendered empty. Check the key template.",
  run_as_ineligible: "The selected Run as user can't run this task. Choose an eligible user.",
  principal_ineligible: "The user who triggered this event doesn't have access to this task.",
  workflow_kind_invalid: "This workflow can't run from a loop. Choose a supported workflow.",
  unsupported_work_on:
    "The selected code target isn't supported for this event. Choose a different target.",
  unsupported_class: "This event type can't start or update a task.",
  preview_unsupported_class: "Test match can't preview routing for this event type.",
  self_activity: "unc recognized the event as its own activity and didn't route it as new input.",
  self_actor: "unc skipped a message from its own bot.",
  unc_marker:
    "Skipped: this message carries unc's outbound marker, so it's treated as unc output, not new input.",
  bot_sponsor_missing:
    "No eligible member can sponsor this bot message. Check the project's bot routing settings.",
  bot_actor: "The bot's message wasn't eligible to wake a task.",
  identity_required_unaddressed:
    "Ignored: the sender isn't linked to an unc member, and the event isn't addressed to unc. The sender can link their account to let unc act on their activity.",
  root_echo: "unc skipped this event because it echoes an outgoing message.",
  subject_already_routed: "unc already routed this conversation. The event didn't start new work.",
  pending: "Waiting for the original message to be confirmed.",
  pending_root: "Waiting for confirmation that the original message was delivered.",
  parent_unresolved: "unc hasn't identified the parent message yet.",
  channel_closed: "The task channel is closed, so it can't accept new input.",
  conversation_claimed: "Another task already owns this conversation. unc didn't attach it again.",
  pending_root_authority_unknown: "unc couldn't verify access to the original message.",
  pending_root_connection_mismatch: "The original message belongs to a different connection.",
  pending_root_profile_missing: "unc couldn't find the routing settings for the original message.",
  pending_root_missing: "unc couldn't find the original outgoing message.",
  channel_destination_changed:
    "The channel destination changed. Check the current channel before retrying.",
  channel_destination_invalid:
    "The channel destination isn't valid. Check the loop's destination settings.",
  channel_kind_unknown: "This channel type isn't available on this instance.",
  trigger_channel_undeclared:
    "This trigger doesn't support attaching its source as a task channel.",
  trigger_channel_unknown: "The trigger's source channel type isn't available on this instance.",
  destination_access_revoked:
    "Access to the destination was revoked. Restore access or choose another destination.",
  destination_project_mismatch:
    "The destination belongs to another project. Choose a destination in this project.",
  target_unauthorized: "unc couldn't verify access to the target task.",
  connection_inactive: "This connection isn't active. Check the project's integrations.",
  connection_unbound:
    "This connection isn't linked to the project. Connect it in project settings.",
  connection_foreign_account: "This connection belongs to another organization.",
  connection_identity_mismatch:
    "The connection doesn't match the identity recorded for this event.",
  connection_user_mismatch: "The webhook doesn't belong to the selected connection.",
  connection_provider_mismatch: "The selected connection is for a different provider.",
  unsupported_provider: "This integration provider isn't available on this instance.",
  invalid_authority_config:
    "The connection settings are invalid. Review the loop's trigger connection.",
  invalid_webhook_config: "The webhook settings are invalid. Check the webhook setup.",
  invalid_occurrence_id_source:
    "The event identifier settings are invalid. Check how the webhook identifies events.",
  webhook_unauthenticated: "unc couldn't authenticate the webhook. Check the signing credentials.",
  webhook_credentials_rotated:
    "The webhook credentials changed. Update the sender to use the current credentials.",
  invalid_capability:
    "This action is no longer authorized. Use the latest control or ask an admin to check access.",
  payload_conflict:
    "An event with this identifier already arrived with different content. Use a unique identifier for each event.",
  backlog_full: "The event queue is full. Try again later.",
  bad_signature:
    "The webhook signature is invalid. Check that the sender uses the current signing secret.",
  permission_witness: "unc still needs to verify provider permissions before delivery.",
  sender_link_unavailable:
    "Ignored: loops triggered by people from this source are disabled because this unc instance can't link their accounts. Ask an instance admin to configure sign-in.",
  invalid_actor: "The source didn't identify a valid sender, so unc skipped the event.",
  invalid_forge_payload: "The repository event didn't contain valid routing data.",
  ambiguous_pr: "More than one pull or merge request matched the event, so unc didn't select one.",
  stale_head: "The pull or merge request head changed before unc could route this event.",
  repository_identity_mismatch:
    "The event's repository doesn't match the configured repository. Check the project's repository connection.",
  unordered_revision:
    "The provider didn't supply enough information to order this revision safely.",
  private_note_unsupported: "GitLab internal notes cannot be delivered as task input.",
  fork_head_not_writable:
    "unc couldn't write to the fork's branch. Check repository permissions or use a new branch.",
  state_fact_recorded: "unc recorded the provider's state update. No task action was requested.",
  invalid_state_fact: "The provider's state update could not be applied because it was invalid.",
  unsupported_surface: "This type of Slack conversation isn't supported for task input.",
  invalid_review_decision:
    "This review choice is invalid. Open the latest review and choose again.",
  publication_expired:
    "The confirmation to publish expired. Open the latest control and try again.",
  canvas_source_ambiguous: "unc couldn't determine which Slack canvas to use.",
  stale_state_fact: "unc already has a newer state update from the provider.",
  installation_temporarily_unavailable:
    "The GitHub App installation is temporarily unavailable. unc will retry.",
  installation_disabled:
    "The Slack installation is disabled. Check the workspace integration settings.",
  installation_unhealthy:
    "The Slack installation isn't healthy. Check the workspace integration settings.",
  no_loop: "No enabled loop was available to handle this event.",
  receipt_expired:
    "The record needed to deliver this event expired. Send it again if it's still needed.",
  dead_letter:
    "unc stopped retrying this event without delivering it. Check the routing details before trying again.",
  deleted_before_identity: "The source message was deleted before the sender linked their account.",
  staged_awaiting_original:
    "unc saved the change and is waiting to route the original message before applying it.",
  edited: "unc applied an edit to a message already routed to the task.",
  deleted: "unc recorded that the source message was deleted.",
  already_applied: "This action was already applied. No duplicate action was taken.",
  invalid_project:
    "The project named in the event isn't available on this connection. Check its name and access.",
  ambiguous_project:
    "More than one project can handle this event. Name the project in the request or choose a default.",
  project_required:
    "unc needs a destination project for this event. Name a project in the request or choose a default.",
  no_pr_follow_up_loop: "No follow-up loop matched the pull or merge request.",
  loop_unpublished:
    "The loop has no published revision. Save the loop settings before sending another event.",
  attachment_destination_changed:
    "The destination project for this message's references is no longer available.",
  canvas_source_pending: "Waiting for Slack to confirm the canvas that belongs to this event.",
  channel_authority_disabled:
    "This channel's connection is disabled. Check the source integration.",
  channel_not_found: "unc couldn't find the channel for this event.",
  channel_read_unauthorized: "unc couldn't verify permission to read the source channel.",
  channel_rebind_unsupported: "This channel can't be moved to the selected connection.",
  ci_inventory_pending: "Waiting for the provider's CI job information before routing this event.",
  code_target_repository_mismatch: "The code target belongs to another repository.",
  connection_changed:
    "The source connection changed before routing. Check the current connection and send a new event if needed.",
  decision_leader_pending: "Waiting for the first message in this group to finish routing.",
  decision_member_leased: "Another worker is handling a message in this routing group.",
  decision_reservation_pending: "Waiting for the reserved routing choice to finish.",
  delivery_deferred:
    "Delivery was postponed. Open the event's routing details to see what held it up.",
  delivery_processing: "This event is already being processed.",
  delivery_retry: "unc hasn't delivered this event yet and will try again.",
  destination_invalid: "The destination is invalid. Review the loop's destination settings.",
  destination_private_owner_required: "This private destination requires a task owner with access.",
  destination_unauthorized: "unc couldn't verify permission to use this destination.",
  disclosure_unavailable: "This result can't be shared with the selected audience.",
  document_ingress_provenance_changed: "The source document changed before unc could process it.",
  document_reference_participants_changed:
    "The people involved in the document reference changed. unc will check access again.",
  document_reference_participants_unprepared:
    "unc still needs to check access to the people and documents in this input.",
  enrichment_invalid:
    "The provider returned invalid event details, so unc couldn't prepare the input.",
  enrichment_pending: "Waiting for the provider details needed to route this event.",
  expired: "This event expired before unc could deliver it.",
  expiry_owner_changed: "The event's owner changed while unc was checking expiry.",
  external_cause_busy: "Another worker is handling the provider request that this event needs.",
  external_cause_blocked:
    "unc couldn't reach the provider after retrying. Check the connection before trying again.",
  external_provider_pending: "Waiting for the provider before routing can continue.",
  external_provider_refused:
    "The provider rejected the request needed to deliver this event. Check provider access.",
  external_unit_rejected:
    "The provider didn't accept the request needed to deliver this event. Check provider access.",
  failure_owner_moved:
    "The task associated with this delivery changed while unc was handling an error.",
  fixture_admission_only: "This test trigger only supports event intake.",
  fixture_identity_mismatch: "The test event doesn't match its configured identity.",
  holder_changed: "The task that owns this conversation changed. unc will check ownership again.",
  holder_released: "The previous task released the conversation. unc will check routing again.",
  identity_changed: "The sender's identity link changed. unc will check it again.",
  identity_group_busy: "Another worker is handling this group of messages waiting for identity.",
  identity_group_changed:
    "The messages waiting for identity changed. unc will check the group again.",
  inline_timeout: "The action is still processing. Use the same control to check again.",
  invalid_configuration: "The connection settings are invalid. Review its configuration.",
  invalid_payload: "This action didn't include valid input.",
  invalid_request:
    "This action didn't include the information needed to run it. Open the latest control and try again.",
  invalid_sample_repository: "The sample doesn't match the repository pinned to the loop.",
  invalid_schedule_config:
    "The schedule settings are invalid. Check the schedule in the loop editor.",
  lifecycle_policy_busy: "The task's routing settings are being updated. unc will try again.",
  lost_lease: "This worker no longer owns the delivery. Another worker can continue processing it.",
  mailbox_changed: "The task's pending input changed before delivery. unc will check it again.",
  mailbox_coordinator_missing: "The task has no coordinator to receive this input.",
  mailbox_destination_changed: "The destination for pending task input changed.",
  mailbox_destination_missing: "The destination for pending task input could not be found.",
  mailbox_input_conflict: "This input matches an existing entry with different content.",
  mailbox_lease_lost: "This worker no longer owns the pending task input.",
  mailbox_origin_missing: "unc couldn't find the original event for the pending task input.",
  mailbox_owner_closed: "The receiving task closed before unc could deliver the input.",
  mailbox_source_missing: "unc couldn't identify the source of the pending task input.",
  materialization_runtime_changed:
    "The sender's selected runtime changed while unc tried to create the task. unc will check again.",
  normal_project_participants_changed:
    "The projects involved in routing changed. unc will check them again.",
  obligation_changed: "The pending input changed. unc will check it again before delivering.",
  obligation_superseded: "A newer input replaced this pending event.",
  origin_channel_only:
    "This action is only available from the conversation where the task started.",
  other_member_left: "A member left the Slack workspace. No task action was requested.",
  other_token_revoked:
    "Slack revoked a token unrelated to this connection. No task action was requested.",
  owner_changed: "The task that owns this event changed. unc will check again.",
  owner_changed_during_reopen: "Ownership changed as unc tried to reopen the task.",
  owner_close_changed: "The task's closure changed before unc could deliver the input.",
  owner_disposition_changed:
    "The task's lifecycle changed. unc will check whether it can receive this event.",
  parent_root_resolved:
    "The original message was confirmed. unc can check routing for this reply again.",
  prevalidation_failed: "unc couldn't validate this action before applying it.",
  project_deleted: "The destination project was deleted before the event could be delivered.",
  publication_confirmation_too_large:
    "The publication confirmation is too large to send through Slack.",
  publication_conflict: "The result changed before it could be published. Open the latest result.",
  publication_participants_changed:
    "The people involved in publication changed. unc will check access again.",
  publication_unavailable: "This result isn't available to publish. Check the latest result.",
  rearmed_input: "unc scheduled the input for delivery again.",
  reopen_owner_unavailable: "The task that would receive this event can't be reopened.",
  reopen_resources_changed:
    "Resources needed to reopen the task changed. unc will check them again.",
  reopen_resources_unprepared: "unc still needs to prepare the resources to reopen the task.",
  reopen_subject_changed: "The source conversation changed before the task could be reopened.",
  repository_id_repair:
    "The connection needs a verified repository identifier before it can continue.",
  result_document_conflict:
    "The result document changed. Open the latest result before trying again.",
  result_review_conflict: "The review changed before this action finished. Open the latest review.",
  schedule_generation_stale: "This run belongs to an older version of the schedule.",
  schedule_unauthenticated: "unc couldn't verify that this event came from the schedule.",
  self_activity_push_pending: "Waiting to confirm whether unc produced this push.",
  send_evidence_stale:
    "The proof of delivery no longer matches the connection. Check the current delivery state.",
  source_channel_changed: "The source channel changed before unc could deliver the event.",
  source_channel_unavailable: "The source channel isn't available for input.",
  stale_revision: "A newer revision of this event has already been processed.",
  stale_run: "A newer run has replaced this one.",
  stale_tag: "The tag changed before unc could route this event.",
  subject_changed: "The source conversation changed. unc will check it again.",
  tag_commit_unverified: "unc couldn't verify which commit this tag points to.",
  target_stale: "The target changed. Open the latest item and try again.",
  task_cancelled_before_assignment: "The task was cancelled before it received an assignment.",
  task_condition_mismatch: "The existing task didn't match the loop's follow-up conditions.",
  task_reference_participants_changed:
    "The tasks or resources involved in this message's references changed. unc will check them again.",
  unaddressed_attachment:
    "The event isn't addressed to unc, so its conversation wasn't attached to the task.",
  unarchive_noop: "The Slack channel didn't need to be reopened.",
  unfurl_pending: "Waiting for Slack to finish processing the link preview.",
  unsupported_owner_resolver: "This trigger can't select an owning task using the configured rule.",
  after_routed_failed: "A provider action after routing didn't finish.",
  ambiguous_owner: "More than one task matched the provider's ownership records.",
  download_failed: "unc couldn't download the provider's details for this event.",
  hard_expired: "The task's ownership of this event expired.",
  identity_required: "The sender needs to link an account before unc can route this input.",
  permission_witness_pending: "Waiting to verify the sender's permissions with the provider.",
  provider_state_fact: "This event updates provider state without starting or waking a task.",
  uninstalled:
    "The Slack app was removed from the workspace. Reinstall it to restore the connection.",
  upload_source_unavailable: "unc couldn't access the source of the uploaded file.",
};
export function loopReasonLabel(
  code: string | null | undefined,
  { provider, decision }: { provider?: string | null; decision?: string | null } = {},
): string {
  if (!code) {
    if (decision === "awaiting_identity") {
      const { account, link } = identityAccount(provider);
      return `Held until the sender links ${account} to unc${link}. It expires if they don't.`;
    }
    return (
      ownLabel(REASONLESS_DECISIONS, decision ?? "pending") ??
      `Outcome: ${loopDecisionLabel(decision ?? null)}.`
    );
  }
  const deferred = /^(deferred|deferred_exhausted):(.+)$/.exec(code);
  if (deferred?.[2]) {
    const prefix = deferred[1] === "deferred" ? "Deferred" : "Gave up after retries";
    return `${prefix}: ${loopReasonLabel(deferred[2], { provider, decision })}`;
  }
  const acceptanceRefusal = parseResultAcceptanceRefusalReason(code);
  if (acceptanceRefusal)
    return resultAcceptanceRefusalWarning(acceptanceRefusal.cause, acceptanceRefusal.disposition);
  if (code === "sender_link_unavailable" && (provider === "github" || provider === "gitlab"))
    return senderLinkUnavailableEventCopy(provider);
  if (code === "identity_required_unaddressed" && provider) {
    const { account, link, sender } = identityAccount(provider);
    return `Ignored: ${sender} isn't linked to an unc member, and the event isn't addressed to unc. To let unc act on their activity, they can link ${account} to unc${link}.`;
  }
  if (code === "identity_expired" && provider) {
    const { account } = identityAccount(provider);
    return `The sender didn't link ${account} in time, so the event was dropped. After linking, they can post again.`;
  }
  return ownLabel(LOOP_REASON_LABELS, code) ?? humanizeLoopCode(code);
}
export const LOOP_WEBHOOK_ERROR_LABELS: Record<string, string> = {
  ssrf_refused: "This URL is not allowed. Use a public HTTP(S) endpoint.",
  not_sent: "Could not connect to the endpoint. Nothing was sent.",
  ambiguous: "Delivery could not be confirmed. The endpoint may have received the request.",
  timeout: "The request timed out.",
  timed_out: "The request timed out.",
  rate_limited: "The endpoint is rate limiting requests. Try again later.",
  redirect_refused: "The endpoint returned a redirect. Use its final URL.",
  http_rejected: "The endpoint rejected the request.",
  invalid_configuration: "Check the webhook URL and authentication settings.",
  test_failed: "Test send failed. Try again.",
};
export function loopWebhookErrorLabel(code: string): string {
  return ownLabel(LOOP_WEBHOOK_ERROR_LABELS, code) ?? loopReasonLabel(code);
}
export function loopChannelKindLabel(kind: string): string {
  const labels: Record<string, string> = {
    http_webhook: "Webhook",
    outgoing_webhook: "Webhook",
    webhook: "Webhook",
    slack: "Slack",
    slack_channel: "Slack",
    slack_thread: "Slack",
    slack_dm: "Slack",
    github: "GitHub",
    github_issue: "GitHub issue",
    github_pr: "GitHub pull request",
    gitlab: "GitLab",
    gitlab_issue: "GitLab issue",
    gitlab_merge_request: "GitLab merge request",
    unc: "unc",
  };
  return labels[kind] ?? humanizeLoopCode(kind);
}

/** Labels cover internal Events as well as selectable triggers. Never display routing keys as copy. */
export function loopEventTypeLabel(
  provider: { eventLabels: Record<string, string> } | undefined,
  type: string | null | undefined,
): string {
  return (type ? provider?.eventLabels[type] : undefined) ?? "Unknown event";
}
