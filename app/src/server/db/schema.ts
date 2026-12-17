import {
  dispatchedStopLeaseDeadlineSql,
  effectiveDueAtSql,
  liveCanvasPullExpirySql,
  pendingNotificationDeadlineSql,
} from "./effective-due";
import { pendingNotificationSubjectSql } from "./notification-keys";
import { notDetachedTombstone } from "./task-channel-identity";
import type { AgentResourceUsage } from "@/lib/agent-resource-usage";
import { resultAcceptOutcomeStatuses } from "@/lib/result-accept-outcome";
import type { ChatFailureNotice, StoredFailureNotice } from "@/server/engine/chat-failure-events";
import type { CollabParentAcceptance } from "@/server/engine/results/parent-acceptance-schema";
import type { KbsTrustAnchor, PullRequestOperationEvidence } from "./json-types";
import { loopHistoryJsonb } from "./loop-history";
import type { SnapshotArchive } from "@/lib/diff-snapshot";
import type { ForgeAutomation } from "@/lib/forge-automation";
import type { RenderedSlackHandoffCard } from "@/server/integrations/slack/handoff-render";
import type { RenderedSlackResultCard } from "@/server/integrations/slack/result-card-render";
import type { SlackWriteWarningCode } from "@/lib/slack-write-warnings";
import type { OnboardingSources, OnboardingDraft, GithubOutcome } from "@/lib/onboarding";
import type {
  UserCredentialFence,
  CredentialIdentity,
  GitCredentialPrincipal,
  CoverageFence,
} from "@/lib/connection-label";
import type { GitCredentialAuthority } from "@/server/git/credentials";
import type { RuntimeCommandBody } from "@/server/runtime/protocol";
import type { WireCommandId } from "@/server/runtime/command-id";
import type { VerifiedRepositoryOwner } from "@/server/git/verified-repository-owner";
import type { AnyPgColumn, PgTableExtraConfigValue } from "drizzle-orm/pg-core";
import {
  bigint,
  bigserial,
  boolean,
  char,
  check,
  customType,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  pgSequence,
  primaryKey,
  real,
  serial,
  text,
  timestamp,
  unique,
  uniqueIndex,
  varchar,
  vector,
  uuid,
} from "drizzle-orm/pg-core";
import { defineRelations, sql, type SQL } from "drizzle-orm";
import type { JsonObject, JsonValue } from "@/lib/json-value";
import type {
  HandoffTargetLabelInterval,
  ChildAdmissionSource,
  TaskExecutionPolicy,
  TaskIntegrationProvenance,
  TaskCodeTarget,
  LoopRevisionConfig,
  IntegrationChannelContextActor,
  LoopRuntimeRouting,
  LoopTriggerSnapshot,
  PayloadSchema,
  IntegrationActor,
  IntegrationInputPresentationJson,
  IntegrationActivationGate,
  IntegrationDecisionActivation,
  IntegrationPreparedOccurrence,
  NormalizedEnvelope,
  IntegrationCondition,
  IntegrationScopedKey,
  IntegrationAccessTarget,
  IntegrationCapabilityTarget,
  IntegrationAttachmentDescriptor,
  CandidateSnapshot,
  RenderedIntent,
  IntegrationClaimAcceptance,
  IntegrationRoutingTraceEntry,
  OutboxDestinationSnapshot,
  OutboxOpPayload,
  OutboxActor,
  OutboxReceipt,
  OutboxOpType,
  OutboxStatus,
  OutboxLaneRole,
  DisclosureEntity,
  DisclosureScope,
  ResultDocumentPublicationRef,
  SlackCanvasSourceAuthority,
  SlackCanvasPublicationSnapshot,
  SlackCanvasPublicationPrincipal,
  SlackCanvasChannelAuthority,
  SlackCanvasInstallationAuthority,
  SlackCanvasPublicationLinkReceipt,
  SlackCanvasPublicationRefusalCode,
  DisclosureConsentSnapshot,
  DisclosureMessageRef,
  DisclosureUnfurlRef,
  SpawnRepoExpiry,
  ChatInputOrigin,
  AgentConfig,
  AgentPromptSnapshotFingerprint,
  WorkflowAgentOverrides,
  AgentTokenUsageJson,
  ArtifactRefData,
  CanvasObservationMetadata,
  EventPayloadJson,
  PlaywrightSession,
  ProjectFlags,
  StoredMemorySettings,
  MessageChoicesJson,
  PendingAnswerJson,
  PollEpisodeActions,
  PollGuardrailSettings,
  RuntimeAdapterEntry,
  RuntimeUsageByAdapter,
  SlackRosterWarning,
  ResultDisplayMetadata,
  ResultProviderReceipt,
  UserQuestionItemsJson,
  DocumentAccessRequestJson,
  ChannelAttachmentRequestJson,
  WorkerAgentOverrides,
  AccountIntegrationConfig,
  AccountIntegrationCoverageEntry,
  WebhookBotDenied,
  WebhookSetupFailure,
  IntegrationChangeKind,
  WebhookDeliveryScope,
  WebhookDeliveryStatus,
  WebhookRetryRoute,
  WebhookRetryRepoSnapshot,
  InstanceSettingKey,
  InstanceSettingValue,
} from "./json-types";
import type {
  RemoteHookCredentialWitness,
  RemoteHookInstallationEnvelope,
  RemoteHookInstallationSource,
  RemoteHookManualBlock,
  RemoteHookManualResolution,
  RemoteHookRegistrarKind,
  RemoteHookRetryEnvelope,
  RemoteHookTarget,
  RemoteHookTerminalOutcome,
} from "@/server/git/remote-hook-contracts";
import type { ProjectHarnessSettings } from "@/lib/harness-settings";
import { PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES } from "@/lib/pending-agent-input";
import { chatTextVec } from "@/server/db/text-search";
import { RUNTIME_NAME_MAX_LENGTH } from "@/lib/runtime-limits";
import { DEFAULT_POLL_GUARDRAIL_SETTINGS } from "@/lib/guardrails";
import {
  PRE_PUSH_HOOK_TIMEOUT_DEFAULT_SECONDS,
  PRE_PUSH_HOOK_TIMEOUT_MAX_SECONDS,
  PRE_PUSH_HOOK_TIMEOUT_MIN_SECONDS,
} from "@/lib/pre-push-hook";
import type { AgentErrorKind, AgentRetryReason } from "@/lib/agent-error-kind";
import {
  AGENT_RULE_CONTENT_MAX,
  AGENT_RULE_NAME_MAX,
  COMMAND_GUARDRAIL_NAME_MAX,
  COMMAND_GUARDRAIL_REASON_MAX,
  MODEL_MATCH_MAX,
  ORDERED_PROJECT_ITEM_POSITION_MAX,
} from "@/lib/agent-rules";
import {
  MAX_AUTO_COMPACT_TOKENS,
  MAX_MAX_COMPACTIONS,
  MIN_AUTO_COMPACT_TOKENS,
  MIN_MAX_COMPACTIONS,
  PROJECT_MODEL_MATCH_MAX,
} from "@/lib/model-compaction-policy";
import { DEFAULT_NOTIFICATION_PREFS } from "@/lib/notification-categories";
import type {
  NotificationPrefs,
  NotificationCategory,
  NotificationSeverity,
} from "@/lib/notification-categories";
import { DEFAULT_UI_PREFS } from "@/lib/ui-theme";
import type { UiPrefs } from "@/lib/ui-theme";
import type {
  AssessMode,
  PlanGate,
  TaskClosureCause,
  TaskOutcome,
  TaskPhase,
} from "@/lib/task-state/axes";
import type { LifecycleSubjectKind } from "@/lib/lifecycle-events";
import type {
  ProviderEventKind,
  ProviderEventPayload,
  ProviderEventProvider,
  ProviderEventResolution,
  ProviderEventSubjectKind,
} from "@/lib/provider-event-receipts";
import type { CommandIngress, CommandScope } from "@/lib/task-state/commands";
import type {
  ResultPublishStage,
  TaskEffectKind,
  TaskEffectResult,
  TaskEffectStatus,
} from "@/lib/task-state/effects";
export { PROJECT_CLEANUP_COMMAND_MAX, PROJECT_DESCRIPTION_MAX } from "@/lib/project-description";

/**
 * The database clock, truncated to the resolution a JavaScript `Date` can hold.
 *
 * Any column the task-state owner compare-and-swap pins in an `expected` set is
 * read back through the driver as a `Date` and re-bound as a millisecond
 * parameter. Postgres `now()` is `timestamptz(6)`, so a value written by the
 * bare function compares unequal to every round-trip of itself and the CAS can
 * never match. Use this wherever such a column takes its value from SQL rather
 * than from the application clock — as a `DEFAULT`, or inside an `UPDATE … SET`
 * expression that has to read the pre-update row.
 */
export const MILLISECOND_NOW = sql`date_trunc('milliseconds', now())`;

const tsvector = customType<{ data: string; driverData: string }>({
  dataType() {
    return "tsvector";
  },
});

const sqlIntegerLiteral = (value: number) => sql.raw(String(value));

/* ——— Better Auth + organization (accounts) ——— */

export const users = pgTable(
  "users",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    email: text("email").notNull().unique(),
    emailVerified: boolean("email_verified").notNull().default(false),
    image: text("image"),
    gitEmail: text("git_email"),
    /** Per-user web-push notification preferences. Merged with DEFAULT_NOTIFICATION_PREFS at read time. */
    notificationPrefs: jsonb("notification_prefs")
      .$type<NotificationPrefs>()
      .notNull()
      .default(DEFAULT_NOTIFICATION_PREFS),
    /** Per-user UI theme + dark-mode preferences. Merged with DEFAULT_UI_PREFS at read time. */
    uiPrefs: jsonb("ui_prefs").$type<UiPrefs>().notNull().default(DEFAULT_UI_PREFS),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("users_name_idx").on(t.name),
    index("users_created_at_id_idx").on(t.createdAt, t.id),
  ],
);

/**
 * Operator-level key/jsonb settings for the whole unc instance. Instance
 * admins write them. Secret fields are app-secret envelopes (`as1.`) under
 * APP_SECRETS_KEYRING; the CHECK refuses plaintext secret keys.
 */
export const instanceSettings = pgTable(
  "instance_settings",
  {
    key: text("key").$type<InstanceSettingKey>().primaryKey(),
    value: jsonb("value").$type<InstanceSettingValue>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check(
      "instance_settings_key_check",
      sql`${t.key} IN ('github_app', 'auth_config', 'telemetry', 'unc_cloud', 'private_forge_hosts', 'git_upgrade', 'git_upgrade_clearance', 'git_machine', 'git_release')`,
    ),
    check(
      "instance_settings_private_forge_hosts_shape",
      sql`${t.key} <> 'private_forge_hosts' OR (
        jsonb_typeof(${t.value}) = 'object'
        AND ${t.value} ? 'rules'
        AND jsonb_typeof(${t.value}->'rules') = 'array'
      )`,
    ),
    check(
      "instance_settings_auth_config_shape",
      sql`${t.key} <> 'auth_config' OR (
        ${t.value} ? 'revision'
        AND jsonb_typeof(${t.value}->'revision') = 'number'
        AND ${t.value}->>'revision' ~ '^[0-9]+$'
        AND (${t.value}->>'revision')::numeric <= 9007199254740991
      )`,
    ),
    check(
      "instance_settings_github_app_encrypted",
      sql`${t.key} <> 'github_app' OR (
        jsonb_typeof(${t.value}) = 'object'
        AND ${t.value}->>'clientSecretCiphertext' LIKE 'as1.%'
        AND ${t.value}->>'privateKeyCiphertext' LIKE 'as1.%'
        AND (${t.value}->>'webhookSecretCiphertext' IS NULL OR ${t.value}->>'webhookSecretCiphertext' LIKE 'as1.%')
        AND NOT (${t.value} ?| ARRAY['clientSecret', 'privateKey', 'webhookSecret'])
      )`,
    ),
    check(
      "instance_settings_unc_cloud_encrypted",
      sql`${t.key} <> 'unc_cloud' OR (
        jsonb_typeof(${t.value}) = 'object'
        AND (${t.value}->>'client_secret_enc' IS NULL OR ${t.value}->>'client_secret_enc' LIKE 'as1.%')
        AND (${t.value}->>'registration_access_token_enc' IS NULL OR ${t.value}->>'registration_access_token_enc' LIKE 'as1.%')
        AND (${t.value} - ARRAY['registration_state', 'client_id', 'client_secret_enc', 'registration_access_token_enc', 'registration_client_uri', 'registered_url', 'pending_url', 'registered_at', 'registration_invalid_reason', 'registration_invalid_at', 'capabilities', 'capabilities_fetched_at', 'capabilities_client_id']) = '{}'::jsonb
      )`,
    ),
    check(
      "instance_settings_telemetry_shape",
      sql`${t.key} <> 'telemetry' OR (
        jsonb_typeof(${t.value}) = 'object'
        AND ${t.value} ?& ARRAY['instance_id', 'salt', 'last_sent_day', 'last_sent_at']
        AND jsonb_typeof(${t.value}->'salt') = 'string'
      )`,
    ),
  ],
);

/** Organization (account) — Better Auth `organization` model. */
export const accounts = pgTable(
  "accounts",
  {
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    kbsUrl: text("kbs_url"),
    kbsAuthorityType: text("kbs_authority_type").$type<"trustee">(),
    kbsTrustAnchor: jsonb("kbs_trust_anchor").$type<KbsTrustAnchor>(),
    logo: text("logo"),
    metadata: text("metadata"),
    deletionStartedAt: timestamp("deletion_started_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [
    check(
      "accounts_kbs_config_check",
      sql`(${t.kbsUrl} IS NULL AND ${t.kbsAuthorityType} IS NULL AND ${t.kbsTrustAnchor} IS NULL) OR (${t.kbsUrl} IS NOT NULL AND ${t.kbsAuthorityType} = 'trustee' AND ${t.kbsAuthorityType} IS NOT NULL AND ${t.kbsTrustAnchor} IS NOT NULL)`,
    ),
  ],
);

export const accountKeyStatusEnum = ["active", "retiring", "retired"] as const;
export type AccountKeyStatus = (typeof accountKeyStatusEnum)[number];
export const accountKeys = pgTable(
  "account_keys",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    publicKey: text("public_key").notNull(),
    privateKeyWrapped: text("private_key_wrapped"),
    authoritySignature: text("authority_signature"),
    status: text("status").$type<AccountKeyStatus>().notNull(),
    retireRequestedAt: timestamp("retire_requested_at", { mode: "date", withTimezone: true }),
    retiredAt: timestamp("retired_at", { mode: "date", withTimezone: true }),
    resealLastError: text("reseal_last_error"),
    resealRetryAttempts: integer("reseal_retry_attempts").notNull().default(0),
    resealRetryNotBefore: timestamp("reseal_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    resealDueAt: timestamp("reseal_due_at", { mode: "date", withTimezone: true }),
    resealClaimToken: text("reseal_claim_token"),
    resealClaimUntil: timestamp("reseal_claim_until", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("account_keys_active_uidx")
      .on(t.accountId)
      .where(sql`${t.status} = 'active'`),
    index("account_keys_account_idx").on(t.accountId),
    index("account_keys_reseal_due_idx")
      .on(effectiveDueAtSql(t.resealDueAt, t.resealRetryNotBefore), t.id)
      .where(sql`${t.resealDueAt} IS NOT NULL AND ${t.resealClaimToken} IS NULL`),
    index("account_keys_reseal_claim_idx")
      .on(t.resealClaimUntil, t.id)
      .where(sql`${t.resealClaimUntil} IS NOT NULL`),
    check(
      "account_keys_custody_check",
      sql`(${t.privateKeyWrapped} IS NOT NULL) <> (${t.authoritySignature} IS NOT NULL)`,
    ),
    check("account_keys_status_check", sql`${t.status} IN ('active', 'retiring', 'retired')`),
  ],
);

export const secretScopeEnum = ["account", "project", "runtime"] as const;
export type SecretScope = (typeof secretScopeEnum)[number];
export const secrets = pgTable(
  "secrets",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    scope: text("scope").$type<SecretScope>().notNull(),
    scopeId: text("scope_id").notNull(),
    name: text("name").notNull(),
    kid: text("kid")
      .notNull()
      .references(() => accountKeys.id, { onDelete: "restrict" }),
    ciphertext: text("ciphertext").notNull(),
    bindPurpose: text("bind_purpose").notNull(),
    bindTarget: text("bind_target").notNull(),
    bindLabel: text("bind_label").notNull(),
    last4: text("last4"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("secrets_scope_name_uidx").on(t.scope, t.scopeId, t.name),
    index("secrets_account_idx").on(t.accountId),
    index("secrets_kid_idx").on(t.kid),
    check("secrets_scope_check", sql`${t.scope} IN ('account', 'project', 'runtime')`),
  ],
);

export const sessions = pgTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    token: text("token").notNull().unique(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    activeOrganizationId: text("active_organization_id").references(() => accounts.id, {
      onDelete: "set null",
    }),
  },
  (t) => [
    index("sessions_user_id_idx").on(t.userId),
    index("sessions_expiry_idx").on(t.expiresAt, t.id),
  ],
);

export const credentialAccounts = pgTable(
  "credential_accounts",
  {
    id: text("id").primaryKey(),
    // Better Auth resolves an account by `(provider_id, account_id)`.
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    forgeLogin: text("forge_login"),
    forgeCreatedAt: timestamp("forge_created_at", { mode: "date", withTimezone: true }),
    // The OAuth client that issued the stored forge tokens. Null for links stored before
    // issuers were recorded; those verify by refreshing with the configured client.
    oauthClientId: text("oauth_client_id"),
    cloudOrgId: text("cloud_org_id"),
    cloudOrgSlug: text("cloud_org_slug"),
    cloudScopes: text("cloud_scopes").array(),
    cloudClientId: text("cloud_client_id"),
    cloudSub: text("cloud_sub"),
    cloudGrantId: text("cloud_grant_id"),
    cloudGrantGen: bigint("cloud_grant_gen", { mode: "number" }),
    cloudGrantAcked: boolean("cloud_grant_acked"),
    cloudReauthRequiredAt: timestamp("cloud_reauth_required_at", {
      mode: "date",
      withTimezone: true,
    }),
    gitlabInstanceId: text("gitlab_instance_id")
      .generatedAlwaysAs(
        sql`CASE WHEN provider_id LIKE 'gitlab:%' THEN substring(provider_id from 8) ELSE NULL END`,
      )
      .references((): AnyPgColumn => accountIntegrations.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accessToken: text("access_token_ciphertext"),
    refreshToken: text("refresh_token_ciphertext"),
    idToken: text("id_token_ciphertext"),
    accessTokenExpiresAt: timestamp("access_token_expires_at", {
      mode: "date",
      withTimezone: true,
    }),
    refreshTokenExpiresAt: timestamp("refresh_token_expires_at", {
      mode: "date",
      withTimezone: true,
    }),
    scope: text("scope"),
    password: text("password"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("credential_accounts_user_id_idx").on(t.userId),
    uniqueIndex("credential_accounts_provider_account_uidx").on(t.providerId, t.accountId),
    uniqueIndex("credential_accounts_user_provider_uidx").on(t.userId, t.providerId),
    index("credential_accounts_gitlab_instance_idx").on(t.gitlabInstanceId),
    check(
      "credential_accounts_unc_cloud_org",
      sql`(${t.providerId} = 'unc_cloud') = (${t.cloudOrgId} IS NOT NULL)`,
    ),
  ],
);

export const verifications = pgTable("verifications", {
  id: text("id").primaryKey(),
  identifier: text("identifier").notNull(),
  value: text("value").notNull(),
  expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
  createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/**
 * Max length of `members.title` and `project_members.responsibility`. Enforced
 * at the tRPC write boundary, not by a DB constraint — same reasoning as
 * {@link PROJECT_DESCRIPTION_MAX}: both fields are injected into every agent's
 * prompt on every spawn, so the cap is about per-spawn context cost.
 */
export const MEMBER_TITLE_MAX = 120;
export const PROJECT_RESPONSIBILITY_MAX = 280;

export const members = pgTable(
  "members",
  {
    id: text("id").primaryKey(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    position: integer("position").notNull().default(0),
    /**
     * Free-text job title on the ACCOUNT membership ("Head of Product").
     *
     * **Descriptive metadata for agents, never authorization.** Nothing in the
     * codebase may read this to decide what someone is allowed to do — the
     * authorization field on this row is `role`, and it is the only one.
     * Injected into agent prompts via the org directory
     * (`server/engine/directory.ts`), which is why it is length-capped at the
     * write boundary ({@link MEMBER_TITLE_MAX}).
     */
    title: text("title"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [
    index("members_organization_id_idx").on(t.organizationId),
    index("members_user_id_idx").on(t.userId),
    // Prevents duplicate-member races between concurrent invitation accepts /
    // tRPC paths. Acceptance flow translates the unique-violation back to
    // a CONFLICT naming the organization — see app/src/server/invitations/accept.ts.
    unique("members_org_user_uidx").on(t.organizationId, t.userId),
  ],
);

/**
 * Durable browser-socket revocation marker. Membership ids are never reused,
 * so one row permanently identifies every `/ws/ui` and `/ws/user` socket that
 * authenticated through the removed membership. The row deliberately has no
 * foreign keys: it must survive deletion of both the membership and, long
 * enough for every app instance to observe it, its former account or user.
 */
export const uiMembershipInvalidations = pgTable(
  "ui_membership_invalidations",
  {
    membershipId: text("membership_id").primaryKey(),
    accountId: text("account_id").notNull(),
    userId: text("user_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("ui_membership_invalidations_account_user_idx").on(t.accountId, t.userId)],
);

export const invitations = pgTable(
  "invitations",
  {
    id: text("id").primaryKey(),
    /** Email-delivered bearer secret. Manual and legacy links use the row id. */
    redeemToken: text("redeem_token").unique(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    /** The handle an admin invited by; null for invitations made by email. Shown instead of `email`. */
    handle: text("handle"),
    role: text("role"),
    status: text("status").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    inviterId: text("inviter_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("invitations_organization_id_idx").on(t.organizationId),
    // One live invitation per (organization, email): concurrent creates
    // serialize on this index. Expired pending rows are moved to `expired`
    // before a reissue inserts.
    uniqueIndex("invitations_org_email_pending_uidx")
      .on(t.organizationId, t.email)
      .where(sql`${t.status} = 'pending'`),
  ],
);

/* ——— Domain ——— */

export const gitProviderEnum = ["github", "gitlab"] as const;
export type GitProvider = (typeof gitProviderEnum)[number];

/** One repository hook a hard deletion's teardown abandoned, and why. */
export interface HardDeletionAbandonedHook {
  projectId: string;
  repoUrl: string;
  hookId: string;
  reason: string;
  at: string;
}

export const integrationProviderEnum = pgEnum("integration_provider", [
  "slack",
  "mcp",
  "gitlab_instance",
  "github_app",
  "gitlab_bot",
  "git_pat",
]);
export type IntegrationProvider = (typeof integrationProviderEnum.enumValues)[number];

export const integrationAccessModeEnum = pgEnum("integration_access_mode", [
  "all_projects",
  "selected_projects",
]);
export type IntegrationAccessMode = (typeof integrationAccessModeEnum.enumValues)[number];

export const accountIntegrationDisabledReasonEnum = pgEnum("account_integration_disabled_reason", [
  "uninstalled",
  "revoked",
  "disconnected",
]);

export type McpAuthType = "none" | "bearer" | "oauth";

/**
 * Max length of `projects.description`. Enforced at the write boundary (the
 * the manager MCP tool and project tRPC mutations, not by a DB constraint: the
 * value is injected into every agent's prompt on every spawn, so the cap is
 * about per-spawn context cost. Anything longer belongs in memory, which is
 * retrieved on demand rather than always injected.
 */
/** Default retention window for conversational task data when the project override is NULL. */
export const DEFAULT_CONVERSATION_RETENTION_DAYS = 90;

function repositoryHookColumns() {
  return {
    webhookSecret: text("webhook_secret_ciphertext"),
    webhookId: text("webhook_id"),
    /** Integration whose App delivery mode requires a PAT hook restore after coverage ends. */
    webhookCutoverIntegrationId: text("webhook_cutover_integration_id"),
    /**
     * The `WEBHOOK_EVENTS_VERSION` (`git/webhook-setup.ts`) the hook named by
     * `webhookId` subscribes. A verified delivery from a lower version adds the
     * missing events to the hook once.
     */
    webhookEventsVersion: integer("webhook_events_version").notNull().default(0),
    /**
     * Integration id of the GitLab bot that registered the hook named by
     * `webhookId`; NULL means the project PAT did. No FK: a removed bot leaves
     * the id behind, and the mismatch with the selected credential re-registers.
     */
    webhookIntegrationId: text("webhook_integration_id"),
    /**
     * Set before the preceding hook is deleted for a replacement, cleared only
     * by a successful registration write. Non-null keeps the project unreconciled.
     */
    webhookReplacementPendingAt: timestamp("webhook_replacement_pending_at", {
      mode: "date",
      withTimezone: true,
    }),
    /** The selected GitLab bot got 403 on hook admin at this lifecycle revision. */
    webhookBotDenied: jsonb("webhook_bot_denied").$type<WebhookBotDenied>(),
    webhookSetupFailure: jsonb("webhook_setup_failure").$type<WebhookSetupFailure>(),
  };
}

export const projects = pgTable(
  "projects",
  {
    // Drizzle uses the first selected column to detect a missing project in left joins.
    id: text("id").primaryKey(),
    gitUpgrade: jsonb("git_upgrade").$type<import("../git/upgrade-state").UpgradeState>(),
    slug: text("slug").notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /**
     * Repository coordinates are nullable for repo-less projects.
     * `server/engine/repo.ts` owns repository checks. Git credentials live in
     * project-scoped secrets under `git_token`.
     */
    repoUrl: text("repo_url"),
    defaultBranch: text("default_branch"),
    /** Null selects the default task branch naming scheme. */
    branchNameTemplate: text("branch_name_template"),
    gitProvider: text("git_provider").$type<GitProvider>(),
    /**
     * Forge-side repository id from the selected coverage candidate or the
     * authenticated PAT repository validation. Written with `repoUrl`; null
     * when the repository identity has not been resolved.
     */
    forgeRepoId: text("forge_repo_id"),
    /** Explicit repository-bound bootstrap choices; retained when a choice becomes invalid. */
    forgeAutomation: jsonb("forge_automation").$type<ForgeAutomation>(),
    /** Durable staging authority; repository saves and explicit Connect rotate it. */
    forgeAutomationEpoch: text("forge_automation_epoch")
      .notNull()
      .default(sql`gen_random_uuid()::text`),
    /** PAT owner identity cached when the project token is validated. */
    gitTokenLogin: text("git_token_login"),
    gitTokenEmail: text("git_token_email"),
    /**
     * Free-text "what is this project" blurb, injected into every agent's
     * initial prompt (coordinator/worker via `buildSharedContext`, manager via
     * its `[project]` block). Load-bearing for a repo-less project: its agents
     * spawn into an empty scratch dir with no code to read, so without this they
     * have no idea what the project even is — which breaks routing, not just
     * orientation. NULL = absent (the prompt block is omitted entirely), which is
     * why this is nullable rather than `notNull().default("")` like
     * `workflows.description`: write surfaces must be able to clear it.
     * Capped at {@link PROJECT_DESCRIPTION_MAX} at the write boundary — it is
     * re-injected on every spawn, so an unbounded field is an unbounded
     * per-spawn context cost.
     */
    description: text("description"),
    /** FK to roles.id maintained via migration SQL (avoids circular type ref with roles table). */
    managerRoleId: text("manager_role_id"),
    ...repositoryHookColumns(),
    nudgeOnMergeConflict: boolean("nudge_on_merge_conflict").notNull().default(true),
    autoResumeOnQuota: boolean("auto_resume_on_quota").notNull().default(true),
    /**
     * Master switch for this project's memory system. OFF hides the memory
     * MCP tools from every agent connection (manager included), strips
     * memory content from prompts, and skips dreaming. Read-only "inject
     * into all prompts" memories are unaffected — they behave like project
     * rules, not the interactive memory system.
     */
    memoryEnabled: boolean("memory_enabled").notNull().default(true),
    /**
     * Search branching is controlled by `memory_settings.search_mode`.
     * This field is read by `memory.getSettings` and writable through
     * `project.update`, but no code branches on it.
     */
    memoryEmbeddingSearch: boolean("memory_embedding_search").notNull().default(false),
    /**
     * How many days archived task data is retained after canonical closure.
     * The `task-data-retention` due-work job hard-deletes archived
     * (`completed`/`cancelled`) tasks past this window and reclaims their runtime data
     * (worktrees, uploads, per-agent Claude session transcripts). Nullable: `NULL`
     * disables retention cleanup for the project. Defaults to 30 (cleanup on by
     * default).
     */
    /**
     * Shell command run in a retained worktree when its agent is done with it —
     * a retired worker, a validator stopped through `stop_agent`, or any tree a
     * closed task left on disk. Runs on the runtime through `CleanWorktree`
     * with the worktree as cwd, capped at 300s, best-effort.
     *
     * NULL or blank means the feature is off for the project. It is NOT run
     * before a worktree is removed (the removal reclaims everything anyway) and
     * NOT on respawn-shaped stops — resume, session reset, validator recycle —
     * where the same agent comes straight back into the same directory and
     * would only pay for a cold rebuild.
     */
    cleanupCommand: text("cleanup_command"),
    taskDataRetentionDays: integer("task_data_retention_days").default(30),
    /** NULL means use {@link DEFAULT_CONVERSATION_RETENTION_DAYS}. Behavior lands in W4c. */
    conversationRetentionOverrideDays: integer("conversation_retention_override_days"),
    /**
     * Per-project memory embedding settings (nullable JSONB). Absent fields are
     * merged with defaults by `resolveMemorySettings`.
     */
    memorySettings: jsonb("memory_settings").$type<StoredMemorySettings>(),
    /** Versioned per-adapter project launch settings. Null uses the resolver defaults. */
    harnessSettings: jsonb("harness_settings").$type<ProjectHarnessSettings>(),
    /**
     * Nullable JSONB bag of per-project provider-report flags. See {@link ProjectFlags}.
     */
    flags: jsonb("flags").$type<ProjectFlags>(),
    /**
     * Set while project or account deletion cleans provider documents. New
     * Canvas disclosures and provisioning stop while it is set.
     */
    canvasDeletionStartedAt: timestamp("canvas_deletion_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    /** Strict, versioned polling-loop escalation settings. */
    pollGuardrailSettings: jsonb("poll_guardrail_settings")
      .$type<PollGuardrailSettings>()
      .notNull()
      .default(DEFAULT_POLL_GUARDRAIL_SETTINGS),
    /**
     * User-controllable display order in the left sidebar (global, shared
     * across org members). Lower sorts first; ties broken by createdAt. New
     * projects get max(position)+1 within the account at create time.
     */
    position: integer("position").notNull().default(0),
    /**
     * Max concurrent validation todos the validator agent may hold for this
     * project (validation refactor). Throttles parallel validation passes.
     */
    validatorMaxTodos: integer("validator_max_todos").notNull().default(2),
    /**
     * Seconds the runtime lets the repository's `pre-push` hook run before a
     * push; the hook is killed and the push fails past it. Bounds in
     * `@/lib/pre-push-hook`.
     */
    prePushHookTimeoutSeconds: integer("pre_push_hook_timeout_seconds")
      .notNull()
      .default(PRE_PUSH_HOOK_TIMEOUT_DEFAULT_SECONDS),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("projects_forge_seed_targets_idx")
      .on(t.gitProvider, t.id)
      .where(sql`${t.forgeAutomation} IS NOT NULL`),
    uniqueIndex("projects_account_slug_uidx").on(t.accountId, t.slug),
    unique("projects_account_id_uidx").on(t.accountId, t.id),
    index("projects_account_id_idx").on(t.accountId),
    check(
      "projects_poll_guardrail_settings_check",
      sql`jsonb_typeof(${t.pollGuardrailSettings}) = 'object'
        AND ${t.pollGuardrailSettings} ?& ARRAY['version','revision','mode','audienceMask','windowMs','nudgeThreshold','interruptThreshold','interruptDelayMs']
        AND (${t.pollGuardrailSettings} - 'version' - 'revision' - 'mode' - 'audienceMask' - 'windowMs' - 'nudgeThreshold' - 'interruptThreshold' - 'interruptDelayMs') = '{}'::jsonb
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'version') = 'number'
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'revision') = 'number'
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'mode') = 'string'
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'audienceMask') = 'number'
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'windowMs') = 'number'
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'nudgeThreshold') = 'number'
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'interruptThreshold') = 'number'
        AND jsonb_typeof(${t.pollGuardrailSettings} -> 'interruptDelayMs') = 'number'
        AND (${t.pollGuardrailSettings} ->> 'version') ~ '^[0-9]+$'
        AND (${t.pollGuardrailSettings} ->> 'revision') ~ '^[0-9]+$'
        AND (${t.pollGuardrailSettings} ->> 'audienceMask') ~ '^[0-9]+$'
        AND (${t.pollGuardrailSettings} ->> 'windowMs') ~ '^[0-9]+$'
        AND (${t.pollGuardrailSettings} ->> 'nudgeThreshold') ~ '^[0-9]+$'
        AND (${t.pollGuardrailSettings} ->> 'interruptThreshold') ~ '^[0-9]+$'
        AND (${t.pollGuardrailSettings} ->> 'interruptDelayMs') ~ '^[0-9]+$'
        AND (${t.pollGuardrailSettings} ->> 'version')::integer = 1
        AND (${t.pollGuardrailSettings} ->> 'revision')::bigint BETWEEN 0 AND 2147483647
        AND ${t.pollGuardrailSettings} ->> 'mode' IN ('off','nudge','nudge_then_interrupt')
        AND (${t.pollGuardrailSettings} ->> 'audienceMask')::integer BETWEEN 0 AND 63
        AND (${t.pollGuardrailSettings} ->> 'mode' = 'off' OR (${t.pollGuardrailSettings} ->> 'audienceMask')::integer <> 0)
        AND (${t.pollGuardrailSettings} ->> 'windowMs')::integer BETWEEN 10000 AND 300000
        AND (${t.pollGuardrailSettings} ->> 'nudgeThreshold')::integer BETWEEN 3 AND 20
        AND (${t.pollGuardrailSettings} ->> 'interruptThreshold')::integer BETWEEN 4 AND 30
        AND (${t.pollGuardrailSettings} ->> 'interruptThreshold')::integer >= (${t.pollGuardrailSettings} ->> 'nudgeThreshold')::integer + 1
        AND (${t.pollGuardrailSettings} ->> 'interruptDelayMs')::integer BETWEEN 100 AND 5000
        AND (${t.pollGuardrailSettings} ->> 'interruptDelayMs')::integer < (${t.pollGuardrailSettings} ->> 'windowMs')::integer`,
    ),
    check(
      "projects_pre_push_hook_timeout_check",
      sql`${t.prePushHookTimeoutSeconds} BETWEEN ${sqlIntegerLiteral(PRE_PUSH_HOOK_TIMEOUT_MIN_SECONDS)} AND ${sqlIntegerLiteral(PRE_PUSH_HOOK_TIMEOUT_MAX_SECONDS)}`,
    ),
  ],
);

/** Rule observations are scoped to the repository identity checked by the provider. */
export const projectBranchRules = pgTable(
  "project_branch_rules",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    repoUrl: text("repo_url").notNull(),
    gitProvider: text("git_provider").$type<GitProvider>().notNull(),
    branch: text("branch").notNull(),
    requiresSignedCommits: boolean("requires_signed_commits"),
    readError: text("read_error").$type<"github_app_administration_read_required">(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  },
  (table) => [primaryKey({ columns: [table.projectId, table.branch] })],
);

/** One portable, native-dispatch command prefix. Policies combine additively. */
export const projectCommandGuardrails = pgTable(
  "project_command_guardrails",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    reason: text("reason").notNull(),
    commandPrefix: text("command_prefix").array().notNull(),
    modelMatch: text("model_match").notNull().default(""),
    audienceMask: integer("audience_mask").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("project_command_guardrails_project_order_idx").on(t.projectId, t.position, t.id),
    index("project_command_guardrails_project_enabled_idx").on(t.projectId, t.enabled),
    check(
      "project_command_guardrails_name_check",
      sql`char_length(${t.name}) BETWEEN 1 AND ${sqlIntegerLiteral(COMMAND_GUARDRAIL_NAME_MAX)}`,
    ),
    check(
      "project_command_guardrails_reason_check",
      sql`char_length(${t.reason}) BETWEEN 1 AND ${sqlIntegerLiteral(COMMAND_GUARDRAIL_REASON_MAX)}`,
    ),
    check(
      "project_command_guardrails_prefix_check",
      sql`array_ndims(${t.commandPrefix}) = 1
        AND cardinality(${t.commandPrefix}) BETWEEN 1 AND 16
        AND array_position(${t.commandPrefix}, NULL) IS NULL
        AND array_to_string(${t.commandPrefix}, ' ') ~ '^[A-Za-z0-9_./:@%+=,-]{1,64}( [A-Za-z0-9_./:@%+=,-]{1,64}){0,15}$'`,
    ),
    check(
      "project_command_guardrails_model_match_check",
      sql`char_length(${t.modelMatch}) <= ${sqlIntegerLiteral(MODEL_MATCH_MAX)} AND ${t.modelMatch} = btrim(${t.modelMatch})`,
    ),
    check("project_command_guardrails_audience_check", sql`${t.audienceMask} BETWEEN 1 AND 63`),
    check(
      "project_command_guardrails_position_check",
      sql`${t.position} BETWEEN 0 AND ${sqlIntegerLiteral(ORDERED_PROJECT_ITEM_POSITION_MAX)}`,
    ),
  ],
);

/**
 * Member–project settings: the member's git email override and optional curated
 * directory entry. The composite foreign keys keep both in the same account.
 *
 * Never an authorization source. Account membership and role come from
 * `members`, whether or not there is a row here.
 */
export const projectMembers = pgTable(
  "project_members",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    userId: text("user_id").notNull(),
    /**
     * What this person is responsible for on this project, in their own words
     * ("pricing + billing surface"). Nullable: a curated roster entry with no
     * stated responsibility is still useful ("this person is involved").
     * Length-capped at the write boundary ({@link PROJECT_RESPONSIBILITY_MAX})
     * because it is injected on every agent spawn.
     */
    responsibility: text("responsibility"),
    gitEmail: text("git_email"),
    inDirectory: boolean("in_directory").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_members_project_user_uidx").on(t.projectId, t.userId),
    index("project_members_account_user_idx").on(t.accountId, t.userId),
    // Both edges CASCADE deliberately: no new RESTRICT edge means the
    // pre-delete chains in `project.deleteForAccount` / `account.delete` /
    // `member.remove` need no change.
    // Offboarding a member drops their member–project settings.
    foreignKey({
      columns: [t.accountId, t.projectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "project_members_account_project_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [members.organizationId, members.userId],
      name: "project_members_account_member_fkey",
    }).onDelete("cascade"),
  ],
);

export const projectLinks = pgTable(
  "project_links",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    sourceProjectId: text("source_project_id").notNull(),
    targetProjectId: text("target_project_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_links_source_target_uidx").on(t.sourceProjectId, t.targetProjectId),
    foreignKey({
      columns: [t.accountId, t.sourceProjectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "project_links_source_account_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.accountId, t.targetProjectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "project_links_target_account_fkey",
    }).onDelete("cascade"),
  ],
);

/** One account-owned provider connection. Project access is a separate rule. */
export const accountIntegrations = pgTable(
  "account_integrations",
  {
    id: text("id").primaryKey(),
    rosterRetryAttempts: integer("roster_retry_attempts").notNull().default(0),
    rosterRetryFirstFailedAt: timestamp("roster_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    rosterRetryNotBefore: timestamp("roster_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    rosterRetryGaveUpAt: timestamp("roster_retry_gave_up_at", { mode: "date", withTimezone: true }),
    rosterRetryLastError: text("roster_retry_last_error"),
    teardownRetryAttempts: integer("teardown_retry_attempts").notNull().default(0),
    teardownRetryFirstFailedAt: timestamp("teardown_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    teardownRetryNotBefore: timestamp("teardown_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    teardownRetryGaveUpAt: timestamp("teardown_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    teardownRetryLastError: text("teardown_retry_last_error"),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: integrationProviderEnum("provider").notNull(),
    externalId: text("external_id"),
    config: jsonb("config").$type<AccountIntegrationConfig>(),
    /**
     * github_app: the complete repository list GitHub reported at the last sync.
     * gitlab_bot: the bot's Developer+ direct memberships at the last refresh.
     */
    coverage: jsonb("coverage").$type<AccountIntegrationCoverageEntry[]>(),
    accessMode: integrationAccessModeEnum("access_mode").notNull().default("all_projects"),
    displayName: text("display_name").notNull(),
    disabledAt: timestamp("disabled_at", { mode: "date", withTimezone: true }),
    disabledReason: accountIntegrationDisabledReasonEnum("disabled_reason"),
    lifecycleRevision: integer("lifecycle_revision").notNull().default(0),
    accessRevision: integer("access_revision").notNull().default(0),
    teardownPendingAt: timestamp("teardown_pending_at", { mode: "date", withTimezone: true }),
    teardownNextAttemptAt: timestamp("teardown_next_attempt_at", {
      mode: "date",
      withTimezone: true,
    }),
    teardownLastAttemptAt: timestamp("teardown_last_attempt_at", {
      mode: "date",
      withTimezone: true,
    }),
    healthCheckedAt: timestamp("health_checked_at", { mode: "date", withTimezone: true }),
    healthError: text("health_error"),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),

    mcpTransport: text("mcp_transport").$type<"http" | "stdio">(),
    mcpStdioCommand: text("mcp_stdio_command").$type<"npx" | "uvx">(),
    mcpStdioPackage: text("mcp_stdio_package"),
    mcpStdioArgs: jsonb("mcp_stdio_args").$type<string[]>(),
    alias: text("alias"),
    url: text("url"),
    authType: text("auth_type").$type<McpAuthType>(),
    oauthClientId: text("oauth_client_id"),
    oauthScopes: text("oauth_scopes"),
    oauthClientSource: text("oauth_client_source").$type<"dynamic" | "manual">(),
    oauthClientRedirectUri: text("oauth_client_redirect_uri"),
    oauthClientScope: text("oauth_client_scope"),

    rosterScanDueAt: timestamp("roster_scan_due_at", { mode: "date", withTimezone: true }),
    rosterClaimToken: text("roster_claim_token"),
    rosterClaimUntil: timestamp("roster_claim_until", { mode: "date", withTimezone: true }),
    teardownClaimToken: text("teardown_claim_token"),
    teardownClaimUntil: timestamp("teardown_claim_until", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("account_integrations_seed_slack_idx")
      .on(t.provider, t.id)
      .where(sql`${t.disabledAt} IS NULL`),
    index("account_integrations_roster_scan_due_at_idx")
      .on(effectiveDueAtSql(t.rosterScanDueAt, t.rosterRetryNotBefore), t.id)
      .where(
        sql`${t.rosterScanDueAt} IS NOT NULL AND ${t.rosterClaimToken} IS NULL AND ${t.rosterRetryGaveUpAt} IS NULL`,
      ),
    index("account_integrations_roster_claim_until_idx")
      .on(t.rosterClaimUntil, t.id)
      .where(sql`${t.rosterClaimUntil} IS NOT NULL`),
    index("account_integrations_teardown_claim_until_idx")
      .on(t.teardownClaimUntil, t.id)
      .where(sql`${t.teardownClaimUntil} IS NOT NULL`),
    index("account_integrations_teardown_due_idx")
      .on(effectiveDueAtSql(t.teardownNextAttemptAt, t.teardownRetryNotBefore), t.id)
      .where(
        sql`${t.teardownNextAttemptAt} IS NOT NULL AND ${t.teardownClaimToken} IS NULL AND ${t.teardownRetryGaveUpAt} IS NULL`,
      ),
    uniqueIndex("account_integrations_account_provider_external_uidx")
      .on(t.accountId, t.provider, t.externalId)
      .where(sql`${t.externalId} IS NOT NULL`),
    /**
     * One account per GitHub App installation. The predicate can't name the
     * `github_app` enum label: the label is added in the same migration batch,
     * and `provider::text` is not IMMUTABLE. The shape CHECK makes an all-digit
     * externalId equivalent to provider github_app, so every later provider
     * branch must refuse an all-digit externalId too.
     */
    uniqueIndex("account_integrations_github_app_installation_uidx")
      .on(t.externalId)
      .where(sql`${t.externalId} ~ '^[1-9][0-9]{0,19}$'`),
    index("account_integrations_coverage_gin").using("gin", t.coverage.op("jsonb_path_ops")),
    unique("account_integrations_account_id_uidx").on(t.accountId, t.id),
    unique("account_integrations_account_provider_id_uidx").on(t.accountId, t.provider, t.id),
    uniqueIndex("account_integrations_account_alias_uidx")
      .on(t.accountId, t.alias)
      .where(sql`${t.provider} = 'mcp'`),
    check(
      "account_integrations_provider_shape_v2_check",
      sql`(${t.provider} = 'slack'
          AND ${t.mcpTransport} IS NULL AND ${t.mcpStdioCommand} IS NULL
          AND ${t.mcpStdioPackage} IS NULL AND ${t.mcpStdioArgs} IS NULL
          AND ${t.config} IS NULL AND ${t.externalId} IS NULL AND ${t.coverage} IS NULL
          AND ${t.alias} IS NULL
          AND ${t.url} IS NULL
          AND ${t.authType} IS NULL
          AND ${t.oauthClientId} IS NULL
          AND ${t.oauthScopes} IS NULL
          AND ${t.oauthClientSource} IS NULL
          AND ${t.oauthClientRedirectUri} IS NULL
          AND ${t.oauthClientScope} IS NULL)
        OR (${t.provider} = 'mcp'
          AND ${t.config} IS NULL AND ${t.externalId} IS NULL AND ${t.coverage} IS NULL
          AND ${t.alias} IS NOT NULL
          AND ${t.mcpTransport} IS NOT NULL AND ${t.mcpTransport} IN ('http', 'stdio')
          AND ${t.authType} IS NOT NULL
          AND ((${t.mcpTransport} = 'http'
            AND ${t.url} IS NOT NULL AND ${t.authType} IN ('none', 'bearer', 'oauth')
            AND ${t.mcpStdioCommand} IS NULL AND ${t.mcpStdioPackage} IS NULL
            AND ${t.mcpStdioArgs} IS NULL)
          OR (${t.mcpTransport} = 'stdio'
            AND ${t.url} IS NULL AND ${t.authType} = 'none'
            AND ${t.oauthClientId} IS NULL AND ${t.oauthScopes} IS NULL
            AND ${t.oauthClientSource} IS NULL AND ${t.oauthClientRedirectUri} IS NULL
            AND ${t.oauthClientScope} IS NULL
            AND ${t.mcpStdioCommand} IS NOT NULL AND ${t.mcpStdioCommand} IN ('npx', 'uvx')
            AND ${t.mcpStdioPackage} IS NOT NULL
            AND ${t.mcpStdioArgs} IS NOT NULL AND jsonb_typeof(${t.mcpStdioArgs}) = 'array')))
        OR (${t.provider}::text = 'gitlab_instance'
          AND ${t.mcpTransport} IS NULL AND ${t.mcpStdioCommand} IS NULL
          AND ${t.mcpStdioPackage} IS NULL AND ${t.mcpStdioArgs} IS NULL
          AND ${t.externalId} IS NOT NULL AND ${t.externalId} !~ '^[0-9]+$'
          AND ${t.coverage} IS NULL AND ${t.config} IS NOT NULL
          AND jsonb_typeof(${t.config}) = 'object'
          AND ${t.config} ?& ARRAY['applicationId', 'clientSecretCiphertext']
          AND jsonb_typeof(${t.config}->'applicationId') = 'string'
          AND length(${t.config}->>'applicationId') > 0
          AND ${t.config}->>'clientSecretCiphertext' IS NOT NULL
          AND ${t.config}->>'clientSecretCiphertext' LIKE 'as1.%'
          AND NOT (${t.config} ? 'clientSecret')
          AND ${t.alias} IS NULL AND ${t.url} IS NULL AND ${t.authType} IS NULL
          AND ${t.oauthClientId} IS NULL AND ${t.oauthScopes} IS NULL
          AND ${t.oauthClientSource} IS NULL AND ${t.oauthClientRedirectUri} IS NULL
          AND ${t.oauthClientScope} IS NULL)
        OR (${t.provider}::text = 'github_app'
          AND ${t.mcpTransport} IS NULL AND ${t.mcpStdioCommand} IS NULL
          AND ${t.mcpStdioPackage} IS NULL AND ${t.mcpStdioArgs} IS NULL
          AND ${t.externalId} IS NOT NULL AND ${t.externalId} ~ '^[1-9][0-9]{0,19}$'
          AND ${t.config} IS NOT NULL AND jsonb_typeof(${t.config}) = 'object'
          AND ${t.config} ?& ARRAY['targetLogin', 'targetType', 'repositorySelection', 'boundByUserId']
          AND jsonb_typeof(${t.config}->'targetLogin') = 'string'
          AND ${t.config}->>'targetType' IN ('User', 'Organization')
          AND ${t.config}->>'repositorySelection' IN ('all', 'selected')
          AND ${t.coverage} IS NOT NULL AND jsonb_typeof(${t.coverage}) = 'array'
          AND ${t.alias} IS NULL AND ${t.url} IS NULL AND ${t.authType} IS NULL
          AND ${t.oauthClientId} IS NULL AND ${t.oauthScopes} IS NULL
          AND ${t.oauthClientSource} IS NULL AND ${t.oauthClientRedirectUri} IS NULL
          AND ${t.oauthClientScope} IS NULL)
        OR (${t.provider}::text = 'git_pat'
          AND ${t.externalId} IS NULL
          AND ${t.config} IS NOT NULL AND jsonb_typeof(${t.config}) = 'object'
          AND ${t.config} ?& ARRAY['provider','origin','owner','expiresAt','refreshSeq','verifiedSecret']
          AND coalesce(${t.config}->>'provider','') IN ('github','gitlab')
          AND jsonb_typeof(${t.config}->'origin') = 'string'
          AND jsonb_typeof(${t.config}->'owner') = 'object'
          AND jsonb_typeof(${t.config}->'refreshSeq') = 'number'
          AND ${t.coverage} IS NOT NULL AND jsonb_typeof(${t.coverage}) = 'array'
          AND ((${t.config}->'verifiedSecret' = 'null'::jsonb AND ${t.coverage} = '[]'::jsonb)
            OR (jsonb_typeof(${t.config}->'verifiedSecret') = 'object'
              AND (${t.config}->'verifiedSecret') ?& ARRAY['id','updatedAt']))
          AND ${t.mcpTransport} IS NULL AND ${t.mcpStdioCommand} IS NULL
          AND ${t.mcpStdioPackage} IS NULL AND ${t.mcpStdioArgs} IS NULL
          AND ${t.alias} IS NULL AND ${t.url} IS NULL AND ${t.authType} IS NULL
          AND ${t.oauthClientId} IS NULL AND ${t.oauthScopes} IS NULL
          AND ${t.oauthClientSource} IS NULL AND ${t.oauthClientRedirectUri} IS NULL
          AND ${t.oauthClientScope} IS NULL)
        OR (${t.provider}::text = 'gitlab_bot'
          AND ${t.mcpTransport} IS NULL AND ${t.mcpStdioCommand} IS NULL
          AND ${t.mcpStdioPackage} IS NULL AND ${t.mcpStdioArgs} IS NULL
          AND ${t.externalId} IS NOT NULL AND ${t.externalId} ~ '^[][a-z0-9.:-]+#[1-9][0-9]{0,19}$'
          AND ${t.config} IS NOT NULL AND jsonb_typeof(${t.config}) = 'object'
          AND ${t.config} ?& ARRAY['host', 'botUserId', 'botLogin', 'tokenKind', 'refreshSeq', 'namespaces']
          AND ${t.externalId} = (${t.config}->>'host') || '#' || (${t.config}->>'botUserId')
          AND ${t.config}->>'tokenKind' IN ('project_access_token', 'group_access_token', 'service_account')
          AND jsonb_typeof(${t.config}->'namespaces') = 'array'
          AND ${t.coverage} IS NOT NULL AND jsonb_typeof(${t.coverage}) = 'array'
          AND ${t.alias} IS NULL AND ${t.url} IS NULL AND ${t.authType} IS NULL
          AND ${t.oauthClientId} IS NULL AND ${t.oauthScopes} IS NULL
          AND ${t.oauthClientSource} IS NULL AND ${t.oauthClientRedirectUri} IS NULL
          AND ${t.oauthClientScope} IS NULL)`,
    ),
    check(
      "account_integrations_disabled_shape_check",
      sql`(${t.disabledAt} IS NULL) = (${t.disabledReason} IS NULL)`,
    ),
    check("account_integrations_lifecycle_revision_check", sql`${t.lifecycleRevision} >= 0`),
    check("account_integrations_access_revision_check", sql`${t.accessRevision} >= 0`),
  ],
);

/** A prepared OAuth callback id can be consumed only once. */
export const gitlabInstanceIdReservations = pgTable(
  "gitlab_instance_id_reservations",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
  },
  (t) => [index("gitlab_instance_reservations_account_idx").on(t.accountId)],
);

/** Disposable allowlist rows for selected-project access. */
export const accountIntegrationProjects = pgTable(
  "account_integration_projects",
  {
    accountIntegrationId: text("account_integration_id").notNull(),
    projectId: text("project_id").notNull(),
    accountId: text("account_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountIntegrationId, t.projectId] }),
    foreignKey({
      columns: [t.accountId, t.accountIntegrationId],
      foreignColumns: [accountIntegrations.accountId, accountIntegrations.id],
      name: "account_integration_projects_integration_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.accountId, t.projectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "account_integration_projects_project_fkey",
    }).onDelete("cascade"),
  ],
);

/**
 * Pending reconcile state for one GitHub App installation id, bound or not.
 * Every signed installation delivery bumps `generation` in its receipt claim
 * transaction; a successful reconcile that started at generation G raises
 * `reconciledGeneration` to G. The installation is pending while `generation`
 * is higher. `reconcileSeq` counts successful reconcile writes and fences a
 * reconcile against one that committed after its snapshot. The due and retry
 * columns follow the generic due-row protocol.
 */
export const githubAppInstallationReconciles = pgTable(
  "github_app_installation_reconciles",
  {
    installationId: text("installation_id").primaryKey(),
    generation: bigint("generation", { mode: "number" }).notNull().default(0),
    reconciledGeneration: bigint("reconciled_generation", { mode: "number" }).notNull().default(0),
    reconcileSeq: bigint("reconcile_seq", { mode: "number" }).notNull().default(0),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("github_app_installation_reconciles_expiry_idx").on(t.createdAt, t.installationId),
    index("github_app_installation_reconciles_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.installationId)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("github_app_installation_reconciles_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check(
      "github_app_installation_reconciles_generation_check",
      sql`${t.reconciledGeneration} >= 0 AND ${t.generation} >= ${t.reconciledGeneration} AND ${t.reconcileSeq} >= 0`,
    ),
    check("github_app_installation_reconciles_retry_check", sql`${t.retryAttempts} >= 0`),
  ],
);

/** Pending hook-mode demand for a project. Active leases survive a demand bump. */
export const projectHookReconciles = pgTable(
  "project_hook_reconciles",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    demandGeneration: bigint("demand_generation", { mode: "number" }).notNull().default(0),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("project_hook_reconciles_expiry_idx").on(t.createdAt, t.projectId),
    index("project_hook_reconciles_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.projectId)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("project_hook_reconciles_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check("project_hook_reconciles_retry_check", sql`${t.retryAttempts} >= 0`),
    check(
      "project_hook_reconciles_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    check("project_hook_reconciles_generation_check", sql`${t.demandGeneration} >= 0`),
  ],
);

/** Frozen hook deletion target. Completed rows retain the hook's cleanup identity. */
export const projectHookCleanups = pgTable(
  "project_hook_cleanups",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    // Frozen identity survives project deletion; projectId is the optional live owner.
    remoteId: text("remote_id"),
    remoteProjectId: text("remote_project_id"),
    forgeRepoId: text("forge_repo_id"),
    callbackUrl: text("callback_url"),
    credentialWitness: jsonb("credential_witness").$type<RemoteHookCredentialWitness>(),
    installedGeneration: uuid("installed_generation"),
    manualBlock: jsonb("manual_block").$type<RemoteHookManualBlock>(),
    manualResolution: jsonb("manual_resolution").$type<RemoteHookManualResolution>(),
    provider: text("provider").$type<GitProvider>().notNull(),
    repoUrl: text("repo_url").notNull(),
    hookId: text("hook_id").notNull(),
    /**
     * Hard deletion's recovery of a registration attempt whose create never
     * reported an id: `hookId` names the attempt until the provider lookup
     * by its registration marker finds the hook or proves none exists.
     */
    registrationId: text("registration_id"),
    /** Deletion owns retry policy and abandonment reporting once this target is adopted. */
    deletionRequestId: text("deletion_request_id").references(
      (): AnyPgColumn => hardDeletionRequests.id,
      { onDelete: "cascade" },
    ),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
    /** Only `deleted` is provider-confirmed; `cancelled` targets a hook that was restored live. */
    outcome: text("outcome").$type<"deleted" | "cancelled" | "gave_up" | "manual_resolved">(),
    /** Latest attempt admission; the high-water deadline also retains older overlapping attempts. */
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    orphanReportedAt: timestamp("orphan_reported_at", { mode: "date", withTimezone: true }),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("project_hook_cleanups_expiry_idx").on(t.createdAt, t.id),
    index("project_hook_cleanups_deletion_retry_idx")
      .on(sql`coalesce(${t.retryNotBefore}, '-infinity'::timestamptz)`)
      .where(
        sql`${t.deletionRequestId} IS NOT NULL AND ${t.completedAt} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("project_hook_cleanups_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL`),
    index("project_hook_cleanups_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check("project_hook_cleanups_retry_check", sql`${t.retryAttempts} >= 0`),
    check(
      "project_hook_cleanups_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    uniqueIndex("project_hook_cleanups_legacy_target_uidx")
      .on(t.projectId, t.repoUrl, t.hookId)
      .where(sql`${t.remoteId} IS NULL`),
    uniqueIndex("project_hook_cleanups_remote_target_uidx")
      .on(t.remoteId, t.hookId)
      .where(sql`${t.remoteId} IS NOT NULL`),
    foreignKey({
      name: "project_hook_cleanups_remote_owner_fk",
      columns: [t.accountId, t.projectId, t.remoteId],
      foreignColumns: [
        projectGitRemotes.accountId,
        projectGitRemotes.projectId,
        projectGitRemotes.id,
      ],
    }),
    check(
      "project_hook_cleanups_remote_shape_check",
      sql`(${t.remoteId} IS NULL AND ${t.remoteProjectId} IS NULL AND ${t.forgeRepoId} IS NULL
          AND ${t.callbackUrl} IS NULL AND ${t.credentialWitness} IS NULL AND ${t.installedGeneration} IS NULL
          AND ${t.manualBlock} IS NULL AND ${t.manualResolution} IS NULL)
        OR (${t.remoteId} IS NOT NULL AND ${t.remoteProjectId} IS NOT NULL
          AND (${t.projectId} IS NULL OR ${t.projectId} = ${t.remoteProjectId})
          AND ${t.forgeRepoId} IS NOT NULL AND ${t.forgeRepoId} ~ '^[1-9][0-9]{0,19}$'
          AND ${t.callbackUrl} IS NOT NULL AND ${t.credentialWitness} IS NOT NULL)`,
    ),
    check(
      "project_hook_cleanups_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('deleted', 'cancelled', 'gave_up')
        OR (${t.outcome} = 'manual_resolved' AND ${t.manualResolution} IS NOT NULL)`,
    ),
    index("project_hook_cleanups_lease_idx")
      .on(t.accountId, t.projectId)
      .where(sql`${t.providerDispatchLeaseUntil} IS NOT NULL`),
  ],
);

/** Live PR reads coalesce signed event demand by repository and PR number. */
export const prReconciles = pgTable(
  "pr_reconciles",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    repoId: text("repo_id").notNull(),
    prNumber: integer("pr_number").notNull(),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    generation: bigint("generation", { mode: "number" }).notNull().default(0),
    reconciledGeneration: bigint("reconciled_generation", { mode: "number" }).notNull().default(0),
    hintClosedAt: timestamp("hint_closed_at", { mode: "date", withTimezone: true }),
    hintMergedAt: timestamp("hint_merged_at", { mode: "date", withTimezone: true }),
    hintTransitionUpdatedAt: timestamp("hint_transition_updated_at", {
      mode: "date",
      withTimezone: true,
    }),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("pr_reconciles_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
    index("pr_reconciles_task_id_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("pr_reconciles_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("pr_reconciles_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check("pr_reconciles_retry_check", sql`${t.retryAttempts} >= 0`),
    check(
      "pr_reconciles_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    uniqueIndex("pr_reconciles_target_uidx").on(t.projectId, t.repoId, t.prNumber),
    check(
      "pr_reconciles_generation_check",
      sql`${t.reconciledGeneration} >= 0 AND ${t.generation} >= ${t.reconciledGeneration}`,
    ),
    check("pr_reconciles_number_check", sql`${t.prNumber} > 0`),
  ],
);

/**
 * Durable receipt for one GitHub webhook delivery, keyed by scope and delivery id.
 * Failed project ingests retain verified payloads and authority for replay.
 * `bodySha256` fences retries against a different payload under the same delivery id.
 */
export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    scope: text("scope").$type<WebhookDeliveryScope>().notNull(),
    installationId: text("installation_id"),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    remoteId: text("remote_id"),
    deliveryId: text("delivery_id").notNull(),
    bodySha256: text("body_sha256").notNull(),
    event: text("event").notNull(),
    action: text("action"),
    status: text("status").$type<WebhookDeliveryStatus>().notNull(),
    claimToken: text("claim_token"),
    leaseUntil: timestamp("lease_until", { mode: "date", withTimezone: true }),
    lastError: text("last_error"),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryPayload: jsonb("retry_payload").$type<JsonValue>(),
    retryEvent: text("retry_event"),
    retryRoute: text("retry_route").$type<WebhookRetryRoute>(),
    retryProvider: text("retry_provider").$type<GitProvider>(),
    retryRepoSnapshot: jsonb("retry_repo_snapshot").$type<WebhookRetryRepoSnapshot>(),
    retryFence: jsonb("retry_fence").$type<CoverageFence>(),
    remoteRetry: jsonb("remote_retry").$type<RemoteHookRetryEnvelope>(),
    installationFanout: jsonb("installation_fanout").$type<RemoteHookInstallationEnvelope>(),
    remoteOutcome: text("remote_outcome").$type<RemoteHookTerminalOutcome>(),
    redeliveryRequestedAt: timestamp("redelivery_requested_at", {
      mode: "date",
      withTimezone: true,
    }),
    recoveryClaimToken: text("recovery_claim_token"),
    recoveryClaimUntil: timestamp("recovery_claim_until", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("webhook_deliveries_expiry_idx").on(t.createdAt, t.id),
    unique("webhook_deliveries_installation_owner_uidx").on(t.id, t.installationId),
    uniqueIndex("webhook_deliveries_installation_delivery_uidx")
      .on(t.installationId, t.deliveryId)
      .where(sql`${t.scope} = 'installation'`),
    uniqueIndex("webhook_deliveries_project_delivery_uidx")
      .on(t.projectId, t.deliveryId)
      .where(sql`${t.scope} = 'project'`),
    uniqueIndex("webhook_deliveries_app_delivery_uidx")
      .on(t.deliveryId)
      .where(sql`${t.scope} = 'app'`),
    uniqueIndex("webhook_deliveries_remote_delivery_uidx")
      .on(t.remoteId, t.deliveryId)
      .where(sql`${t.scope} = 'remote'`),
    index("webhook_deliveries_remote_pending_idx")
      .on(t.remoteId, t.id)
      .where(sql`${t.scope} = 'remote' AND ${t.status} <> 'done'`),
    foreignKey({
      name: "webhook_deliveries_remote_owner_fk",
      columns: [t.projectId, t.remoteId],
      foreignColumns: [projectGitRemotes.projectId, projectGitRemotes.id],
    }).onDelete("cascade"),
    index("webhook_deliveries_failed_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'failed' AND ${t.retryGaveUpAt} IS NULL`),
    index("webhook_deliveries_claimed_lease_idx")
      .on(t.leaseUntil)
      .where(sql`${t.status} = 'claimed'`),
    check(
      "webhook_deliveries_scope_check",
      sql`(${t.scope} = 'installation' AND ${t.installationId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.remoteId} IS NULL)
        OR (${t.scope} = 'project' AND ${t.projectId} IS NOT NULL AND ${t.installationId} IS NULL AND ${t.remoteId} IS NULL)
        OR (${t.scope} = 'app' AND ${t.installationId} IS NULL AND ${t.projectId} IS NULL AND ${t.remoteId} IS NULL)
        OR (${t.scope} = 'remote' AND ${t.projectId} IS NOT NULL AND ${t.remoteId} IS NOT NULL AND ${t.installationId} IS NULL)`,
    ),
    check(
      "webhook_deliveries_remote_evidence_check",
      sql`(${t.remoteRetry} IS NULL OR (${t.scope} = 'remote' AND ${t.remoteRetry}->>'version' = '1'))
        AND (${t.installationFanout} IS NULL OR (${t.scope} = 'installation' AND ${t.installationFanout}->>'version' = '1'))
        AND (${t.remoteOutcome} IS NULL OR (${t.status} = 'done' AND (${t.scope} = 'remote' OR ${t.installationFanout} IS NOT NULL)
          AND ${t.remoteOutcome} IN ('admitted', 'duplicate', 'rejected', 'deletion_cancelled', 'exhausted')))`,
    ),
    check(
      "webhook_deliveries_status_check",
      sql`(${t.status} = 'claimed' AND ${t.claimToken} IS NOT NULL AND ${t.leaseUntil} IS NOT NULL)
        OR (${t.status} = 'done' AND ${t.completedAt} IS NOT NULL)
        OR ${t.status} = 'failed'`,
    ),
    check("webhook_deliveries_body_sha256_check", sql`${t.bodySha256} ~ '^[0-9a-f]{64}$'`),
  ],
);

/**
 * Transactional outbox: one row per change to an integration's eligibility,
 * written in the same transaction as the change. `consumed_at` stays null
 * until a consumer marks the row handled.
 */
export const integrationChangeEvents = pgTable(
  "integration_change_events",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    /** No FK: the event outlives Remove. */
    integrationId: text("integration_id").notNull(),
    provider: integrationProviderEnum("provider").notNull(),
    kind: text("kind").$type<IntegrationChangeKind>().notNull(),
    lifecycleRevision: integer("lifecycle_revision").notNull(),
    accessRevision: integer("access_revision"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("integration_change_events_expiry_idx").on(t.createdAt, t.id),
    index("integration_change_events_pending_provider_idx")
      .on(t.provider, t.id)
      .where(sql`${t.consumedAt} IS NULL`),
  ],
);

/**
 * Pending hook reconcile for one project, armed by the GitLab bot change
 * consumer and by a bot refresh that clears a hook denial. The due and retry
 * columns follow the generic due-row protocol.
 */
export const projectWebhookReconciles = pgTable(
  "project_webhook_reconciles",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("project_webhook_reconciles_expiry_idx").on(t.createdAt, t.projectId),
    index("project_webhook_reconciles_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.projectId)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("project_webhook_reconciles_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check("project_webhook_reconciles_retry_check", sql`${t.retryAttempts} >= 0`),
  ],
);

/** Owned remote hook identities for interrupted project registrations. */
export const projectWebhookRegistrations = pgTable(
  "project_webhook_registrations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    remoteId: text("remote_id"),
    forgeRepoId: text("forge_repo_id"),
    callbackUrl: text("callback_url"),
    credentialWitness: jsonb("credential_witness").$type<
      RemoteHookCredentialWitness & {
        restore?: { claimToken: string; demandGeneration: number; marker: string | null };
      }
    >(),
    expectedInstalledGeneration: uuid("expected_installed_generation"),
    manualBlock: jsonb("manual_block").$type<RemoteHookManualBlock>(),
    manualResolution: jsonb("manual_resolution").$type<RemoteHookManualResolution>(),
    repoUrl: text("repo_url").notNull(),
    provider: text("provider").$type<"github" | "gitlab">().notNull(),
    /** `update` journals an event upgrade of the installed hook; recovery reads only `register`. */
    purpose: text("purpose").$type<"register" | "update">().notNull().default("register"),
    expectedWebhookId: text("expected_webhook_id"),
    webhookId: text("webhook_id"),
    /** `retired` keeps lease evidence until it expires; it satisfies no fence or lookup. */
    state: text("state").$type<"creating" | "ready" | "failed" | "unknown" | "retired">().notNull(),
    /** Latest attempt admission; the high-water deadline also retains older overlapping attempts. */
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    /** `update` only: the events version this upgrade installs. */
    targetEventsVersion: integer("target_events_version"),
    /** `update` only: set when the upgrade failed; a recent failure gates retries of the same target. */
    failedAt: timestamp("failed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("project_webhook_registrations_project_idx").on(t.projectId, t.createdAt),
    index("project_webhook_registrations_remote_idx")
      .on(t.remoteId, t.createdAt)
      .where(sql`${t.remoteId} IS NOT NULL`),
    foreignKey({
      name: "project_webhook_registrations_remote_owner_fk",
      columns: [t.projectId, t.remoteId],
      foreignColumns: [projectGitRemotes.projectId, projectGitRemotes.id],
    }).onDelete("cascade"),
    check(
      "project_webhook_registrations_remote_shape_check",
      sql`(${t.remoteId} IS NULL AND ${t.forgeRepoId} IS NULL AND ${t.callbackUrl} IS NULL
          AND ${t.credentialWitness} IS NULL AND ${t.expectedInstalledGeneration} IS NULL
          AND ${t.manualBlock} IS NULL AND ${t.manualResolution} IS NULL)
        OR (${t.remoteId} IS NOT NULL AND ${t.forgeRepoId} IS NOT NULL AND ${t.forgeRepoId} ~ '^[1-9][0-9]{0,19}$'
          AND ${t.callbackUrl} IS NOT NULL AND ${t.credentialWitness} IS NOT NULL)`,
    ),
    check(
      "project_webhook_registrations_state_check",
      sql`${t.state} IN ('creating', 'ready', 'failed', 'unknown', 'retired')`,
    ),
    check(
      "project_webhook_registrations_provider_check",
      sql`${t.provider} IN ('github', 'gitlab')`,
    ),
    check(
      "project_webhook_registrations_purpose_check",
      sql`${t.purpose} IN ('register', 'update')`,
    ),
  ],
);

/**
 * An accepted project or organization deletion whose cleanup did not finish in
 * the request. The deletion clock already refuses normal work; the
 * `hard-deletion-completion` due job re-runs the idempotent pipeline until the
 * target row is gone (and this row with it), or records why an owner must act.
 */
export const hardDeletionRequests = pgTable(
  "hard_deletion_requests",
  {
    /** The project id for `project`, the account id for `account`. */
    id: text("id").primaryKey(),
    kind: text("kind").$type<"project" | "account">().notNull(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    forceAbandonSlackCanvases: boolean("force_abandon_slack_canvases").notNull().default(false),
    forceAbandonSlackTokens: boolean("force_abandon_slack_tokens").notNull().default(false),
    /** Set when completion needs the owner (force flows) or failed outright; never due then. Completion retries never give up. */
    blockedReason: text("blocked_reason").$type<
      "canvas_cleanup_permanent" | "slack_token_revoke_blocked" | "failed"
    >(),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    /** Members when the request was accepted; completion tells each one, member or not. */
    audienceUserIds: jsonb("audience_user_ids").$type<string[]>().notNull().default([]),
    /** Repository hooks the deletion's teardown gave up on; copied to the outcome on completion. */
    abandonedHooks: jsonb("abandoned_hooks")
      .$type<HardDeletionAbandonedHook[]>()
      .notNull()
      .default([]),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("hard_deletion_requests_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL`),
    index("hard_deletion_requests_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    index("hard_deletion_requests_account_idx").on(t.accountId),
    check("hard_deletion_requests_kind_check", sql`${t.kind} IN ('project', 'account')`),
    check(
      "hard_deletion_requests_target_check",
      sql`(${t.kind} = 'project' AND ${t.projectId} = ${t.id}) OR (${t.kind} = 'account' AND ${t.projectId} IS NULL AND ${t.accountId} = ${t.id})`,
    ),
    check(
      "hard_deletion_requests_blocked_check",
      sql`${t.blockedReason} IS NULL OR ${t.blockedReason} IN ('canvas_cleanup_permanent', 'slack_token_revoke_blocked', 'failed')`,
    ),
    check("hard_deletion_requests_retry_check", sql`${t.retryAttempts} >= 0`),
    check(
      "hard_deletion_requests_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
  ],
);

/**
 * A completed hard deletion that left repository hooks behind. It outlives
 * the deleted project or account, so the settings UI can still show what an
 * owner must remove by hand: a project's under its organization, an
 * account's to the members it was deleted for.
 */
export const hardDeletionOutcomes = pgTable(
  "hard_deletion_outcomes",
  {
    /** The deleted project's or account's id. */
    id: text("id").primaryKey(),
    kind: text("kind").$type<"project" | "account">().notNull(),
    /** The organization a deleted project belonged to; null for an account deletion. */
    accountId: text("account_id").references(() => accounts.id, { onDelete: "cascade" }),
    /** The project slug or account slug when it was deleted. */
    name: text("name").notNull(),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    audienceUserIds: jsonb("audience_user_ids").$type<string[]>().notNull().default([]),
    abandonedHooks: jsonb("abandoned_hooks")
      .$type<HardDeletionAbandonedHook[]>()
      .notNull()
      .default([]),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("hard_deletion_outcomes_account_idx").on(t.accountId),
    check("hard_deletion_outcomes_kind_check", sql`${t.kind} IN ('project', 'account')`),
    check(
      "hard_deletion_outcomes_target_check",
      sql`(${t.kind} = 'project') = (${t.accountId} IS NOT NULL)`,
    ),
  ],
);

/** Single-use nonce behind one signed GitHub App install state. */
export const githubAppInstallStates = pgTable(
  "github_app_install_states",
  {
    nonce: text("nonce").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sessionHash: text("session_hash").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("github_app_install_states_account_idx").on(t.accountId, t.expiresAt)],
);

/** Global ordering for runtime MCP server configurations. */
export const mcpConfigRevisionSequence = pgSequence("mcp_config_revision_seq");

/** Current OAuth credential for one account-owned MCP integration. */
export const integrationOauthTokens = pgTable(
  "integration_oauth_tokens",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    provider: integrationProviderEnum("provider").notNull(),
    accountIntegrationId: text("account_integration_id").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }),
    tokenEndpoint: text("token_endpoint"),
    credentialRevision: integer("credential_revision").notNull().default(0),
    refreshLeaseId: text("refresh_lease_id"),
    refreshLeaseUntil: timestamp("refresh_lease_until", { mode: "date", withTimezone: true }),
    refreshRuntimeId: text("refresh_runtime_id"),
    needsReauthAt: timestamp("needs_reauth_at", { mode: "date", withTimezone: true }),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("integration_oauth_tokens_mcp_refresh_due_idx")
      .on(t.refreshLeaseUntil, t.id)
      .where(
        sql`${t.provider} = 'mcp' AND ${t.refreshLeaseId} IS NOT NULL AND ${t.refreshRuntimeId} IS NOT NULL AND ${t.refreshLeaseUntil} IS NOT NULL`,
      ),
    unique("integration_oauth_tokens_integration_uidx").on(t.accountIntegrationId),
    check("integration_oauth_tokens_provider_check", sql`${t.provider} = 'mcp'`),
    foreignKey({
      columns: [t.accountId, t.provider, t.accountIntegrationId],
      foreignColumns: [
        accountIntegrations.accountId,
        accountIntegrations.provider,
        accountIntegrations.id,
      ],
      name: "integration_oauth_tokens_integration_fkey",
    }).onDelete("cascade"),
  ],
);

/**
 * What a provider calls the things it owns: `C04…` is `#eng`, `U04…` is `robin`.
 *
 * Text with a `$type`, not a pgEnum, because Notion databases and Linear teams
 * are the next entries and neither should cost a migration to add.
 */
export const accountIntegrationEntityKindEnum = ["channel", "user"] as const;
export type AccountIntegrationEntityKind = (typeof accountIntegrationEntityKindEnum)[number];

/**
 * External id → the name a person recognises, per installation.
 *
 * ## Why this is a table and not a process-local map
 *
 * Render paths must never call Slack, and a transcript row that wants to say
 * `#eng` is a render path. A process-local map (`slack/directory-cache.ts`) is a
 * latency cache in front of an authority; it cannot BE the authority once the
 * app runs as more than one instance, because its invalidation is process-local
 * too — one instance drops an entry on `user_change` while another serves the
 * old handle until its own TTL runs out.
 *
 * ## Scoped to the INSTALLATION, not the binding
 *
 * A channel belongs to the workspace. One account may bind the same Slack
 * installation to two projects, and one project may hold bindings to two
 * installations, so a project-scoped key can read the wrong workspace's name.
 *
 * ## A name and a person verdict, nothing else
 *
 * No email, no avatar URL, no profile blob. `external_identities` deliberately
 * stores no profile data and lives under an identity-pruning discipline; this
 * table stays out of it by holding only what a reader sees, plus `isPerson` on
 * a user row: whether the provider last reported an active human (not a bot,
 * not deactivated). An outbound post decides from it whether a mentioned id may
 * be pinged, and like the name it has to hold across instances. The rest of the
 * Slack profile (`is_restricted`, the avatar) stays in the in-memory cache.
 *
 * `name` is NULLABLE and that is the negative cache: a DM and an mpim genuinely
 * have no name, and without a row saying so every inbound DM would ask Slack
 * again forever. `fetchedAt` is the freshness clock AND the refresh lease — see
 * `server/integrations/entity-names.ts`.
 */
export const accountIntegrationEntities = pgTable(
  "account_integration_entities",
  {
    id: text("id").primaryKey(),
    accountIntegrationId: text("account_integration_id").notNull(),
    kind: text("kind").$type<AccountIntegrationEntityKind>().notNull(),
    externalId: text("external_id").notNull(),
    name: text("name"),
    /** User rows only: true = active human, false = bot or deactivated, null = not known. */
    isPerson: boolean("is_person"),
    fetchedAt: timestamp("fetched_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The claim in `entity-names.ts` is an upsert on exactly this conflict
    // target. Without it two concurrent refreshes both insert.
    uniqueIndex("account_integration_entities_key_uidx").on(
      t.accountIntegrationId,
      t.kind,
      t.externalId,
    ),
    check("account_integration_entities_kind_check", sql`${t.kind} IN ('channel', 'user')`),
    check("account_integration_entities_external_id_check", sql`length(${t.externalId}) > 0`),
    // A name is either absent (nothing known, or nothing to know) or real. An
    // empty string would render as `#` and read as a bug in the renderer.
    check(
      "account_integration_entities_name_check",
      sql`${t.name} IS NULL OR length(${t.name}) > 0`,
    ),
    check(
      "account_integration_entities_is_person_check",
      sql`${t.kind} = 'user' OR ${t.isPerson} IS NULL`,
    ),
    // Named, like every other integration-scoped FK here. An inline
    // `.references()` generates a random suffix that differs per regeneration.
    foreignKey({
      columns: [t.accountIntegrationId],
      foreignColumns: [accountIntegrations.id],
      name: "account_integration_entities_integration_fkey",
    }).onDelete("cascade"),
  ],
);

/** Project-scoped approval of an integration's immutable bot user identity. */
export const projectWakeBots = pgTable(
  "project_wake_bots",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    entityId: text("entity_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.entityId] }),
    foreignKey({
      columns: [t.entityId],
      foreignColumns: [accountIntegrationEntities.id],
      name: "project_wake_bots_entity_fkey",
    }).onDelete("cascade"),
    index("project_wake_bots_entity_idx").on(t.entityId),
  ],
);

/** Short-lived PKCE state rows; cleaned up after callback or expiry. */
export const mcpOauthPending = pgTable(
  "mcp_oauth_pending",
  {
    state: text("state").primaryKey(),
    accountId: text("account_id").notNull(),
    accountIntegrationId: text("account_integration_id").notNull(),
    initiatorUserId: text("initiator_user_id").references(() => users.id, { onDelete: "cascade" }),
    initiatorSessionId: text("initiator_session_id").references(() => sessions.id, {
      onDelete: "cascade",
    }),
    codeVerifier: text("code_verifier_ciphertext").notNull(),
    tokenEndpoint: text("token_endpoint").notNull(),
    redirectUri: text("redirect_uri").notNull(),
    /** Integration lifecycle revision the authorization was started under; the callback stores credentials only while it still matches. */
    lifecycleRevision: integer("lifecycle_revision").notNull(),
    /** RFC 8707 resource indicator sent on the authorization request; the token exchange reuses it verbatim. */
    resource: text("resource").notNull(),
    /** Authorization server discovered at initiation; the callback fetches its metadata without re-running protected-resource discovery. */
    authorizationServerUrl: text("authorization_server_url").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.accountIntegrationId],
      foreignColumns: [accountIntegrations.accountId, accountIntegrations.id],
      name: "mcp_oauth_pending_integration_fkey",
    }).onDelete("cascade"),
  ],
);

export const roles = pgTable(
  "roles",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    systemPrompt: text("system_prompt").notNull(),
    agent: jsonb("agent").$type<AgentConfig>().notNull(),
    /**
     * Marks this role as the workflow's validator: validation passes (plan
     * review, code review) are routed to the agent spawned from a validator
     * role. Enforced at most one per workflow (see workflow create/update).
     */
    isValidator: boolean("is_validator").notNull().default(false),
    /**
     * Which `bottts-neutral` face this role wears. The seed is derived, never
     * stored: `${role.id}:${avatarVariant}`. The id half is immutable, so the
     * face survives renames; the variant is the only half the picker moves.
     * Defaulting to 0 gives every pre-existing role a distinct face with no
     * backfill, since the seed already includes the role id.
     */
    avatarVariant: integer("avatar_variant").notNull().default(0),
    /**
     * Public path (`/api/images/<id>.png`) of an uploaded image that replaces
     * the generated face, or null. Written only with its `images` row.
     */
    avatarImage: text("avatar_image"),
    /** Read-only context/memory scope. Never grants write authorization;
     * guarded structurally by scope-project-not-authorization.test.ts. */
    scopeProjectId: text("scope_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { mode: "date", withTimezone: true }),
    /**
     * Weighted search vector backing the global palette's Roles group
     * (`search.everything`). Same weighting idea as `tasks.searchVec`: the
     * name is what you search for ('A'), the description explains it ('B'),
     * and the system prompt is the long tail you occasionally grep ('C').
     */
    searchVec: tsvector("search_vec").generatedAlwaysAs(
      sql`unc_tsvector_join(unc_tsvector_join(setweight(unc_search_vec(coalesce(name, '')), 'A'), setweight(unc_search_vec(coalesce(description, '')), 'B')), setweight(unc_search_vec(coalesce(system_prompt, '')), 'C'))`,
    ),
  },
  (t) => [
    index("roles_project_id_idx").on(t.projectId),
    index("roles_scope_project_id_idx").on(t.scopeProjectId),
    index("roles_project_deleted_idx").on(t.projectId, t.deletedAt),
    uniqueIndex("roles_project_name_active_uidx")
      .on(t.projectId, t.name)
      .where(sql`${t.deletedAt} IS NULL`),
    index("roles_search_vec_idx").using("gin", t.searchVec),
  ],
);

function workflowRoleWorkflowIdColumn(): AnyPgColumn<{ tableName: "workflow_roles" }> {
  return workflowRoles.workflowId;
}

function workflowRoleRoleIdColumn(): AnyPgColumn<{ tableName: "workflow_roles" }> {
  return workflowRoles.roleId;
}

/**
 * How a standard workflow's coordinator is told to delegate. `focused` asks it
 * to bundle planned work by owner worker with handoffs between workers;
 * `fan_out` asks it to split execution into parallel steps across multiple
 * workers.
 */
export const workflowDelegationStyleEnum = ["focused", "fan_out"] as const;
export type WorkflowDelegationStyle = (typeof workflowDelegationStyleEnum)[number];

export const workflows = pgTable(
  "workflows",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    coordinatorRoleId: text("coordinator_role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "restrict" }),
    /** Preferred validator role when a workflow has more than one. */
    defaultValidatorRoleId: text("default_validator_role_id"),
    /**
     * User-controllable order in the workflow dropdown (project-scoped). Lower
     * sorts first; ties broken by createdAt. New workflows get max(position)+1
     * within the project at create time.
     */
    position: integer("position").notNull().default(0),
    /** Flags this as a goal workflow (goalie coordinator + validator worker roles). Goal task setup only offers goal workflows; regular task setup filters them out. */
    isGoalWorkflow: boolean("is_goal_workflow").notNull().default(false),
    /** Flags this as a conversational facilitator workflow. Mutually exclusive with goal workflows. */
    isCollabWorkflow: boolean("is_collab_workflow").notNull().default(false),
    isManagerWorkflow: boolean("is_manager_workflow").notNull().default(false),
    /** User-facing blurb shown in the workflow picker, letting a user (or the goalie, when picking a child's workflow) choose the fitting workflow. */
    description: text("description").notNull().default(""),
    /** Coordinator delegation guidance, see {@link workflowDelegationStyleEnum}. */
    delegationStyle: text("delegation_style")
      .$type<WorkflowDelegationStyle>()
      .notNull()
      .default("focused"),
    /** Per-role agent defaults for this workflow; task-level overrides win. */
    agentOverrides: jsonb("agent_overrides").$type<WorkflowAgentOverrides>(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    deletedAt: timestamp("deleted_at", { mode: "date", withTimezone: true }),
    /** Search vector backing the global palette's Workflows group — see `roles.searchVec`. */
    searchVec: tsvector("search_vec").generatedAlwaysAs(
      sql`unc_tsvector_join(setweight(unc_search_vec(coalesce(name, '')), 'A'), setweight(unc_search_vec(coalesce(description, '')), 'B'))`,
    ),
  },
  (t) => [
    check(
      "workflows_goal_collab_exclusive",
      sql`(CAST(${t.isGoalWorkflow} AS integer) + CAST(${t.isCollabWorkflow} AS integer) + CAST(${t.isManagerWorkflow} AS integer)) <= 1`,
    ),
    check("workflows_delegation_style_check", sql`${t.delegationStyle} IN ('focused', 'fan_out')`),
    uniqueIndex("workflows_manager_active_uidx")
      .on(t.projectId)
      .where(sql`${t.isManagerWorkflow} AND ${t.deletedAt} IS NULL`),
    index("workflows_project_id_idx").on(t.projectId),
    unique("workflows_project_id_uidx").on(t.projectId, t.id),
    foreignKey({
      columns: [t.id, t.defaultValidatorRoleId],
      foreignColumns: [workflowRoleWorkflowIdColumn(), workflowRoleRoleIdColumn()],
      name: "workflows_default_validator_role_fkey",
    }),
    index("workflows_project_deleted_idx").on(t.projectId, t.deletedAt),
    uniqueIndex("workflows_project_name_active_uidx")
      .on(t.projectId, t.name)
      .where(sql`${t.deletedAt} IS NULL`),
    index("workflows_search_vec_idx").using("gin", t.searchVec),
  ],
);

export const workflowRoles = pgTable(
  "workflow_roles",
  {
    workflowId: text("workflow_id")
      .notNull()
      .references(() => workflows.id, { onDelete: "cascade" }),
    roleId: text("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.workflowId, t.roleId] })],
);

/** Provider identity for persisted conversation integrations. */
export const externalProviderEnum = ["slack"] as const;
export type ExternalProvider = (typeof externalProviderEnum)[number];

export const rosterScanStateEnum = ["pending", "running", "done", "error"] as const;
export type RosterScanState = (typeof rosterScanStateEnum)[number];

/**
 * Why a binding stopped working. Slack does not guarantee the order of
 * `app_uninstalled` and `tokens_revoked`, so the first signal records the
 * reason and the second is a no-op.
 *
 * `project_deleted` identifies a project teardown. `access_revoked` identifies
 * a per-binding drain while the account integration remains connected.
 */
export const integrationDisabledReasonEnum = pgEnum("integration_disabled_reason", [
  "uninstalled",
  "revoked",
  "disconnected",
  "project_deleted",
  "access_revoked",
]);
export type IntegrationDisabledReason = (typeof integrationDisabledReasonEnum.enumValues)[number];

export const projectIntegrations = pgTable(
  "project_integrations",
  {
    id: text("id").primaryKey(),
    teardownRetryAttempts: integer("teardown_retry_attempts").notNull().default(0),
    teardownRetryFirstFailedAt: timestamp("teardown_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    teardownRetryNotBefore: timestamp("teardown_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    teardownRetryGaveUpAt: timestamp("teardown_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    teardownRetryLastError: text("teardown_retry_last_error"),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    accountIntegrationId: text("account_integration_id").notNull(),
    runtimeId: text("runtime_id").references((): AnyPgColumn => runtimes.id, {
      onDelete: "set null",
    }),
    workflowId: text("workflow_id").notNull(),
    /**
     * When this BINDING stopped working — the project lost access, the project
     * is being torn down, or the installation that owns it went away. The
     * installation's own death is recorded on `account_integrations.disabledAt`
     * and reaches every binding in the same transaction.
     *
     * It is a two-way fence: outbound refuses to build a client for a disabled
     * binding, and inbound routing acks and drops, so a re-installed app cannot
     * quietly resume routing into stale conversations.
     *
     * Cleared only by an explicit admin re-bind (`directory.grantProject` /
     * `editProjectBinding` with `reenable`). Nothing else may null it, or
     * "disabled" becomes advisory.
     */
    disabledAt: timestamp("disabled_at", { mode: "date", withTimezone: true }),
    /** Which signal disabled it — see `integrationDisabledReasonEnum`. */
    disabledReason: integrationDisabledReasonEnum("disabled_reason"),
    /** Access fence; non-access settings have an independent revision. */
    bindingRevision: integer("binding_revision").notNull().default(0),
    settingsRevision: integer("settings_revision").notNull().default(0),
    /**
     * Durable teardown job. Set when a binding is disabled and cleared only
     * after its open refs and integration-owned conversational tasks converge.
     */
    teardownPendingAt: timestamp("teardown_pending_at", { mode: "date", withTimezone: true }),
    teardownNextAttemptAt: timestamp("teardown_next_attempt_at", {
      mode: "date",
      withTimezone: true,
    }),
    teardownLastAttemptAt: timestamp("teardown_last_attempt_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    teardownClaimToken: text("teardown_claim_token"),
    teardownClaimUntil: timestamp("teardown_claim_until", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("project_integrations_seed_targets_idx")
      .on(t.accountIntegrationId, t.id)
      .where(sql`${t.disabledAt} IS NULL`),
    index("project_integrations_teardown_claim_until_idx")
      .on(t.teardownClaimUntil, t.id)
      .where(sql`${t.teardownClaimUntil} IS NOT NULL`),
    index("project_integrations_teardown_due_idx")
      .on(effectiveDueAtSql(t.teardownNextAttemptAt, t.teardownRetryNotBefore), t.id)
      .where(
        sql`${t.teardownNextAttemptAt} IS NOT NULL AND ${t.teardownClaimToken} IS NULL AND ${t.teardownRetryGaveUpAt} IS NULL`,
      ),
    // One installation binds a project at most once. Replaces the workspace-keyed
    // index: `account_integrations_account_workspace_uidx` already makes workspace
    // and installation id 1:1 inside an account, and a binding's account is
    // FK-pinned to its project's account, so this is the same rule stated directly.
    uniqueIndex("project_integrations_account_integration_project_uidx").on(
      t.accountIntegrationId,
      t.projectId,
    ),
    unique("project_integrations_account_project_id_uidx").on(t.accountId, t.projectId, t.id),
    unique("project_integrations_account_project_integration_id_uidx").on(
      t.accountId,
      t.projectId,
      t.accountIntegrationId,
      t.id,
    ),
    unique("project_integrations_project_id_uidx").on(t.projectId, t.id),
    // Disabled-ness is one fact in two columns; letting them drift would give a
    // binding that refuses to send with no recorded reason, or a reason on a
    // live binding.
    check(
      "project_integrations_disabled_shape_check",
      sql`(disabled_at IS NULL) = (disabled_reason IS NULL)`,
    ),
    check("project_integrations_binding_revision_check", sql`${t.bindingRevision} >= 0`),
    foreignKey({
      columns: [t.accountId, t.accountIntegrationId],
      foreignColumns: [accountIntegrations.accountId, accountIntegrations.id],
      name: "project_integrations_account_integration_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.accountId, t.projectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "project_integrations_account_project_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.projectId, t.workflowId],
      foreignColumns: [workflows.projectId, workflows.id],
      name: "project_integrations_project_workflow_fkey",
    }).onDelete("restrict"),
  ],
);

/**
 * Task kind — the WORKFLOW LABEL: identity and filtering (which sidebar pane
 * owns it, which MCP tool family may resolve it, which search surface lists it).
 * It deliberately carries NO lifecycle behaviour: "does this task have to
 * commit?", "does it ever end?" and "is there a human at the other end?" are
 * separate axes. Delivery policy, Result policy, origin, schedule, and provider references
 * carry behavior separately from this identity.
 *
 * Plain `as const` over a `text` column (NOT a pgEnum), so adding a value is a
 * TypeScript-only change with no migration — at the cost of nine hand-mirrored
 * copies (wire schema, search kinds, listing zod enums, MCP operable lists,
 * sidebar kind arrays). Grep them all when adding one.
 */
export const taskKindEnum = ["regular", "manager", "goal", "collab"] as const;
export type TaskKind = (typeof taskKindEnum)[number];

/**
 * Compatibility ingress origin. Execution behavior is owned by executionPolicy;
 * provider provenance is represented separately by source/loopRevisionId.
 */
export const taskOriginEnum = ["ui", "channel"] as const;
export type TaskOrigin = (typeof taskOriginEnum)[number];

/** Whether repository delivery is part of the task's product contract. */
export const taskDeliveryCodeEnum = ["required", "not_required"] as const;
export type TaskDeliveryCode = (typeof taskDeliveryCodeEnum)[number];

/** Whether a task must submit a durable Result record. */
export const taskResultRequirementEnum = ["required", "optional"] as const;
export type TaskResultRequirement = (typeof taskResultRequirementEnum)[number];

/**
 * How hard a task is validated (`tasks.validationEffort`) — the effort-dial
 * replacement for the legacy boolean auto-validate toggle. `off` keeps the
 * historical no-validation path; `light`/`medium`/`full` scale the validator's
 * thoroughness (and, for goal children via `tasks.goalChildValidationEffort`,
 * the per-child default). A real pgEnum: adding a value
 * requires a migration. Declared BEFORE the tasks table — enum column builders
 * are plain function calls evaluated at module load, so the const must precede
 * `tasks`.
 */
export const validationEffortEnum = pgEnum("validation_effort", ["off", "light", "medium", "full"]);
export type ValidationEffort = (typeof validationEffortEnum.enumValues)[number];

export const taskSourceEnum = pgEnum("task_source", [
  "user",
  "slack",
  "github",
  "gitlab",
  "webhook",
  "schedule",
]);
export type TaskSource = (typeof taskSourceEnum.enumValues)[number];

export type ProjectRemoteState = "attached" | "quarantined" | "retiring" | "retired";

export const projectGitRemotes = pgTable(
  "project_git_remotes",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull(),
    repoUrl: text("repo_url").notNull(),
    repoUrlKey: text("repo_url_key").notNull(),
    defaultBranch: text("default_branch").notNull(),
    gitProvider: text("git_provider").$type<GitProvider>().notNull(),
    origin: text("origin").notNull(),
    forgeRepoId: text("forge_repo_id"),
    repositoryConflictRevision: uuid("repository_conflict_revision"),
    state: text("state").$type<ProjectRemoteState>().notNull(),
    isDefault: boolean("is_default").notNull().default(false),
    ...repositoryHookColumns(),
    webhookCallbackUrl: text("webhook_callback_url"),
    webhookRegistrarKind: text("webhook_registrar_kind").$type<RemoteHookRegistrarKind>(),
    webhookCredentialWitness: jsonb(
      "webhook_credential_witness",
    ).$type<RemoteHookCredentialWitness>(),
    /** Hook/secret generation; encryption key rotation does not change it. */
    webhookInstalledGeneration: uuid("webhook_installed_generation"),
    forgeAutomation: jsonb("forge_automation").$type<ForgeAutomation>(),
    forgeAutomationEpoch: text("forge_automation_epoch")
      .notNull()
      .default(sql`gen_random_uuid()::text`),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.accountId, t.projectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "project_git_remotes_oLV9tlJ5VUM9_fkey",
    }).onDelete("cascade"),
    unique("project_git_remotes_project_id_uidx").on(t.projectId, t.id),
    unique("project_git_remotes_account_project_id_uidx").on(t.accountId, t.projectId, t.id),
    uniqueIndex("project_git_remotes_name_uidx")
      .on(t.projectId, t.name)
      .where(sql`${t.state} <> 'retired'`),
    uniqueIndex("project_git_remotes_url_uidx")
      .on(t.projectId, t.repoUrlKey)
      .where(sql`${t.state} <> 'retired'`),
    uniqueIndex("project_git_remotes_identity_uidx")
      .on(t.projectId, t.gitProvider, t.origin, t.forgeRepoId)
      .where(sql`${t.state} <> 'retired'`),
    uniqueIndex("project_git_remotes_default_uidx")
      .on(t.projectId)
      .where(sql`${t.isDefault}`),
    index("project_git_remotes_identity_idx").on(
      t.accountId,
      t.gitProvider,
      t.origin,
      t.forgeRepoId,
    ),
    check(
      "project_git_remotes_state_check",
      sql`${t.state} IN ('attached','retiring','retired','quarantined')
      AND (NOT ${t.isDefault} OR ${t.state} = 'attached')
      AND (${t.state} = 'quarantined' OR ${t.forgeRepoId} IS NOT NULL)`,
    ),
    check(
      "project_git_remotes_identity_check",
      sql`${t.gitProvider} IN ('github','gitlab')
      AND ${t.name} ~ '^[a-z0-9][a-z0-9._-]*$'
      AND ${t.forgeRepoId} ~ '^[1-9][0-9]{0,19}$' IS NOT FALSE
      AND length(trim(${t.defaultBranch})) > 0 AND length(${t.repoUrlKey}) > 0
      AND length(${t.origin}) > 0 AND length(${t.repoUrl}) > 0`,
    ),
    check(
      "project_git_remotes_webhook_evidence_check",
      sql`(${t.webhookCallbackUrl} IS NULL AND ${t.webhookRegistrarKind} IS NULL
          AND ${t.webhookCredentialWitness} IS NULL AND ${t.webhookInstalledGeneration} IS NULL)
        OR (${t.webhookCallbackUrl} IS NOT NULL AND ${t.webhookRegistrarKind} IS NOT NULL
          AND ${t.webhookRegistrarKind} IN ('git_pat', 'gitlab_bot') AND ${t.webhookIntegrationId} IS NOT NULL
          AND (${t.webhookRegistrarKind} <> 'gitlab_bot' OR ${t.gitProvider} = 'gitlab')
          AND ${t.webhookInstalledGeneration} IS NOT NULL AND ${t.webhookSecret} IS NOT NULL
          AND (${t.webhookCredentialWitness}->>'kind' = ${t.webhookRegistrarKind}
            AND ${t.webhookCredentialWitness}->>'integrationId' = ${t.webhookIntegrationId}) IS TRUE)`,
    ),
  ],
);

export const remoteBranchRules = pgTable(
  "remote_branch_rules",
  {
    projectId: text("project_id").notNull(),
    remoteId: text("remote_id").notNull(),
    forgeRepoId: text("forge_repo_id").notNull(),
    branch: text("branch").notNull(),
    requiresSignedCommits: boolean("requires_signed_commits"),
    readError: text("read_error").$type<"github_app_administration_read_required">(),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.remoteId, t.branch] }),
    foreignKey({
      name: "remote_branch_rules_remote_owner_fk",
      columns: [t.projectId, t.remoteId],
      foreignColumns: [projectGitRemotes.projectId, projectGitRemotes.id],
    }).onDelete("cascade"),
    check("remote_branch_rules_repo_id_check", sql`${t.forgeRepoId} ~ '^[1-9][0-9]{0,19}$'`),
  ],
);

/** One leased generation arbitrates both provider reconcile modes per remote. */
export const remoteHookReconciles = pgTable(
  "remote_hook_reconciles",
  {
    remoteId: text("remote_id").primaryKey(),
    projectId: text("project_id").notNull(),
    demandGeneration: bigint("demand_generation", { mode: "number" }).notNull().default(0),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      name: "remote_hook_reconciles_remote_owner_fk",
      columns: [t.projectId, t.remoteId],
      foreignColumns: [projectGitRemotes.projectId, projectGitRemotes.id],
    }).onDelete("cascade"),
    index("remote_hook_reconciles_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.remoteId)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("remote_hook_reconciles_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check("remote_hook_reconciles_retry_check", sql`${t.retryAttempts} >= 0`),
    check(
      "remote_hook_reconciles_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    check(
      "remote_hook_reconciles_generation_check",
      sql`${t.demandGeneration} BETWEEN 0 AND 9007199254740991`,
    ),
  ],
);

/** Initial native recipients and their independent progress; parent owns retained payload and expiry. */
export const webhookInstallationTargets = pgTable(
  "webhook_installation_targets",
  {
    receiptId: text("receipt_id").notNull(),
    installationId: text("installation_id").notNull(),
    remoteId: text("remote_id").notNull(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    target: jsonb("target").$type<RemoteHookTarget>().notNull(),
    /** First provenance is immutable; only its liveness witness can refresh on replay. */
    source: jsonb("source").$type<RemoteHookInstallationSource>().notNull(),
    sourceWitness: jsonb("source_witness").$type<RemoteHookInstallationSource>(),
    outcome: text("outcome").$type<RemoteHookTerminalOutcome>(),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.receiptId, t.remoteId] }),
    foreignKey({
      name: "webhook_installation_targets_receipt_owner_fk",
      columns: [t.receiptId, t.installationId],
      foreignColumns: [webhookDeliveries.id, webhookDeliveries.installationId],
    }).onDelete("cascade"),
    foreignKey({
      name: "webhook_installation_targets_remote_owner_fk",
      columns: [t.accountId, t.projectId, t.remoteId],
      foreignColumns: [
        projectGitRemotes.accountId,
        projectGitRemotes.projectId,
        projectGitRemotes.id,
      ],
    }),
    index("webhook_installation_targets_receipt_owner_idx").on(t.receiptId, t.installationId),
    index("webhook_installation_targets_remote_pending_idx")
      .on(t.remoteId, t.receiptId)
      .where(sql`${t.outcome} IS NULL`),
    check(
      "webhook_installation_targets_identity_check",
      sql`(${t.target}->>'remoteId' = ${t.remoteId} AND ${t.target}->>'accountId' = ${t.accountId}
        AND (${t.projectId} IS NULL OR ${t.target}->>'projectId' = ${t.projectId})
        AND ${t.source}->>'kind' = 'installation' AND ${t.source}->>'installationId' = ${t.installationId}
        AND (${t.sourceWitness} IS NULL OR (${t.sourceWitness}->>'kind' = 'installation'
          AND ${t.sourceWitness}->>'installationId' = ${t.installationId}
          AND ${t.sourceWitness}->>'integrationId' = ${t.source}->>'integrationId'))) IS TRUE`,
    ),
    check(
      "webhook_installation_targets_progress_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)
        AND ${t.retryAttempts} >= 0 AND (${t.outcome} IS NULL) = (${t.completedAt} IS NULL)
        AND (${t.projectId} IS NOT NULL OR ${t.outcome} IS NOT NULL)
        AND (${t.outcome} IS NULL OR (${t.claimToken} IS NULL
          AND ${t.outcome} IN ('admitted', 'duplicate', 'rejected', 'deletion_cancelled', 'exhausted')))`,
    ),
  ],
);

export const tasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    remoteId: text("remote_id"),
    reviewNotifyRetryAttempts: integer("review_notify_retry_attempts").notNull().default(0),
    reviewNotifyRetryFirstFailedAt: timestamp("review_notify_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    reviewNotifyRetryNotBefore: timestamp("review_notify_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    reviewNotifyRetryGaveUpAt: timestamp("review_notify_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    reviewNotifyRetryLastError: text("review_notify_retry_last_error"),
    quiescenceRetryAttempts: integer("quiescence_retry_attempts").notNull().default(0),
    quiescenceRetryFirstFailedAt: timestamp("quiescence_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    quiescenceRetryNotBefore: timestamp("quiescence_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    quiescenceRetryGaveUpAt: timestamp("quiescence_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    quiescenceRetryLastError: text("quiescence_retry_last_error"),
    conditionCheckRetryAttempts: integer("condition_check_retry_attempts").notNull().default(0),
    conditionCheckRetryFirstFailedAt: timestamp("condition_check_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    conditionCheckRetryNotBefore: timestamp("condition_check_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    conditionCheckRetryGaveUpAt: timestamp("condition_check_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    conditionCheckRetryLastError: text("condition_check_retry_last_error"),
    taskDataRetentionRetryAttempts: integer("task_data_retention_retry_attempts")
      .notNull()
      .default(0),
    taskDataRetentionRetryFirstFailedAt: timestamp("task_data_retention_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    taskDataRetentionRetryNotBefore: timestamp("task_data_retention_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    taskDataRetentionRetryGaveUpAt: timestamp("task_data_retention_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    taskDataRetentionRetryLastError: text("task_data_retention_retry_last_error"),
    conversationRetentionRetryAttempts: integer("conversation_retention_retry_attempts")
      .notNull()
      .default(0),
    conversationRetentionRetryFirstFailedAt: timestamp(
      "conversation_retention_retry_first_failed_at",
      { mode: "date", withTimezone: true },
    ),
    conversationRetentionRetryNotBefore: timestamp("conversation_retention_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    conversationRetentionRetryGaveUpAt: timestamp("conversation_retention_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    conversationRetentionRetryLastError: text("conversation_retention_retry_last_error"),
    slug: varchar("slug", { length: 31 }).notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    creationCommandScope: text("creation_command_scope").$type<CommandScope>(),
    creationCommandScopeId: text("creation_command_scope_id"),
    creationCommandId: text("creation_command_id"),
    creationRequestHash: char("creation_request_hash", { length: 64 }),
    kind: text("kind").$type<TaskKind>().notNull().default("regular"),
    /** Durable demand for the routed task's canonical first start. */
    autoStartRequestedAt: timestamp("auto_start_requested_at", {
      mode: "date",
      withTimezone: true,
    }),
    /** Where the task came from — see `taskOriginEnum`. */
    origin: text("origin").$type<TaskOrigin>().notNull().default("ui"),
    source: taskSourceEnum("source").notNull().default("user"),
    loopRevisionId: uuid("loop_revision_id"),
    /** Repeat follow-ups routing accepted for this task over its lifetime (loop Repeats cap). */
    loopRepeatCount: integer("loop_repeat_count").notNull().default(0),
    inboxDeliveryId: uuid("inbox_delivery_id").references(
      (): AnyPgColumn => integrationInboxDeliveries.id,
      { onDelete: "set null" },
    ),
    integrationDedupeKey: text("integration_dedupe_key"),
    /** Stable trigger identity, retained across provider root confirmation. */
    integrationOriginChannelKey: text("integration_origin_channel_key"),
    /** When set, automatic lifecycle/Result delivery uses only this logical channel. */
    automaticResultChannelKey: text("automatic_result_channel_key"),
    integrationProvenance: jsonb("integration_provenance").$type<TaskIntegrationProvenance>(),
    codeTarget: jsonb("code_target").$type<TaskCodeTarget>(),
    codeTargetRemoteHeadSha: text("code_target_remote_head_sha"),
    codeTargetAdoptFromSha: text("code_target_adopt_from_sha"),
    codeTargetPushRefusedAt: timestamp("code_target_push_refused_at", {
      mode: "date",
      withTimezone: true,
    }),
    codeTargetEpoch: integer("code_target_epoch").notNull().default(0),
    /** When `submit_result` refused once over unc entity refs in the task diff; set, the check never runs again. */
    entityRefWarnedAt: timestamp("entity_ref_warned_at", { mode: "date", withTimezone: true }),
    executionPolicy: jsonb("execution_policy").$type<TaskExecutionPolicy>().notNull(),
    /** Whether repository delivery is required by the product contract. */
    deliveryCode: text("delivery_code").$type<TaskDeliveryCode>().notNull().default("required"),
    /** Whether the task must submit a durable Result. */
    resultRequirement: text("result_requirement")
      .$type<TaskResultRequirement>()
      .notNull()
      .default("required"),
    workflowId: text("workflow_id").references(() => workflows.id, {
      onDelete: "restrict",
    }),
    /**
     * Pinned runtime for this task. Set on the first agent spawn (typically
     * the coordinator) and honored by every subsequent spawn/respawn so all
     * agents on the task share one runtime — and therefore one bare clone.
     * When the pinned runtime is
     * disconnected, spawns refuse rather than drift to another runtime.
     */
    runtimeId: text("runtime_id").references(() => runtimes.id, {
      onDelete: "set null",
    }),
    relatedTaskId: text("related_task_id"),
    /**
     * Set on a goal's child task to its owning goal task — the single source
     * of truth for "is this a goal child" and goal-head visibility. Null on the goal
     * task itself and on regular/manager tasks. FK declared as a table-level
     * `foreignKey()` below (self-referential, mirroring `relatedTaskId`).
     */
    goalTaskId: text("goal_task_id"),
    /** Direct orchestration owner; provenance and goal integration are separate relations. */
    parentTaskId: text("parent_task_id"),
    userManaged: boolean("user_managed").notNull().default(false),
    /** Exact remote commit requested for the first start of a replacement child. */
    startPointRequestSha: text("start_point_request_sha"),
    /**
     * The capped Result attempt whose local branch this replacement goal child
     * continues. The project-scoped FK below prevents cross-project handoffs,
     * while the partial unique index makes this the one-live-replacement fence.
     * Project deletion clears the pointer before deleting Result attempts.
     */
    replacementSourceAttemptId: text("replacement_source_attempt_id"),
    /**
     * Goalie-reported progress on a goal task (`kind='goal'`), written by the
     * goalie's `set_task_progress` tool — never computed from child counts,
     * since only the goalie holds the goal criteria. Null on non-goal tasks
     * and unset until first reported. Unwired in this slice.
     */
    progressPct: integer("progress_pct"),
    progressNote: text("progress_note"),
    /**
     * Set by the goalie's `promote_task_to_backlog` tool when a `created` task
     * under its goal is handed to the global backlog for the user instead of
     * being run as goal work. The write clears `goalTaskId` and
     * re-points `relatedTaskId` at the goal, so a promoted task
     * leaves the goal child list. Goal teardown prunes at promoted tasks.
     * The promoted task stays reachable
     * by the goalie's `list_tasks`/`update_task`/`cancel_task`, which walk the
     * `relatedTaskId` chain. It also stops blocking `set_task_progress(100)`,
     * and the goal-completion walk PRUNES at a promoted node, so its own
     * descendants stop blocking too. Null on every other task.
     */
    promotedToBacklogAt: timestamp("promoted_to_backlog_at", { mode: "date", withTimezone: true }),
    /**
     * The user's terminal decision on a task that closed with `outcome: error`:
     * set means the failure is archived, and the task may never reopen, respawn
     * or be revived from chat/Slack again. `duplicate_as_new` is the only way
     * forward from here, and a clone starts with this null.
     *
     * Written ONLY by the `archive_error_closure` kernel command, never by a
     * raw update. `availableActions` reads it, so it may not move without the
     * task-state revision moving in the same transaction — otherwise two
     * readers at one revision would disagree about which actions exist.
     */
    errorArchivedAt: timestamp("error_archived_at", { mode: "date", withTimezone: true }),

    /** Exact park timestamp owned by the authoritative dormant episode. */
    dormantReleasedAt: timestamp("dormant_released_at", { mode: "date", withTimezone: true }),
    /**
     * Rest-cycle anchor for the dormancy TTL sweep (`engine/dormancy.ts`), which
     * parks non-autonomous work once it has gone quiet. Set only while a rest
     * cycle is in progress, including ordinary deliverable assessment.
     *
     * It exists because the sweep spans several scheduler passes (dream, wait,
     * park) and `tasks.updatedAt` — the idle clock the TTL pre-filter reads — is
     * bumped by the dream itself, so the task would drop out of the candidate set
     * the instant it was dreamed. The anchor keeps it selectable regardless.
     *
     * Workers and conversation coordinators owe a dream when their
     * `lastDreamCompletedAt` is null or older than this anchor. Regular
     * non-conversation coordinators spend one review per task regardless of
     * the anchor. Validators never owe a dream.
     *
     * Cleared on abort, on wake (`wakeConversationalTask` /
     * `reopenConversationalTaskForAgent`), and by the park itself.
     */
    dormancyStartedAt: timestamp("dormancy_started_at", { mode: "date", withTimezone: true }),
    /**
     * Why this conversation is currently NOT resting, or null when nothing is
     * holding it back. Written only by the dormancy sweep, only when the value
     * changes (so a permanently-stuck thread costs one UPDATE, not one per tick).
     *
     * Purely diagnostic, read by nobody. It exists because "a conversation stuck
     * in `running` forever" is otherwise invisible: the sweep declining is a
     * non-event, and the reason would only ever appear in a server log. With this
     * column the reason and responsible agent are available without inferring
     * dormancy from the task row.
     */
    dormancyBlockedReason: text("dormancy_blocked_reason"),
    /** One marker per red episode, cleared when the task recovers. */
    redNotifiedAt: timestamp("red_notified_at", { mode: "date", withTimezone: true }),
    /**
     * Set once the "task ready for review" push has actually been sent —
     * gated on CI (see `maybeNotifyTaskReview`), not on the raw status flip.
     * Null = not yet notified. Cleared on any flip back to `running`
     * (resumeTaskFromReview / resumeTaskFromFailed / reopenCompletedTaskForAgent)
     * so a later review cycle can notify again once CI settles.
     */
    ciGreenNotifiedAt: timestamp("ci_green_notified_at", { mode: "date", withTimezone: true }),
    /**
     * Per-goal throttle claim for goal-milestone push notifications (Goals B4),
     * set only on `kind='goal'` tasks. The goal progress owner transaction
     * atomically bumps this to `now` only when it is null or older than the
     * throttle window, so a burst of goalie `set_task_progress` reports collapses
     * into at most one milestone push per window — the "no per-child spam"
     * guarantee. Null on non-goal tasks and until the first milestone fires.
     */
    goalMilestoneNotifiedAt: timestamp("goal_milestone_notified_at", {
      mode: "date",
      withTimezone: true,
    }),
    title: text("title").notNull(),
    content: text("content").notNull(),
    brief: text("brief").notNull().default(""),
    requirePlanApproval: boolean("require_plan_approval").notNull().default(true),
    /**
     * When true, the moment the task becomes ready for review the control plane
     * nudges the coordinator to boot the app's dev server (via the
     * `run_dev_server` MCP tool) and share a preview URL, so the user can review
     * the running result live. Opt-in per task; default false.
     */
    runDevServer: boolean("run_dev_server").notNull().default(false),
    /**
     * Validation effort dial replacing the legacy auto-validate boolean
     * (validation refactor). NOT NULL with default 'off'; the migration
     * backfilled 'light' for rows that had the toggle on.
     */
    validationEffort: validationEffortEnum("validation_effort").notNull().default("off"),
    /**
     * Highest validation number retained when automatic re-verification is
     * disabled. Current findings at or below this watermark cannot seed a
     * later automatic round. Null means automatic re-verification has no
     * retained cutoff.
     */
    automaticReverificationCutoffValidationNumber: integer(
      "automatic_reverification_cutoff_validation_number",
    ),
    /** Completed plan passes excluded from the current automatic-validation budget. */
    planValidationPassOffset: integer("plan_validation_pass_offset").default(0),
    /** Completed Result passes excluded from the current automatic-validation budget. */
    resultValidationPassOffset: integer("result_validation_pass_offset").default(0),
    /**
     * Per-goal-child effort overrides on `kind='goal'` tasks: maps CHILD
     * WORKFLOW id → effort (the workflow a child will run — the only stable
     * handle available before the child task exists), consulted by
     * `create_child` instead of the blanket "children default true" rule.
     * Null = no per-child overrides.
     */
    goalChildValidationEffort: jsonb("goal_child_validation_effort").$type<
      Record<string, ValidationEffort>
    >(),
    /**
     * User-specified branch to cut the coordinator/worker worktrees from,
     * instead of the project's `defaultBranch`. Null = use the project
     * default (the historical behavior). Set at task creation and immutable
     * thereafter, mirroring `slug`.
     */
    baseBranch: text("base_branch"),
    /** Per-task coordinator spawn config; null selects workflow/role defaults. */
    coordinatorAgentOverride: jsonb("coordinator_agent_override").$type<AgentConfig>(),
    /**
     * Per-worker-role agent config overrides selected in the task setup view.
     * Maps a worker role id → `AgentConfig` to spawn that role's worker(s) with
     * instead of the role default. Null = no overrides. Applied by
     * `preCreateWorkflowAgents` at worker pre-creation during canonical task start.
     */
    workerAgentOverrides: jsonb("worker_agent_overrides").$type<WorkerAgentOverrides>(),
    dirty: boolean("dirty").notNull().default(false),
    /** Internal task bookkeeping, e.g. a goal replacement child's first-assignment snapshot. */
    metadata: jsonb("metadata"),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    eventsVisibleAfterId: text("events_visible_after_id"),
    initialAssignmentHandedOffAt: timestamp("initial_assignment_handed_off_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    /**
     * Legacy card-change timestamp. Durable reconnect correctness uses the
     * project-local `cardChangeSeq` and `task_card_changes` tombstone journal;
     * timestamps remain ordinary presentation/audit data only.
     */
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Wave 1 project-card cursor. Null means no sequence has been allocated yet. */
    cardChangeSeq: bigint("card_change_seq", { mode: "number" }),
    /**
     * Revision of the task's text: `textSeqBump` (`server/task-state/text-seq.ts`)
     * advances it on every post-creation write that changes `title`, `brief` or
     * `content`. `user_task_seen.seen_seq` compares against it, so a draft reads as
     * unseen only after a text edit the user has not opened since.
     */
    textSeq: integer("text_seq").notNull().default(0),
    /**
     * The project label this task is filed under in the Tasks pane backlog, or
     * null. A single-column FK so a deleted label clears it (`ON DELETE SET
     * NULL`); `task.setLabel` re-checks the label's project under its lock, and
     * `taskLabel.delete` clears members with a card publication before deleting.
     */
    labelId: text("label_id").references(() => taskLabels.id, { onDelete: "set null" }),
    /**
     * Weighted full-text search vector over the task's own text, backing the
     * global ⌘K search (`search.everything`). Weights encode priority for
     * `ts_rank`: title ('A', highest) > brief ('B') > content ('C'). Plan text
     * is searched separately via `plans.contentVec` ('D', lowest) and added
     * to the rank. `unc_search_vec` and `unc_tsvector_join` are the IMMUTABLE
     * functions in `server/db/text-search.ts`.
     */
    searchVec: tsvector("search_vec").generatedAlwaysAs(
      sql`unc_tsvector_join(unc_tsvector_join(setweight(unc_search_vec(coalesce(title, '')), 'A'), setweight(unc_search_vec(coalesce(brief, '')), 'B')), setweight(unc_search_vec(coalesce(content, '')), 'C'))`,
    ),
    reviewNotifyDueAt: timestamp("review_notify_due_at", { mode: "date", withTimezone: true }),
    reviewNotifyClaimToken: text("review_notify_claim_token"),
    reviewNotifyClaimUntil: timestamp("review_notify_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
    quiescenceDueAt: timestamp("quiescence_due_at", { mode: "date", withTimezone: true }),
    quiescenceClaimToken: text("quiescence_claim_token"),
    quiescenceClaimUntil: timestamp("quiescence_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
    conditionCheckDueAt: timestamp("condition_check_due_at", { mode: "date", withTimezone: true }),
    conditionCheckClaimToken: text("condition_check_claim_token"),
    conditionCheckClaimUntil: timestamp("condition_check_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
    taskDataRetentionDueAt: timestamp("task_data_retention_due_at", {
      mode: "date",
      withTimezone: true,
    }),
    taskDataRetentionClaimToken: text("task_data_retention_claim_token"),
    taskDataRetentionClaimUntil: timestamp("task_data_retention_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
    conversationRetentionDueAt: timestamp("conversation_retention_due_at", {
      mode: "date",
      withTimezone: true,
    }),
    conversationRetentionClaimToken: text("conversation_retention_claim_token"),
    conversationRetentionClaimUntil: timestamp("conversation_retention_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (t) => [
    index("tasks_inbox_delivery_fk_idx")
      .on(t.inboxDeliveryId)
      .where(sql`${t.inboxDeliveryId} IS NOT NULL`),
    foreignKey({
      name: "tasks_loop_revision_id_project_loop_revisions_id_fkey",
      columns: [t.loopRevisionId],
      foreignColumns: [projectLoopRevisions.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    index("tasks_task_data_retention_due_at_idx")
      .on(effectiveDueAtSql(t.taskDataRetentionDueAt, t.taskDataRetentionRetryNotBefore), t.id)
      .where(
        sql`${t.taskDataRetentionDueAt} IS NOT NULL AND ${t.taskDataRetentionClaimToken} IS NULL AND ${t.taskDataRetentionRetryGaveUpAt} IS NULL`,
      ),
    index("tasks_task_data_retention_claim_idx")
      .on(t.taskDataRetentionClaimUntil)
      .where(sql`${t.taskDataRetentionClaimUntil} IS NOT NULL`),
    index("tasks_conversation_retention_due_at_idx")
      .on(
        effectiveDueAtSql(t.conversationRetentionDueAt, t.conversationRetentionRetryNotBefore),
        t.id,
      )
      .where(
        sql`${t.conversationRetentionDueAt} IS NOT NULL AND ${t.conversationRetentionClaimToken} IS NULL AND ${t.conversationRetentionRetryGaveUpAt} IS NULL`,
      ),
    index("tasks_conversation_retention_claim_idx")
      .on(t.conversationRetentionClaimUntil)
      .where(sql`${t.conversationRetentionClaimUntil} IS NOT NULL`),
    index("tasks_review_notify_due_at_idx")
      .on(effectiveDueAtSql(t.reviewNotifyDueAt, t.reviewNotifyRetryNotBefore), t.id)
      .where(
        sql`${t.reviewNotifyDueAt} IS NOT NULL AND ${t.reviewNotifyClaimToken} IS NULL AND ${t.reviewNotifyRetryGaveUpAt} IS NULL`,
      ),
    index("tasks_review_notify_claim_idx")
      .on(t.reviewNotifyClaimUntil)
      .where(sql`${t.reviewNotifyClaimUntil} IS NOT NULL`),
    index("tasks_quiescence_due_at_idx")
      .on(effectiveDueAtSql(t.quiescenceDueAt, t.quiescenceRetryNotBefore), t.id)
      .where(
        sql`${t.quiescenceDueAt} IS NOT NULL AND ${t.quiescenceClaimToken} IS NULL AND ${t.quiescenceRetryGaveUpAt} IS NULL`,
      ),
    index("tasks_quiescence_claim_idx")
      .on(t.quiescenceClaimUntil)
      .where(sql`${t.quiescenceClaimUntil} IS NOT NULL`),
    index("tasks_condition_check_due_at_idx")
      .on(effectiveDueAtSql(t.conditionCheckDueAt, t.conditionCheckRetryNotBefore), t.id)
      .where(
        sql`${t.conditionCheckDueAt} IS NOT NULL AND ${t.conditionCheckClaimToken} IS NULL AND ${t.conditionCheckRetryGaveUpAt} IS NULL`,
      ),
    index("tasks_condition_check_claim_idx")
      .on(t.conditionCheckClaimUntil)
      .where(sql`${t.conditionCheckClaimUntil} IS NOT NULL`),

    index("tasks_remote_idx").on(t.remoteId),
    foreignKey({
      columns: [t.projectId, t.remoteId],
      foreignColumns: [projectGitRemotes.projectId, projectGitRemotes.id],
      name: "tasks_0ZiH71uq8p1Y_fkey",
    }).onDelete("no action"),
    uniqueIndex("tasks_project_number_uidx").on(t.projectId, t.number),
    unique("tasks_project_id_uidx").on(t.projectId, t.id),
    uniqueIndex("tasks_pat_host_per_user_uidx")
      .on(t.projectId, t.createdBy)
      .where(sql`kind = 'manager' AND ${t.workflowId} IS NULL`),
    index("tasks_project_id_idx").on(t.projectId),
    index("tasks_project_source_idx").on(t.projectId, t.source),
    index("tasks_pat_host_kind_idx")
      .on(t.kind, t.id)
      .where(sql`${t.workflowId} IS NULL`),
    index("tasks_related_idx").on(t.relatedTaskId),
    index("tasks_label_idx").on(t.labelId),
    index("tasks_runtime_pin_idx")
      .on(t.runtimeId, t.id)
      .where(sql`${t.runtimeId} IS NOT NULL`),
    index("tasks_runtime_auto_start_idx")
      .on(t.runtimeId, t.id)
      .where(sql`${t.runtimeId} IS NOT NULL AND ${t.autoStartRequestedAt} IS NOT NULL`),
    index("tasks_auto_start_requested_idx")
      .on(t.autoStartRequestedAt, t.id)
      .where(sql`${t.autoStartRequestedAt} IS NOT NULL`),
    index("tasks_scheduler_ci_notification_candidates_idx")
      .on(t.id)
      .where(sql`${t.ciGreenNotifiedAt} IS NULL`),
    index("tasks_red_notification_missing_idx")
      .on(t.id)
      .where(sql`${t.redNotifiedAt} IS NULL`),
    index("tasks_red_notification_set_idx")
      .on(t.id)
      .where(sql`${t.redNotifiedAt} IS NOT NULL`),
    index("tasks_goal_task_id_idx").on(t.goalTaskId),
    index("tasks_parent_task_id_idx").on(t.parentTaskId),
    index("tasks_project_card_change_seq_idx").on(t.projectId, t.cardChangeSeq),
    index("tasks_search_vec_idx").using("gin", t.searchVec),
    uniqueIndex("tasks_creation_command_uidx")
      .on(t.creationCommandScope, t.creationCommandScopeId, t.creationCommandId)
      .where(sql`${t.creationCommandId} IS NOT NULL`),
    uniqueIndex("tasks_replacement_source_attempt_uidx")
      .on(t.projectId, t.replacementSourceAttemptId)
      .where(sql`${t.replacementSourceAttemptId} IS NOT NULL`),
    check(
      "tasks_delivery_code_check",
      sql`${t.deliveryCode} IS NULL OR ${t.deliveryCode} IN ('required', 'not_required')`,
    ),
    check(
      "tasks_result_requirement_check",
      sql`${t.resultRequirement} IS NULL OR ${t.resultRequirement} IN ('required', 'optional')`,
    ),
    check(
      "tasks_creation_command_shape_check",
      sql`num_nonnulls(${t.creationCommandScope}, ${t.creationCommandScopeId}, ${t.creationCommandId}, ${t.creationRequestHash}) IN (0, 4)`,
    ),
    foreignKey({
      columns: [t.relatedTaskId],
      foreignColumns: [t.id],
      name: "tasks_related_task_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.goalTaskId],
      foreignColumns: [t.id],
      name: "tasks_goal_task_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.parentTaskId],
      foreignColumns: [t.id],
      name: "tasks_parent_task_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.projectId, t.replacementSourceAttemptId],
      foreignColumns: [resultAttemptProjectIdColumn(), resultAttemptIdColumn()],
      name: "tasks_replacement_source_attempt_fkey",
    }).onDelete("no action"),
  ],
);

function taskPlanCycleClaimTaskIdColumn(): AnyPgColumn<{ tableName: "task_plan_cycle_claims" }> {
  return taskPlanCycleClaims.taskId;
}

function taskPlanCycleClaimCycleColumn(): AnyPgColumn<{ tableName: "task_plan_cycle_claims" }> {
  return taskPlanCycleClaims.cycle;
}

export const planApprovalEnum = ["pending", "approved", "rejected"] as const;
export type PlanApprovalStatus = (typeof planApprovalEnum)[number];

export const plans = pgTable(
  "plans",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id").notNull(),
    content: text("content").notNull(),
    approvalStatus: text("approval_status").$type<PlanApprovalStatus>().notNull(),
    /**
     * Composite task-state cycle that owns this plan.
     */
    cycle: integer("cycle").notNull(),
    revision: integer("revision").notNull(),
    isCurrent: boolean("is_current").notNull().default(false),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Pinned by the plan owner CAS, so the default owes it {@link MILLISECOND_NOW}. */
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .default(MILLISECOND_NOW),
    /**
     * Full-text search vector over the plan body, weighted 'D' (lowest priority)
     * so plan hits rank below a task's own title/brief/content in the left-nav
     * `task.searchAll`. GIN-indexed; matched via a correlated subquery on task id.
     */
    contentVec: tsvector("content_vec").generatedAlwaysAs(
      sql`setweight(unc_search_vec(coalesce(content, '')), 'D')`,
    ),
  },
  (t) => [
    index("plans_task_id_idx").on(t.taskId),
    unique("plans_task_id_uidx").on(t.taskId, t.id),
    index("plans_task_cycle_idx").on(t.taskId, t.cycle),
    unique("plans_task_cycle_revision_uidx").on(t.taskId, t.cycle, t.revision),
    index("plans_task_created_id_idx").on(t.taskId, t.createdAt.desc(), t.id.desc()),
    uniqueIndex("plans_current_idx")
      .on(t.taskId)
      .where(sql`${t.isCurrent}`),
    index("plans_content_vec_idx").using("gin", t.contentVec),
    foreignKey({
      columns: [t.taskId, t.cycle],
      foreignColumns: [taskPlanCycleClaimTaskIdColumn(), taskPlanCycleClaimCycleColumn()],
      name: "plans_task_cycle_fkey",
    }).onDelete("cascade"),
    check("plans_cycle_check", sql`${t.cycle} >= 1`),
    check("plans_revision_check", sql`${t.revision} >= 1`),
  ],
);

export const validationKindEnum = ["plan", "result"] as const;
export type ValidationKind = (typeof validationKindEnum)[number];

export const validationTargetKindEnum = ["plan", "result"] as const;
export type ValidationTargetKind = (typeof validationTargetKindEnum)[number];

export const validationRoundStatusEnum = ["running", "settled", "cancelled"] as const;
export type ValidationRoundStatus = (typeof validationRoundStatusEnum)[number];

export const validationPurposeEnum = ["fresh", "reverify"] as const;
export type ValidationPurpose = (typeof validationPurposeEnum)[number];

export const validationRequesterKindEnum = ["system", "user", "coordinator", "goalie"] as const;
export type ValidationRequesterKind = (typeof validationRequesterKindEnum)[number];

// `errored` is set when the validator agent dies mid-pass (see
// failRunningValidationsForAgent) so the UI stops showing a perpetual spinner.
// `cancelled` marks a pass superseded/abandoned before completion (validation
// refactor). Plain `as const` over a text column, so adding a value is a
// TypeScript-only change with no migration.
export const validationStatusEnum = [
  "queued",
  "running",
  "completed",
  "errored",
  "cancelled",
  "unavailable",
] as const;
export type ValidationStatus = (typeof validationStatusEnum)[number];

/** One task-owned target whose validator passes settle as a unit. */
export const validationRounds = pgTable(
  "validation_rounds",
  {
    id: text("id").primaryKey(),
    repairRetryAttempts: integer("repair_retry_attempts").notNull().default(0),
    repairRetryFirstFailedAt: timestamp("repair_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    repairRetryNotBefore: timestamp("repair_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    repairRetryGaveUpAt: timestamp("repair_retry_gave_up_at", { mode: "date", withTimezone: true }),
    repairRetryLastError: text("repair_retry_last_error"),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    targetKind: text("target_kind").$type<ValidationTargetKind>().notNull(),
    planId: text("plan_id"),
    resultId: text("result_id"),
    attemptId: text("attempt_id"),
    status: text("status").$type<ValidationRoundStatus>().notNull().default("running"),
    settlementReason: text("settlement_reason"),
    noticeSentAt: timestamp("notice_sent_at", { mode: "date", withTimezone: true }),
    /** Standalone cancellation command identity retained on the exact round. */
    cancellationCommandId: text("cancellation_command_id"),
    cancellationRequestHash: char("cancellation_request_hash", { length: 64 }),
    openedAt: timestamp("opened_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    settledAt: timestamp("settled_at", { mode: "date", withTimezone: true }),
    repairDueAt: timestamp("repair_due_at", { mode: "date", withTimezone: true }),
    repairClaimToken: text("repair_claim_token"),
    repairClaimUntil: timestamp("repair_claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("validation_rounds_project_task_fk_idx").on(t.projectId, t.taskId),
    index("validation_rounds_task_id_plan_id_idx").on(t.taskId, t.planId),
    index("validation_rounds_repair_due_at_idx")
      .on(effectiveDueAtSql(t.repairDueAt, t.repairRetryNotBefore), t.id)
      .where(
        sql`${t.repairDueAt} IS NOT NULL AND ${t.repairClaimToken} IS NULL AND ${t.repairRetryGaveUpAt} IS NULL`,
      ),
    index("validation_rounds_repair_claim_idx")
      .on(t.repairClaimUntil)
      .where(sql`${t.repairClaimUntil} IS NOT NULL`),

    unique("validation_rounds_project_id_uidx").on(t.projectId, t.id),
    uniqueIndex("validation_rounds_task_kind_active_uidx")
      .on(t.taskId, t.targetKind)
      .where(sql`${t.status} NOT IN ('settled', 'cancelled')`),
    uniqueIndex("validation_rounds_task_cancellation_command_uidx")
      .on(t.taskId, t.cancellationCommandId)
      .where(sql`${t.cancellationCommandId} IS NOT NULL`),
    foreignKey({
      columns: [t.projectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "validation_rounds_project_task_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.taskId, t.planId],
      foreignColumns: [plans.taskId, plans.id],
      name: "validation_rounds_plan_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.attemptId],
      foreignColumns: [
        resultAttemptProjectIdColumn(),
        resultAttemptTaskIdColumn(),
        resultAttemptResultIdColumn(),
        resultAttemptIdColumn(),
      ],
      name: "validation_rounds_attempt_fkey",
    }).onDelete("restrict"),
    check(
      "validation_rounds_target_shape_check",
      sql`(${t.targetKind} = 'plan' AND ${t.planId} IS NOT NULL AND ${t.resultId} IS NULL AND ${t.attemptId} IS NULL)
        OR (${t.targetKind} = 'result' AND ${t.planId} IS NULL AND ${t.resultId} IS NOT NULL AND ${t.attemptId} IS NOT NULL)`,
    ),
    check(
      "validation_rounds_status_check",
      sql`${t.status} IN ('running', 'settled', 'cancelled')`,
    ),
    check(
      "validation_rounds_cancellation_command_shape_check",
      sql`num_nonnulls(${t.cancellationCommandId}, ${t.cancellationRequestHash}) IN (0, 2)`,
    ),
  ],
);

/**
 * One structured finding reported by a validation pass.
 * `path` points at the offending file/section when the finding is locatable.
 */
export interface ValidationItem {
  severity: "BLOCKER" | "MAJOR" | "MINOR";
  title: string;
  detail?: string;
  path?: string;
  artifact_refs?: string[];
}

/** Server-resolved entity identity attached to a validation finding. */
export interface ValidationFindingRef {
  kind: string;
  id: string;
  /** Canonical spelling frozen when the validator supplied the structured ref. */
  ref?: string;
}

/**
 * A validation pass performed by the workflow's validator agent: plan review or
 * code review. Stored as a first-class row so results (markdown) are bound to
 * the exact record validated (`planId` for plan passes), multiple passes are
 * supported, and `status` tracks running→completed. The validator-less fallback
 * path (subagent) does NOT create rows — those findings stay in the transcript.
 */
export const validations = pgTable(
  "validations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    number: integer("number").notNull(),
    taskId: text("task_id").notNull(),
    /** Set for kind='plan' — binds the result to the exact plan record. */
    planId: text("plan_id").references(() => plans.id, { onDelete: "set null" }),
    /** Lifecycle round that owns this pass. */
    roundId: text("round_id").references(() => validationRounds.id, { onDelete: "cascade" }),
    /** Result attempt reviewed by this pass. */
    attemptId: text("attempt_id"),
    kind: text("kind").$type<ValidationKind>().notNull(),
    status: text("status").$type<ValidationStatus>().notNull().default("running"),
    /** Markdown findings, null until the validator answers the validation question. */
    result: text("result"),
    /** 1-based attempt counter: retries of the same pass bump this. */
    attempt: integer("attempt").notNull().default(1),
    /** True when the pass was triggered automatically (not user-requested). */
    automatic: boolean("automatic").notNull().default(false),
    /** Validator agent that ran (or will run) the pass. */
    validatorAgentId: integer("validator_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    /** Execution incarnation that owns this pass; stale lifecycle signals may only fail their own snapshot. */
    validatorExecutionGeneration: integer("validator_execution_generation").notNull().default(0),
    /** Workflow role requested for this pass and its durable display name. */
    requestedRoleId: text("requested_role_id").references(() => roles.id, {
      onDelete: "set null",
    }),
    requestedRoleSlug: text("requested_role_slug"),
    /** Runtime capacity reserved for a queued or running pass. */
    reservedRuntimeId: text("reserved_runtime_id"),
    isReverification: boolean("is_reverification"),
    purpose: text("purpose").$type<ValidationPurpose>(),
    unavailableCode: text("unavailable_code"),
    unavailableReason: text("unavailable_reason"),
    unavailableNoticeEnqueuedAt: timestamp("unavailable_notice_enqueued_at", {
      mode: "date",
      withTimezone: true,
    }),
    commandId: text("command_id"),
    completionCommandScopeTaskId: text("completion_command_scope_task_id"),
    completionCommandId: text("completion_command_id"),
    completionRequestHash: char("completion_request_hash", { length: 64 }),
    deliveredAt: timestamp("delivered_at", { mode: "date", withTimezone: true }),
    requesterKind: text("requester_kind").$type<ValidationRequesterKind>(),
    requestedByAgentId: integer("requested_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    requesterUserId: text("requester_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    requesterTaskId: text("requester_task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    /** The validator's validation question todo (kind='question') that binds its MCP review authority. */
    assignmentTodoId: text("assignment_todo_id"),
    /** Branch head reviewed (code passes). */
    commitSha: text("commit_sha"),
    /** Durable at-most-once claim for the user push released by a PASSing plan validation. */
    planApprovalNotifiedAt: timestamp("plan_approval_notified_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("validations_queued_validator_idx")
      .on(t.validatorAgentId, t.roundId)
      .where(sql`${t.status} = 'queued'`),
    index("validations_project_task_fk_idx").on(t.projectId, t.taskId),
    index("validations_validator_agent_id_idx").on(t.validatorAgentId),
    index("validations_requested_by_agent_id_idx").on(t.requestedByAgentId),
    index("validations_requester_task_id_idx").on(t.requesterTaskId),
    index("validations_task_id_idx").on(t.taskId),
    unique("validations_task_id_uidx").on(t.taskId, t.id),
    unique("validations_project_number_uidx").on(t.projectId, t.number),
    index("validations_plan_id_idx").on(t.planId),
    index("validations_assignment_todo_idx").on(t.assignmentTodoId),
    index("validations_round_id_idx").on(t.roundId),
    uniqueIndex("validations_completion_command_uidx")
      .on(t.completionCommandScopeTaskId, t.completionCommandId)
      .where(sql`${t.completionCommandId} IS NOT NULL`),
    uniqueIndex("validations_target_reviewer_purpose_active_uidx")
      .on(
        t.taskId,
        t.kind,
        sql`coalesce(${t.planId}, '')`,
        sql`coalesce(${t.attemptId}, '')`,
        sql`coalesce(${t.requestedRoleId}, '')`,
        sql`coalesce(${t.purpose}, '')`,
        sql`coalesce(${t.validatorAgentId}, 0)`,
      )
      .where(sql`${t.roundId} IS NOT NULL AND ${t.status} IN ('queued', 'running')`),
    uniqueIndex("validations_validator_reservation_active_uidx")
      .on(t.validatorAgentId, t.validatorExecutionGeneration)
      .where(sql`${t.reservedRuntimeId} IS NOT NULL AND ${t.status} IN ('queued', 'running')`),
    index("validations_runtime_running_idx")
      .on(t.reservedRuntimeId, t.id)
      .where(sql`${t.status} = 'running'`),
    index("validations_task_completed_result_latest_idx")
      .on(t.taskId, t.completedAt.desc().nullsLast(), t.id.desc().nullsLast())
      .where(
        sql`${t.kind} = 'result' AND ${t.status} = 'completed' AND ${t.completedAt} IS NOT NULL`,
      ),
    foreignKey({
      columns: [t.projectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "validations_project_task_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.projectId, t.attemptId],
      foreignColumns: [resultAttemptProjectIdColumn(), resultAttemptIdColumn()],
      name: "validations_attempt_fkey",
    }).onDelete("restrict"),
    check("validations_number_check", sql`${t.number} >= 1`),
    check(
      "validations_reserved_runtime_check",
      sql`${t.reservedRuntimeId} IS NULL OR (${t.validatorAgentId} IS NOT NULL AND ${t.validatorExecutionGeneration} IS NOT NULL AND ${t.status} IN ('queued', 'running'))`,
    ),
    check(
      "validations_completion_command_shape_check",
      sql`num_nonnulls(${t.completionCommandScopeTaskId}, ${t.completionCommandId}, ${t.completionRequestHash}) IN (0, 3)`,
    ),
  ],
);

/**
 * `idle`: deliberately asleep and wakeable. Placement treats it as a target and
 * records durable demand against it; claims and sends still require `connected`.
 * A socket close keeps `idle`; the next accepted handshake writes `connected`.
 *
 * `queued`: asleep like `idle` (placeable, durable demand, kept across a socket
 * close, replaced by `connected` on handshake), but waiting for its host to have
 * capacity rather than deliberately put to sleep. The host layer sets and clears it.
 */
export const runtimeStatusEnum = ["connected", "disconnected", "idle", "queued"] as const;
export type RuntimeStatus = (typeof runtimeStatusEnum)[number];

export type RuntimeToolchainsStatus = "preparing" | "ready" | "failed";

export const RUNTIME_TYPES = ["self", "unc_cloud"] as const;
export type RuntimeType = (typeof RUNTIME_TYPES)[number];

export const runtimes = pgTable(
  "runtimes",
  {
    id: text("id").primaryKey(),
    safetyRetryAttempts: integer("safety_retry_attempts").notNull().default(0),
    safetyRetryNotBefore: timestamp("safety_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    safetyRetryLastError: text("safety_retry_last_error"),
    accountId: text("account_id")
      .notNull()
      .references((): AnyPgColumn => accounts.id, { onDelete: "cascade" }),
    assigneeUserId: text("assignee_user_id").references((): AnyPgColumn => users.id, {
      onDelete: "cascade",
    }),
    agentIdleTimeoutSeconds: integer("agent_idle_timeout_seconds").notNull().default(120),
    maxAgents: integer("max_agents"),
    name: text("name").notNull(),
    storeEncrypted: boolean("store_encrypted"),
    storeKeyKid: text("store_key_kid"),
    storeReportedAt: timestamp("store_reported_at", { mode: "date", withTimezone: true }),
    launchImageDigest: text("launch_image_digest"),
    apiKeyHash: text("api_key_hash").notNull(),
    status: text("status").$type<RuntimeStatus>().notNull(),
    type: text("type").$type<RuntimeType>().notNull().default("self"),
    toolchainsStatus: text("toolchains_status").$type<RuntimeToolchainsStatus>(),
    toolchainsInstallRunId: text("toolchains_install_run_id"),
    toolchainsInstanceId: text("toolchains_instance_id"),
    toolchainsStartedAt: timestamp("toolchains_started_at", { mode: "date", withTimezone: true }),
    toolchainsFinishedAt: timestamp("toolchains_finished_at", { mode: "date", withTimezone: true }),
    toolchainsError: text("toolchains_error"),
    toolchainsErrorTail: text("toolchains_error_tail"),
    availableAdapters: jsonb("available_adapters")
      .$type<readonly RuntimeAdapterEntry[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    connectedAt: timestamp("connected_at", { mode: "date", withTimezone: true }),
    /**
     * The WebSocket session currently authoritative for this runtime. This is the
     * durable fence used to reject a superseded connection's in-flight writes.
     */
    activeConnectionId: text("active_connection_id"),
    /** Monotonic takeover order allocated after a handshake authenticates. */
    activeConnectionSeq: bigint("active_connection_seq", { mode: "number" }),
    admissionOrdinal: bigint("admission_ordinal", { mode: "number" }).notNull().default(0),
    /** Handshake `instanceId` of the runtime process that owns `activeConnectionId`. */
    activeInstanceId: text("active_instance_id"),
    /**
     * Handshake `instanceId` of the latest runtime process that announced
     * terminal shutdown. A start that process acknowledged but never reported
     * was cancelled by that shutdown, not lost.
     */
    drainingInstanceId: text("draining_instance_id"),
    /**
     * Last liveness proof for `activeConnectionId`, in DB time. The owning replica
     * refreshes it on every runtime ping; a handshake from another runtime process
     * is refused while it is fresh.
     */
    connectionLeaseAt: timestamp("connection_lease_at", { mode: "date", withTimezone: true }),
    /**
     * Per-adapter snapshots from `/usage`-style probes. Keys are adapter ids
     * (e.g. `claude`); each adapter's slot is independent so claude and codex
     * can coexist. `null` until any adapter has reported.
     */
    lastUsage: jsonb("last_usage").$type<RuntimeUsageByAdapter>(),
    /** When we last *attempted* a `/usage` probe (regardless of success). */
    lastUsageProbeAt: timestamp("last_usage_probe_at", {
      mode: "date",
      withTimezone: true,
    }),
    /** Events accumulated since the last probe attempt; reset on each probe. */
    eventsSinceLastUsageProbe: integer("events_since_last_usage_probe").notNull().default(0),
    /**
     * Host display telemetry reported in the Handshake signal's optional
     * capacity field. Null until a handshake supplies these metrics.
     */
    cpuCores: integer("cpu_cores"),
    totalRamBytes: bigint("total_ram_bytes", { mode: "number" }),
    memUsedBytes: bigint("mem_used_bytes", { mode: "number" }),
    memAvailableBytes: bigint("mem_available_bytes", { mode: "number" }),
    diskUsedBytes: bigint("disk_used_bytes", { mode: "number" }),
    diskAvailableBytes: bigint("disk_available_bytes", { mode: "number" }),
    redactionNeedleCount: integer("redaction_needle_count"),
    redactionNeedleBytes: integer("redaction_needle_bytes"),
    redactionFull: boolean("redaction_full"),
    resourcesSampledAt: timestamp("resources_sampled_at", { mode: "date", withTimezone: true }),
    /** Capabilities advertised by the current handshake session. */
    capabilities: text("capabilities")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    safetyCheckAt: timestamp("safety_check_at", { mode: "date", withTimezone: true }).defaultNow(),
    worktreeSweepDueAt: timestamp("worktree_sweep_due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    usageProbeDueAt: timestamp("usage_probe_due_at", { mode: "date", withTimezone: true }),
    usageProbeTaskId: text("usage_probe_task_id"),
    usageProbeSeq: bigint("usage_probe_seq", { mode: "number" }).notNull().default(0),
    /** Set when the latest sent probe found no quota access; no probe runs until it clears. */
    usageProbeBlockedAt: timestamp("usage_probe_blocked_at", { mode: "date", withTimezone: true }),
    /** `usageProbeSeq` of the probe last sent in the current session. */
    usageProbeSentSeq: bigint("usage_probe_sent_seq", { mode: "number" }),
  },
  (t) => [
    check("runtimes_type_check", sql`${t.type} IN ('self', 'unc_cloud')`),
    check(
      "runtimes_name_length_check",
      sql`char_length(${t.name}) BETWEEN 1 AND ${sqlIntegerLiteral(RUNTIME_NAME_MAX_LENGTH)}`,
    ),
    check(
      "runtimes_toolchains_error_size",
      sql`octet_length(${t.toolchainsError}) <= 256 AND octet_length(${t.toolchainsErrorTail}) <= 2048`,
    ),
    check(
      "runtimes_max_agents_check",
      sql`${t.maxAgents} IS NULL OR ${t.maxAgents} BETWEEN 1 AND 128`,
    ),
    index("runtimes_account_id_idx").on(t.accountId),
    index("runtimes_status_account_idx").on(t.status, t.accountId),
    index("runtimes_assignee_user_id_idx").on(t.assigneeUserId),
    check(
      "runtimes_agent_idle_timeout_seconds_check",
      sql`${t.agentIdleTimeoutSeconds} BETWEEN 30 AND 86400`,
    ),
    check(
      "runtimes_launch_image_digest_check",
      sql`${t.launchImageDigest} ~ '^sha256:[0-9a-f]{64}$'`,
    ),
    index("runtimes_usage_probe_due_idx")
      .on(t.usageProbeDueAt)
      .where(sql`${t.usageProbeDueAt} IS NOT NULL`),
    index("runtimes_connection_lease_expiry_idx")
      .on(sql`coalesce(${t.connectionLeaseAt}, '-infinity'::timestamptz)`, t.id)
      .where(sql`${t.activeConnectionId} IS NOT NULL`),
    index("runtimes_safety_check_due_idx")
      .on(effectiveDueAtSql(t.safetyCheckAt, t.safetyRetryNotBefore), t.id)
      .where(sql`${t.safetyCheckAt} IS NOT NULL AND ${t.claimToken} IS NULL`),
    index("runtimes_safety_claim_until_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
  ],
);

export const runtimeToolchains = pgTable(
  "runtime_toolchains",
  {
    runtimeId: text("runtime_id")
      .notNull()
      .references(() => runtimes.id, { onDelete: "cascade" }),
    tool: text("tool").notNull(),
    version: text("version").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.runtimeId, t.tool, t.version] })],
);

/** Guest keys authenticated by the hardened launch signer. */
export const runtimeLaunchKeys = pgTable(
  "runtime_launch_keys",
  {
    runtimeId: text("runtime_id")
      .notNull()
      .references(() => runtimes.id, { onDelete: "cascade" }),
    teeKeyThumbprint: text("tee_key_thumbprint").notNull(),
    signedAt: timestamp("signed_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.runtimeId, t.teeKeyThumbprint] }),
    index("runtime_launch_keys_signed_at_idx").on(t.signedAt),
  ],
);

/** Deletion-independent per-user remote account creation quota. */
export const kbsAccountCreations = pgTable(
  "kbs_account_creations",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("kbs_account_creations_user_created_idx").on(t.userId, t.createdAt)],
);

export const runtimeAuthorityGates = pgTable("runtime_authority_gates", {
  runtimeId: text("runtime_id")
    .primaryKey()
    .references(() => runtimes.id, { onDelete: "cascade" }),
});

/** Runtime-process stream frontier, independent of runtime ownership and capacity writes. */
export const runtimeStateStreamCursors = pgTable("runtime_state_stream_cursors", {
  runtimeId: text("runtime_id")
    .primaryKey()
    .references(() => runtimes.id, { onDelete: "cascade" }),
  epoch: text("epoch"),
  /** Applied high-water: the arrived prefix and every applied ordered fact. */
  sequence: bigint("sequence", { mode: "number" }).notNull().default(0),
  /**
   * High-water of the last accepted ActiveAgents snapshot. Agent facts at or
   * below it are superseded; frames of different tasks arrive out of
   * sequence order, so `sequence` cannot decide that.
   */
  snapshotSequence: bigint("snapshot_sequence", { mode: "number" }).notNull().default(0),
});

export const runtimeSignalReceiptResultEnum = [
  "pending",
  "leased",
  "completed",
  /** Pre-lease migration value; semantically completed and never newly written. */
  "processed",
] as const;
export type RuntimeSignalReceiptResult = (typeof runtimeSignalReceiptResultEnum)[number];

/**
 * Durable receipt identity for runtime envelopes. Runtime stream ordering and
 * receipt idempotency are deliberately independent: stream epoch/sequence
 * decides which ordered state fact wins, while this row prevents a committed
 * envelope from applying transcript, usage, event, or command effects twice.
 */
export const runtimeSignalReceipts = pgTable(
  "runtime_signal_receipts",
  {
    runtimeId: text("runtime_id")
      .notNull()
      .references(() => runtimes.id, { onDelete: "cascade" }),
    signalId: text("signal_id").notNull(),
    signalType: text("signal_type").notNull(),
    /** SHA-256 of the recursively key-sorted, parsed v6 signal payload. */
    payloadHash: text("payload_hash"),
    streamEpoch: text("stream_epoch"),
    stateSequence: bigint("state_sequence", { mode: "number" }),
    executionGeneration: bigint("execution_generation", { mode: "number" }),
    spawnIncarnationId: text("spawn_incarnation_id"),
    turnEpoch: bigint("turn_epoch", { mode: "number" }),
    result: text("result").$type<RuntimeSignalReceiptResult>().notNull().default("pending"),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date", withTimezone: true }),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("runtime_signal_receipts_expiry_idx").on(t.createdAt, t.runtimeId, t.signalId),
    primaryKey({ columns: [t.runtimeId, t.signalId] }),
    index("runtime_signal_receipts_runtime_created_idx").on(
      t.runtimeId,
      t.createdAt.desc(),
      t.signalId.desc(),
    ),
    index("runtime_signal_receipts_completed_retention_idx")
      .on(t.runtimeId, t.createdAt, t.signalId)
      .where(sql`${t.result} IN ('completed', 'processed')`),
    check(
      "runtime_signal_receipts_lease_shape_check",
      sql`(${t.result} = 'leased' AND ${t.leaseToken} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL AND ${t.completedAt} IS NULL) OR (${t.result} = 'pending' AND ${t.leaseToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NULL) OR (${t.result} = 'completed' AND ${t.leaseToken} IS NULL AND ${t.leaseExpiresAt} IS NULL AND ${t.completedAt} IS NOT NULL) OR (${t.result} = 'processed' AND ${t.leaseToken} IS NULL AND ${t.leaseExpiresAt} IS NULL)`,
    ),
  ],
);

/**
 * Exact completed-receipt cardinality used to keep ordinary receipt commits
 * independent of retained history size. New runtimes start at zero; a missing
 * legacy row is seeded from its finished receipts. Thereafter every
 * completion is a point update and cap retention runs only at high-water.
 */
export const runtimeSignalReceiptRetention = pgTable("runtime_signal_receipt_retention", {
  runtimeId: text("runtime_id")
    .primaryKey()
    .references(() => runtimes.id, { onDelete: "cascade" }),
  completedCount: integer("completed_count"),
  updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
});

export const runtimeSignalRejectionCodeEnum = [
  "receipt_identity_conflict",
  "lifecycle_duplicate",
  "invalid_signal",
  "snapshot_task_group_skipped",
  "task_local_processing_failed",
] as const;
export type RuntimeSignalRejectionCode = (typeof runtimeSignalRejectionCodeEnum)[number];

/**
 * Durable evidence of refused runtime signals and partially reconciled snapshots.
 * A permanent ordered refusal is released with `signalReject`. `envelope` is the frame exactly as
 * received, committed before the reject is sent, so it is the lossless record
 * even when the runtime's own quarantine is full. Taskless expiry bounds the ledger.
 */
export const runtimeSignalRejections = pgTable(
  "runtime_signal_rejections",
  {
    runtimeId: text("runtime_id")
      .notNull()
      .references(() => runtimes.id, { onDelete: "cascade" }),
    signalId: text("signal_id").notNull(),
    signalType: text("signal_type").notNull(),
    code: text("code").$type<RuntimeSignalRejectionCode>().notNull(),
    detail: text("detail").notNull(),
    agentId: text("agent_id"),
    outboxOrdinal: bigint("outbox_ordinal", { mode: "number" }),
    payloadHash: text("payload_hash"),
    streamEpoch: text("stream_epoch"),
    stateSequence: bigint("state_sequence", { mode: "number" }),
    envelope: text("envelope").notNull(),
    rejectionCount: integer("rejection_count").notNull().default(1),
    firstRejectedAt: timestamp("first_rejected_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    lastRejectedAt: timestamp("last_rejected_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("runtime_signal_rejections_expiry_idx").on(t.firstRejectedAt, t.runtimeId, t.signalId),
    primaryKey({ columns: [t.runtimeId, t.signalId] }),
    index("runtime_signal_rejections_runtime_last_idx").on(t.runtimeId, t.lastRejectedAt.desc()),
  ],
);

export const agentStateEnum = [
  "idle",
  "working",
  "errored",
  "dreaming",
  /** No live process: runtime disconnected, snapshot missing, or agent exited. */
  "unknown",
] as const;
export type AgentState = (typeof agentStateEnum)[number];

function lifecycleEventTaskIdColumn(): AnyPgColumn<{ tableName: "events" }> {
  return events.lifecycleTaskId;
}

function lifecycleEventAgentIdColumn(): AnyPgColumn<{ tableName: "events" }> {
  return events.lifecycleAgentId;
}

function lifecycleEventIdColumn(): AnyPgColumn<{ tableName: "events" }> {
  return events.id;
}

/** Distinguishes runtime-spawned agents from client-MCP PAT-backed agents. */
export const agentSourceEnum = ["runtime", "client_mcp"] as const;
export type AgentSource = (typeof agentSourceEnum)[number];

/** Immutable, token-free repository identity captured when an agent is born. */
export type AgentExecutionRepo =
  | {
      kind: "git";
      projectId: string;
      repoUrl: string;
      legacyPark?: import("@/server/git/verified-repository-owner").LegacyPark;
      /** Absent on historical snapshots that still require independent ownership proof. */
      effectiveRepoUrl?: string;
      verifiedOwner?: VerifiedRepositoryOwner;
      /**
       * The project's default branch when the agent was born. Not part of the
       * repository identity: readers take the current branch from the project.
       */
      defaultBranch: string;
      gitProvider: GitProvider;
      readOnly: boolean;
    }
  | { kind: "scratch"; projectId: string; readOnly: boolean };

export const agents = pgTable(
  "agents",
  {
    id: serial("id").primaryKey(),
    processUnconfirmedAt: timestamp("process_unconfirmed_at", { mode: "date", withTimezone: true }),
    processUnconfirmedIncarnationId: text("process_unconfirmed_incarnation_id"),
    strandedRepairRetryAttempts: integer("stranded_repair_retry_attempts").notNull().default(0),
    strandedRepairRetryFirstFailedAt: timestamp("stranded_repair_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    strandedRepairRetryNotBefore: timestamp("stranded_repair_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    strandedRepairRetryGaveUpAt: timestamp("stranded_repair_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    strandedRepairRetryLastError: text("stranded_repair_retry_last_error"),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    runtimeId: text("runtime_id").references(() => runtimes.id, {
      onDelete: "set null",
    }),
    roleId: text("role_id")
      .notNull()
      .references(() => roles.id, { onDelete: "restrict" }),
    /** Token-free immutable execution target. Credentials are always read live. */
    executionRepo: jsonb("execution_repo").$type<AgentExecutionRepo>(),
    /** Queryable project identity for invalidation and per-repository cleanup. */
    executionProjectId: text("execution_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    /** CAS generation incremented by every execution-target invalidation/reset. */
    executionGeneration: integer("execution_generation").notNull().default(0),
    /** A validator recycle blocks generation reuse until its fenced stop is acknowledged. */
    validatorRecycleToken: text("validator_recycle_token"),
    validatorRecycleStopConfirmedAt: timestamp("validator_recycle_stop_confirmed_at", {
      mode: "date",
      withTimezone: true,
    }),
    /** Completed-todo count observed when the validator entered its current recycle cycle. */
    recycleCompletedTodoAnchor: integer("recycle_completed_todo_anchor").default(0),
    /** Exact stop receipt that fences a goal-child writer during merge acceptance. */
    goalAcceptanceFreezeToken: text("goal_acceptance_freeze_token"),
    goalAcceptanceFreezeStopConfirmedAt: timestamp("goal_acceptance_freeze_stop_confirmed_at", {
      mode: "date",
      withTimezone: true,
    }),
    state: text("state").$type<AgentState>().notNull(),
    /** Head of this agent's immutable lifecycle chain. Nullable during creation. */
    lastLifecycleEventId: text("last_lifecycle_event_id"),
    projectionUpdatedAt: timestamp("projection_updated_at", {
      mode: "date",
      withTimezone: true,
    }),
    agentConfig: jsonb("agent_config").$type<AgentConfig>().notNull(),
    /**
     * Absolute path of the agent's working tree on its runtime — a git worktree
     * (`<repos>/worktrees/<repo>/<agentId>`) or, for an agent of a REPO-LESS
     * project, its scratch workspace (`<repos>/agents/<agentId>/scratch`).
     * `""` when none is known.
     *
     * A PATH, never a branch name. The runtime's `ActiveAgents` snapshot reports
     * it as such on every reconnect (`AgentRecord.worktree_path`, deliberately
     * NOT `worktree_name`), and `signals.ts` writes that value here unconditionally.
     * The two readers rely on it being a real directory: teardown issues
     * `RemoveWorktree` against it, and `resolveManagerWorktreeForTask` hands it
     * to the `/usage` probe as a cwd — a branch name in this column made both
     * silently do nothing.
     */
    worktreePath: text("worktree_path").notNull(),
    /**
     * The git branch the agent works on, `""` when it has none. Still computed
     * and stored for an agent of a repo-less project (names come from the
     * project branch name template, defaulting to `unc/<slug>-<number>/<wire>`), but
     * INERT there: every reader — push, code-review validation, PR creation —
     * is behind a repo check that a repo-less project fails first.
     */
    branchName: text("branch_name").notNull(),
    /** Per-task human-readable wire name (e.g. "coordinator", "ts", "test_2"). Immutable post-insert. */
    wireName: text("wire_name").notNull(),
    /** Per-role instance counter within a task (1-based). Immutable post-insert. */
    instanceIndex: integer("instance_index").notNull().default(1),
    pid: integer("pid"),
    sessionId: text("session_id"),
    /** True while `sessionId` names a control-plane reservation not yet confirmed by Codex. */
    sessionProvisional: boolean("session_provisional").notNull().default(false),
    /** Runtime-minted identity of the current process/session incarnation. */
    turnIncarnationId: text("turn_incarnation_id"),
    /** Accepted SpawnAgent reservation, valid only for this exact runtime session. */
    runtimeSpawnAcceptedIncarnationId: text("runtime_spawn_accepted_incarnation_id"),
    runtimeSpawnAcceptedConnectionSeq: bigint("runtime_spawn_accepted_connection_seq", {
      mode: "number",
    }),
    /** Terminal/reset evidence prevents a delayed spawn ACK from reopening an ended reservation. */
    runtimeSpawnTerminalIncarnationId: text("runtime_spawn_terminal_incarnation_id"),
    /** Monotonic main-turn generation used to fence automatic interrupts. */
    turnEpoch: bigint("turn_epoch", { mode: "number" }).notNull().default(0),
    /** Latest state observed directly from the current runtime incarnation. */
    runtimeObservedState: text("runtime_observed_state").$type<AgentState>(),
    /** Continuous authoritative idle interval for the current process and turn. */
    runtimeIdleSince: timestamp("runtime_idle_since", { mode: "date", withTimezone: true }),
    idleRestInputGraceUntil: timestamp("idle_rest_input_grace_until", {
      mode: "date",
      withTimezone: true,
    }),
    runtimeStreamEpoch: text("runtime_stream_epoch"),
    runtimeStreamSequence: bigint("runtime_stream_sequence", { mode: "number" }),
    runtimeObservedAt: timestamp("runtime_observed_at", { mode: "date", withTimezone: true }),
    runtimeObservedSpawnIncarnationId: text("runtime_observed_spawn_incarnation_id"),
    /** Runtime turn epoch when the observation carried one. Snapshots may omit it. */
    runtimeObservedTurnEpoch: bigint("runtime_observed_turn_epoch", { mode: "number" }),
    /** Exact initial prompt reused for every resume of the same provider session. */
    promptSnapshot: text("prompt_snapshot"),
    /** Audience/config identity used to select the immutable prompt snapshot. */
    promptSnapshotFingerprint: jsonb(
      "prompt_snapshot_fingerprint",
    ).$type<AgentPromptSnapshotFingerprint>(),
    shutdownRequestedAt: timestamp("shutdown_requested_at", { mode: "date", withTimezone: true }),
    /** Failed fork attempt awaiting immediate runtime/worktree cleanup. */
    forkCleanupAttemptId: text("fork_cleanup_attempt_id"),
    dreamingRequestedAt: timestamp("dreaming_requested_at", { mode: "date", withTimezone: true }),
    /**
     * Set at the intentional-stop sites (`task.stopAgent` → "user_stop",
     * `task.archiveFailure` → "archive_failure") in the same transaction as
     * the durable stop intent, before runtime dispatch. Cleared at every unknown→live resurrection site. Distinguishes a
     * deliberately-stopped agent from one interrupted by a runtime
     * crash/redeploy: `resumeInterruptedAgents` only auto-resumes agents whose
     * `intentionalStopAt` is NULL. `stopReason` records why (for observability).
     */
    intentionalStopAt: timestamp("intentional_stop_at", { mode: "date", withTimezone: true }),
    stopReason: text("stop_reason"),
    /**
     * Queue marker for sequential worker dreaming. Set when `stop_agent` is
     * called on a worker while another agent in the task is already dreaming;
     * the worker waits here until the in-flight dream finishes, then
     * `dispatchNextWorkerDream` promotes it (clears this, sets the dreaming
     * markers, sends the memory-review prompt). Null once dispatched.
     */
    dreamingQueuedAt: timestamp("dreaming_queued_at", { mode: "date", withTimezone: true }),
    /**
     * When this agent last spent a memory-review attempt. Runtime Idle completion
     * and the dormancy timeout stamp this marker; requests and send failures do not.
     *
     * Coordinator review and Result assessment safety use a non-null stamp to
     * recognize a spent review. Dormancy shares that rule for regular
     * non-conversation coordinators. Workers and conversation coordinators owe
     * another dream when the stamp predates `tasks.dormancyStartedAt`.
     * Validators never owe a dream. The marker is never cleared.
     */
    lastDreamCompletedAt: timestamp("last_dream_completed_at", {
      mode: "date",
      withTimezone: true,
    }),
    restartAttempts: integer("restart_attempts").notNull().default(0),
    autoStartCount: integer("auto_start_count").notNull().default(0),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Tracks whether this agent row is owned by the runtime or a client-MCP PAT. */
    source: text("source").$type<AgentSource>().notNull().default("runtime"),
    /**
     * Loop circuit-breaker counter for system-fired SystemInputs.
     * Increments only for kinds in `COUNTED_SYSTEM_INPUT_KINDS`
     * (incomplete_todos_nudge, pre_plan_changes_nudge, worker_*).
     * Resets to 0 on user actions (chat, plan approve/reject, etc.).
     * At threshold the agent is moved to `errored` with `errorType = "nudge_loop"`.
     */
    systemInputCount: integer("system_input_count").notNull().default(0),
    /**
     * Reason recorded when the control plane transitions the agent to `errored`.
     * Currently used for `"nudge_loop"`. Cleared on transitions out of errored.
     * Runtime-emitted errored signals carry their errorType in the event payload
     * (not on the row) — this column is for control-plane-initiated transitions.
     *
     * This column holds ONLY the two control-plane markers, `nudge_loop` and
     * `execution_repo_invalidated`, which about 25 sites and two partial indexes
     * read as durable fences. The classified PROVIDER kind lives in
     * `last_error_kind`; the two vocabularies are kept apart because they have
     * different lifetimes and different readers.
     */
    errorType: text("error_type"),
    errorCoordinatorNotifiedAt: timestamp("error_coordinator_notified_at", {
      mode: "date",
      withTimezone: true,
    }),
    /**
     * When the control plane may next try to revive this agent, or null when
     * nothing is armed.
     *
     * Two policies write it. A runtime-reported `quota_exceeded` stores the
     * provider's own reset instant (`retry_reason = 'quota_exceeded'`); a
     * retryable provider failure stores `now + backoff` under its own reason.
     * The scheduler's retry-resume pass selects on it, and the
     * `AgentStateChanged→idle` handler uses it to suppress the state-overwrite
     * and `incomplete_todos_nudge` while the runtime sits at an idle prompt
     * waiting out the window. Cleared when the agent legitimately transitions
     * back to `working` or is respawned.
     *
     * Readers that mean specifically "quota-parked" must use
     * `isQuotaBlockingNowSql` / `hasQuotaMarkerSql` (`server/db/agent-retry.ts`)
     * rather than testing this column alone — otherwise a thirty-second
     * overload backoff is misclassified as a quota park.
     */
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    /**
     * Which policy armed `retry_not_before`. Set and cleared with it, always.
     *
     * NULL on a row that armed before this column existed. Every quota-meaning
     * predicate treats NULL as quota for exactly that reason; the arms are
     * self-healing because every writer since has stamped a reason.
     */
    retryReason: text("retry_reason").$type<AgentRetryReason>(),
    /**
     * The classified kind of the most recent runtime-reported error — the
     * closed vocabulary in `lib/agent-error-kind.ts`, normalized on ingestion so
     * an unrecognized wire token lands as `unknown` rather than as itself.
     *
     * Unlike `error_type` this IS written from a runtime signal. It is the
     * column, not the event feed, that server-side recovery reads.
     */
    lastErrorKind: text("last_error_kind").$type<AgentErrorKind>(),
    /**
     * The provider's own discriminant for that error, verbatim — codex's
     * `codexErrorInfo`, an HTTP status, opencode's `error.name`. Capped at 64
     * code points. It never reaches a customer-facing surface. The one branch
     * on it is the coordinator no-recovery settle window
     * (`engine/coordinator-exhaustion.ts`), which waits out the runtime's own
     * provisional codes before failing the task.
     */
    lastErrorProviderCode: text("last_error_provider_code"),
    /**
     * Human-readable provider detail for that error, capped at 400 code points.
     * Diagnostic only, and deliberately never rendered into a Slack channel —
     * see the fixed public copy in `integrations/outbound/agent-attention.ts`.
     */
    lastErrorMessage: text("last_error_message"),
    /**
     * When the current error occurrence began: set when the row enters
     * `errored`, or when the reported `(last_error_kind,
     * last_error_provider_code)` changes; carried by an identical replay.
     * Cleared only by positive recovery evidence (working/idle projections, a
     * present non-errored reconnect snapshot, Manual Start, the writers that
     * clear `last_error_kind`). Exits and absent reconnects keep it, so a
     * coordinator error that outlived its process still closes its task.
     * Identifies the occurrence a `coordinator_exhaustion_failure`
     * `no_recovery` effect was armed for.
     */
    lastErrorAt: timestamp("last_error_at", { mode: "date", withTimezone: true }),
    /**
     * Denormalized token usage snapshot. `main` is overwritten on each
     * `TokenUsage` runtime signal (cumulative snapshot including subagents).
     * `subagent` is accumulated on each `SubagentMessage` signal that carries
     * tokenUsage. NULL until the first signal of either kind arrives.
     * Used by analytics and task sidebar instead of querying the events table.
     */
    tokenUsage: jsonb("token_usage").$type<AgentTokenUsageJson>(),
    resourceUsage: jsonb("resource_usage").$type<AgentResourceUsage>(),
    /**
     * Set when the agent transitions to a terminal/non-live state
     * (`unknown`, `errored`); cleared when it transitions back to a live
     * state (`working`, `idle`, `dreaming`) via a respawn. Useful for
     * agent-level "stopped at" timelines independent of task lifecycle.
     */
    stoppedAt: timestamp("stopped_at", { mode: "date", withTimezone: true }),
    /**
     * Wall-clock time the agent's runtime process last started, stamped on the
     * `AgentSpawned` signal. Used to define a short resume warm-up grace window:
     * a `quota_exceeded` error arriving within that window is treated as a stale
     * replay of the pre-restart quota line (the resumed CLI repaints the old
     * transcript) and suppressed, rather than flapping the row errored↔working.
     */
    lastSpawnAt: timestamp("last_spawn_at", { mode: "date", withTimezone: true }),
    /**
     * Wall-clock time the CURRENT `sessionId` began, stamped by the
     * `SessionStarted` signal handler only when the reported session id differs
     * from the stored one (or when this column is still null). A `--resume`
     * spawn reattaches to the same session and reports the same id, so the
     * anchor survives it — which is the whole point: `lastSpawnAt` moves on
     * every process start and therefore cannot say how much work a context has
     * absorbed. `maybeRecycleValidator` counts a validator's completed todos
     * from here.
     */
    sessionStartedAt: timestamp("session_started_at", { mode: "date", withTimezone: true }),
    /**
     * When this agent's worktree was last cleaned by the project's
     * `cleanupCommand` (`engine/workspace-clean.ts`). Non-null means the tree
     * has already been reduced for this spawn: every path skips it, so the
     * 6-hourly sweeper cannot re-run an arbitrary user command on the same
     * directory forever. Cleared at every unknown→live resurrection site
     * through {@link CLEARED_INTENTIONAL_STOP}, because the agent that came
     * back rebuilds what was deleted.
     */
    workspaceCleanedAt: timestamp("workspace_cleaned_at", { mode: "date", withTimezone: true }),
    /**
     * Claim held while a `CleanWorktree` is in flight. Closure, the prompt stop
     * paths and the sweeper all race the same workspace; the claim is what makes
     * exactly one of them send the command. Settlement is fenced on this id AND
     * the owner identity (runtime, path, generation, incarnation), so a late ack
     * cannot stamp a resurrected agent or a workspace that has moved.
     *
     * A claim older than {@link WORKSPACE_CLEAN_CLAIM_TTL_MS} is reclaimable —
     * a crash between claim and settlement must not wedge a tree forever.
     */
    workspaceCleanClaimId: text("workspace_clean_claim_id"),
    workspaceCleanClaimedAt: timestamp("workspace_clean_claimed_at", {
      mode: "date",
      withTimezone: true,
    }),
    /**
     * Correlation identity of the current or most recently stopped runtime-owned
     * dev server. Stopped/failed signals retain it as a tombstone so an MCP
     * phase-2 check can detect a replacement that also stopped.
     */
    devServerId: text("dev_server_id"),
    /**
     * URL of the dev server currently running for this agent, set when
     * `DevServerStarted` is received and cleared on `DevServerStopped` or
     * `StopDevServer`. Null when no dev server is running.
     */
    devServerUrl: text("dev_server_url"),
    /**
     * When this agent passed the one-time first-`save_memory` reflection gate.
     * Claimed atomically (`WHERE … IS NULL RETURNING`) so every replica sees
     * the same answer; null until the first gated save.
     */
    memorySaveReflectedAt: timestamp("memory_save_reflected_at", {
      mode: "date",
      withTimezone: true,
    }),
    /**
     * Active Playwright browser sessions on this agent's runtime. Updated on
     * `PlaywrightSessionsChanged` runtime signals (empty array = no active
     * sessions). Null until the first signal arrives.
     */
    playwrightSessions: jsonb("playwright_sessions").$type<PlaywrightSession[]>(),
    /**
     * Accumulated wall-clock time (ms) the agent has spent in the running
     * (`working`) state across completed running intervals. Kept in sync with
     * `state` via the lifecycle helper spread convention —
     * spread `runningTimeFor(state)` alongside `stoppedAtFor(state)` at every
     * state mutation. The currently-open interval (if any) is NOT included
     * here; add `now - runningSince` to get the live total.
     */
    runningMs: bigint("running_ms", { mode: "number" }).notNull().default(0),
    /**
     * Timestamp the agent last entered the `working` state; NULL whenever it is
     * not currently running. Lets surfaces compute the live ongoing running
     * interval (`now - runningSince`) on top of `runningMs`.
     */
    runningSince: timestamp("running_since", { mode: "date", withTimezone: true }),
    /**
     * Latest branch-status snapshot reported by the runtime via the
     * `BranchStatus` signal. Updated in-place (no history). Null until the
     * first signal arrives (or when the coordinator has no remote ref yet).
     */
    branchStatus: jsonb("branch_status").$type<{ ahead: number; behind: number; base: string }>(),
    /**
     * Set when this agent is stamped `unknown` while its live state was
     * `working` (runtime disconnect / crash) — captures "was mid-task" before
     * the overwrite. Cleared when the agent reconciles back to a live state on
     * a transient reconnect (never truly interrupted) or on respawn (the flag
     * has been consumed). Read by `resumeInterruptedAgents` to decide whether
     * to enqueue a `resume_continue_nudge` PTY input after auto-resume.
     */
    resumeNudgePending: boolean("resume_nudge_pending").notNull().default(false),
    /**
     * Worktree HEAD at which the commit-claim gate
     * (`mcp/commit-claim-gate.ts`) last bounced a done-claim from this agent —
     * Result submission, or a todo completion carrying a `commit_sha`, that the
     * live worktree contradicted. One bounce is spent per HEAD: while this
     * equals the current HEAD the agent is not nudged again (the repeat call
     * goes through), and a new commit re-arms the check. NULL until the first
     * bounce.
     */
    commitClaimNudgeSha: text("commit_claim_nudge_sha"),
    /**
     * Observed Idle (`idleKey`: execution generation, spawn incarnation, turn
     * epoch) whose incomplete-todos reminder decision is settled — queued, or
     * finally held by the loop breaker/phase/closed task. Written in the same
     * transaction as the counter charge and the reminder row
     * (`engine/incomplete-todos-nudge.ts`). An idle agent with open todos whose
     * observed Idle differs is picked up by the stranded-idle-todos scan.
     */
    idleTodosNudgeKey: text("idle_todos_nudge_key"),
    strandedRepairAt: timestamp("stranded_repair_at", {
      mode: "date",
      withTimezone: true,
    }).defaultNow(),
    strandedRepairClaimToken: text("stranded_repair_claim_token"),
    strandedRepairClaimUntil: timestamp("stranded_repair_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (t) => [
    index("agents_stranded_repair_at_idx")
      .on(effectiveDueAtSql(t.strandedRepairAt, t.strandedRepairRetryNotBefore), t.id)
      .where(
        sql`${t.strandedRepairAt} IS NOT NULL AND ${t.strandedRepairClaimToken} IS NULL AND ${t.strandedRepairRetryGaveUpAt} IS NULL`,
      ),
    index("agents_stranded_repair_claim_idx")
      .on(t.strandedRepairClaimUntil)
      .where(sql`${t.strandedRepairClaimUntil} IS NOT NULL`),

    index("agents_task_id_idx").on(t.taskId),
    // `id` is non-null; this null ordering gives the DESC/NULLS LAST anchor a
    // task-scoped backward path that the primary-key index cannot substitute.
    index("agents_task_id_order_idx").on(t.taskId, t.id.asc().nullsFirst()),
    index("agents_task_live_idx")
      .on(t.taskId, t.id)
      .where(sql`${t.pid} IS NOT NULL OR ${t.state} NOT IN ('unknown', 'errored')`),
    index("agents_task_errored_without_retry_idx")
      .on(t.taskId, t.id)
      .where(sql`${t.state} = 'errored' AND ${t.retryNotBefore} IS NULL`),
    index("agents_task_quota_blocked_idx")
      .on(t.taskId, t.retryNotBefore, t.id)
      .where(
        sql`${t.retryNotBefore} IS NOT NULL AND (${t.retryReason} = 'quota_exceeded' OR ${t.retryReason} IS NULL)`,
      ),
    index("agents_runtime_process_capacity_idx")
      .on(t.runtimeId, t.id)
      .where(sql`${t.pid} IS NOT NULL`),
    index("agents_process_unconfirmed_runtime_idx")
      .on(t.runtimeId)
      .where(sql`${t.processUnconfirmedAt} IS NOT NULL`),
    index("agents_runtime_id_idx").on(t.runtimeId, t.id),
    index("agents_runtime_coordinator_idx")
      .on(t.runtimeId, t.taskId)
      .where(sql`${t.wireName} = 'coordinator'`),
    index("agents_runtime_idle_coordinator_idx").on(t.runtimeId, t.taskId)
      .where(sql`${t.wireName} = 'coordinator' AND ${t.dreamingRequestedAt} IS NULL
        AND ${t.state} IN ('idle', 'unknown')`),
    index("agents_task_long_idle_worker_idx").on(t.taskId).where(sql`${t.wireName} <> 'coordinator'
        AND (${t.state} = 'idle' OR (${t.state} = 'unknown' AND ${t.pid} IS NULL AND ${t.stopReason} = 'idle_ttl'))
        AND ${t.shutdownRequestedAt} IS NULL AND ${t.dreamingRequestedAt} IS NULL AND ${t.dreamingQueuedAt} IS NULL`),
    index("agents_runtime_abandoned_dream_idx")
      .on(t.runtimeId, t.id)
      .where(
        sql`${t.dreamingRequestedAt} IS NOT NULL AND ${t.state} = 'idle' AND ${t.pid} IS NOT NULL`,
      ),
    index("agents_runtime_idle_grace_idx").on(t.runtimeId, t.idleRestInputGraceUntil)
      .where(sql`${t.state} = 'idle' AND ${t.pid} IS NOT NULL AND ${t.runtimeObservedState} = 'idle'
        AND ${t.intentionalStopAt} IS NULL AND ${t.dreamingRequestedAt} IS NULL AND ${t.shutdownRequestedAt} IS NULL
        AND ${t.idleRestInputGraceUntil} IS NOT NULL`),
    index("agents_runtime_stranded_idle_obs_idx").on(t.runtimeId, t.runtimeObservedAt)
      .where(sql`${t.runtimeObservedAt} IS NOT NULL AND ${t.retryNotBefore} IS NULL
        AND ${t.state} IN ('idle', 'unknown')`),
    index("agents_runtime_stranded_stop_idx").on(
      t.runtimeId,
      t.intentionalStopAt,
      t.validatorRecycleStopConfirmedAt,
    ).where(sql`${t.pid} IS NULL AND ${t.state} NOT IN ('unknown', 'errored')
        AND (${t.intentionalStopAt} IS NOT NULL OR ${t.validatorRecycleStopConfirmedAt} IS NOT NULL)`),
    index("agents_runtime_idle_park_idx").on(t.runtimeId, t.runtimeIdleSince)
      .where(sql`${t.state} = 'idle' AND ${t.pid} IS NOT NULL AND ${t.runtimeObservedState} = 'idle'
        AND ${t.intentionalStopAt} IS NULL AND ${t.dreamingRequestedAt} IS NULL AND ${t.shutdownRequestedAt} IS NULL`),
    index("agents_runtime_retry_armed_idx")
      .on(t.runtimeId, t.retryNotBefore)
      .where(sql`${t.retryNotBefore} IS NOT NULL`),
    index("agents_scheduler_retry_resume_candidates_idx")
      .on(t.id)
      .where(sql`${t.state} = 'errored' AND ${t.retryNotBefore} IS NOT NULL`),
    // Predicate must stay identical to the scheduler's retry-resume candidate
    // scan, or both of its keyset UNION arms fall back to a table scan.
    index("agents_scheduler_retry_resume_candidates_v2_idx")
      .on(t.id)
      .where(sql`${t.state} IN ('errored', 'unknown') AND ${t.retryNotBefore} IS NOT NULL`),
    index("agents_idle_process_rest_candidates_idx")
      .on(t.runtimeIdleSince, t.id)
      .where(
        sql`${t.state} = 'idle' AND ${t.pid} IS NOT NULL AND ${t.runtimeIdleSince} IS NOT NULL`,
      ),
    index("agents_runtime_live_capacity_idx")
      .on(
        t.runtimeId,
        t.id,
        t.taskId,
        t.executionGeneration,
        t.turnIncarnationId,
        t.pid,
        t.processUnconfirmedAt,
      )
      .where(sql`${t.state} IN ('idle', 'working', 'dreaming')`),
    // Reported processes whose row is still unknown: capacity occupancy and
    // ActiveAgents absence discovery.
    index("agents_runtime_unconfirmed_process_idx")
      .on(t.runtimeId, t.id)
      .where(sql`${t.pid} IS NOT NULL AND ${t.state} = 'unknown'`),
    index("agents_runtime_validator_recycle_pending_idx")
      .on(t.runtimeId, t.id)
      .where(
        sql`${t.validatorRecycleToken} IS NOT NULL AND ${t.validatorRecycleStopConfirmedAt} IS NULL`,
      ),
    // Reconnect recovery walks only resumable unknown owners in deterministic
    // id order. Deliberately-stopped/sessionless history never enters this
    // index, so LIMIT(capacity) does not degrade into a runtime-history scan.
    index("agents_runtime_auto_resume_idx").on(t.runtimeId, t.id).where(sql`${t.state} = 'unknown'
        AND ${t.sessionId} IS NOT NULL
        AND ${t.intentionalStopAt} IS NULL
        AND ${t.stopReason} IS NULL
        AND ${t.shutdownRequestedAt} IS NULL
        AND ${t.dreamingRequestedAt} IS NULL
        AND NOT (${t.validatorRecycleStopConfirmedAt} IS NOT NULL
          AND (${t.lastSpawnAt} IS NULL OR ${t.lastSpawnAt} <= ${t.validatorRecycleStopConfirmedAt}))
        AND ${t.errorType} IS DISTINCT FROM 'nudge_loop'
        AND ${t.errorType} IS DISTINCT FROM 'execution_repo_invalidated'`),
    // ActiveAgents must clean abandoned fork attempts even when their process
    // is already unknown, without loading every unknown agent on the runtime.
    index("agents_runtime_fork_cleanup_idx")
      .on(t.runtimeId, t.id)
      .where(sql`${t.forkCleanupAttemptId} IS NOT NULL`),
    // Security teardown retries are exceptional owners, not a reason to scan
    // every absent historical owner during ActiveAgents reconciliation.
    index("agents_runtime_execution_invalidated_idx")
      .on(t.runtimeId, t.id)
      .where(sql`${t.errorType} = 'execution_repo_invalidated'`),
    index("agents_execution_project_id_idx").on(t.executionProjectId),
    unique("agents_task_id_uidx").on(t.taskId, t.id),
    uniqueIndex("agents_task_wire_name_unique").on(t.taskId, t.wireName),
    check("agents_running_ms_nonnegative", sql`${t.runningMs} >= 0`),
    check("agents_turn_epoch_check", sql`${t.turnEpoch} >= 0`),
    check(
      "agents_prompt_snapshot_pair_check",
      sql`(${t.promptSnapshot} IS NULL) = (${t.promptSnapshotFingerprint} IS NULL)`,
    ),
    check(
      "agents_session_provisional_requires_session_check",
      sql`NOT ${t.sessionProvisional} OR ${t.sessionId} IS NOT NULL`,
    ),
    foreignKey({
      columns: [t.taskId, t.id, t.lastLifecycleEventId],
      foreignColumns: [
        lifecycleEventTaskIdColumn(),
        lifecycleEventAgentIdColumn(),
        lifecycleEventIdColumn(),
      ],
      name: "agents_last_lifecycle_event_fkey",
    }).onDelete("no action"),
  ],
);

export const pollGuardrailWaitingReasonEnum = [
  "question",
  "blocker",
  "plan_approval",
  "validation_gate",
  "pending_input",
] as const;
export type PollGuardrailWaitingReason = (typeof pollGuardrailWaitingReasonEnum)[number];

export const pollGuardrailEndReasonEnum = [
  "productive_call",
  "window_expired",
  "identity_changed",
  "turn_changed",
  "gate_resolved",
  "pending_input",
  "agent_stopped",
  "settings_changed",
  "nudge_only",
  "interrupt_terminal",
  "task_ended",
  "reset",
] as const;
export type PollGuardrailEndReason = (typeof pollGuardrailEndReasonEnum)[number];

/** Durable, one-nudge/one-interrupt polling-loop episode for one agent. */
export const pollGuardrailEpisodes = pgTable(
  "poll_guardrail_episodes",
  {
    id: text("id").primaryKey(),
    retentionRetryAttempts: integer("retention_retry_attempts").notNull().default(0),
    retentionRetryFirstFailedAt: timestamp("retention_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    retentionRetryNotBefore: timestamp("retention_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    retentionRetryGaveUpAt: timestamp("retention_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    retentionRetryLastError: text("retention_retry_last_error"),
    taskId: text("task_id").notNull(),
    agentId: integer("agent_id").notNull(),
    audience: text("audience")
      .$type<"manager" | "coordinator" | "worker" | "validator" | "goalie" | "collab">()
      .notNull(),
    waitingReason: text("waiting_reason").$type<PollGuardrailWaitingReason>(),
    sessionId: text("session_id"),
    turnIncarnationId: text("turn_incarnation_id").notNull(),
    turnEpoch: bigint("turn_epoch", { mode: "number" }).notNull(),
    settingsSnapshot: jsonb("settings_snapshot").$type<PollGuardrailSettings>().notNull(),
    firstPollAt: timestamp("first_poll_at", { mode: "date", withTimezone: true }).notNull(),
    lastPollAt: timestamp("last_poll_at", { mode: "date", withTimezone: true }).notNull(),
    consecutivePolls: integer("consecutive_polls").notNull(),
    actions: jsonb("actions")
      .$type<PollEpisodeActions>()
      .notNull()
      .default(sql`'{}'::jsonb`),
    interruptDueAt: timestamp("interrupt_due_at", { mode: "date", withTimezone: true }),
    endedAt: timestamp("ended_at", { mode: "date", withTimezone: true }),
    endReason: text("end_reason").$type<PollGuardrailEndReason>(),
    retentionDueAt: timestamp("retention_due_at", { mode: "date", withTimezone: true }),
    retentionClaimToken: text("retention_claim_token"),
    retentionClaimUntil: timestamp("retention_claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("poll_guardrail_episodes_task_agent_fk_idx").on(t.taskId, t.agentId),
    index("poll_guardrail_episodes_retention_due_at_idx")
      .on(effectiveDueAtSql(t.retentionDueAt, t.retentionRetryNotBefore), t.id)
      .where(
        sql`${t.retentionDueAt} IS NOT NULL AND ${t.retentionClaimToken} IS NULL AND ${t.retentionRetryGaveUpAt} IS NULL`,
      ),
    index("poll_guardrail_episodes_retention_claim_idx")
      .on(t.retentionClaimUntil)
      .where(sql`${t.retentionClaimUntil} IS NOT NULL`),

    foreignKey({
      columns: [t.taskId, t.agentId],
      foreignColumns: [agents.taskId, agents.id],
      name: "poll_guardrail_episodes_task_agent_fkey",
    }).onDelete("cascade"),
    uniqueIndex("poll_guardrail_episodes_active_agent_uidx")
      .on(t.agentId)
      .where(sql`${t.endedAt} IS NULL`),
    index("poll_guardrail_episodes_due_idx")
      .on(t.interruptDueAt)
      .where(sql`${t.endedAt} IS NULL AND ${t.interruptDueAt} IS NOT NULL`),
    index("poll_guardrail_episodes_task_audit_idx").on(t.taskId, t.firstPollAt.desc()),
    index("poll_guardrail_episodes_resolved_age_idx")
      .on(t.endedAt)
      .where(sql`${t.endedAt} IS NOT NULL`),
    index("poll_guardrail_episodes_resolved_agent_rank_idx")
      .on(t.agentId, t.endedAt.desc())
      .where(sql`${t.endedAt} IS NOT NULL`),
    check(
      "poll_guardrail_episodes_audience_check",
      sql`${t.audience} IN ('manager','coordinator','worker','validator','goalie','collab')`,
    ),
    check(
      "poll_guardrail_episodes_waiting_reason_check",
      sql`${t.waitingReason} IS NULL OR ${t.waitingReason} IN ('question','blocker','plan_approval','validation_gate','pending_input')`,
    ),
    check("poll_guardrail_episodes_turn_epoch_check", sql`${t.turnEpoch} >= 0`),
    check("poll_guardrail_episodes_poll_count_check", sql`${t.consecutivePolls} >= 1`),
    check("poll_guardrail_episodes_poll_time_check", sql`${t.lastPollAt} >= ${t.firstPollAt}`),
    check(
      "poll_guardrail_episodes_end_check",
      sql`(${t.endedAt} IS NULL AND ${t.endReason} IS NULL)
        OR (${t.endedAt} IS NOT NULL AND ${t.endReason} IN ('productive_call','window_expired','identity_changed','turn_changed','gate_resolved','pending_input','agent_stopped','settings_changed','nudge_only','interrupt_terminal','task_ended','reset'))`,
    ),
    check(
      "poll_guardrail_episodes_settings_check",
      sql`jsonb_typeof(${t.settingsSnapshot}) = 'object'
        AND ${t.settingsSnapshot} ?& ARRAY['version','revision','mode','audienceMask','windowMs','nudgeThreshold','interruptThreshold','interruptDelayMs']
        AND (${t.settingsSnapshot} - 'version' - 'revision' - 'mode' - 'audienceMask' - 'windowMs' - 'nudgeThreshold' - 'interruptThreshold' - 'interruptDelayMs') = '{}'::jsonb
        AND jsonb_typeof(${t.settingsSnapshot} -> 'version') = 'number'
        AND jsonb_typeof(${t.settingsSnapshot} -> 'revision') = 'number'
        AND jsonb_typeof(${t.settingsSnapshot} -> 'mode') = 'string'
        AND jsonb_typeof(${t.settingsSnapshot} -> 'audienceMask') = 'number'
        AND jsonb_typeof(${t.settingsSnapshot} -> 'windowMs') = 'number'
        AND jsonb_typeof(${t.settingsSnapshot} -> 'nudgeThreshold') = 'number'
        AND jsonb_typeof(${t.settingsSnapshot} -> 'interruptThreshold') = 'number'
        AND jsonb_typeof(${t.settingsSnapshot} -> 'interruptDelayMs') = 'number'
        AND (${t.settingsSnapshot} ->> 'version') ~ '^[0-9]+$'
        AND (${t.settingsSnapshot} ->> 'revision') ~ '^[0-9]+$'
        AND (${t.settingsSnapshot} ->> 'audienceMask') ~ '^[0-9]+$'
        AND (${t.settingsSnapshot} ->> 'windowMs') ~ '^[0-9]+$'
        AND (${t.settingsSnapshot} ->> 'nudgeThreshold') ~ '^[0-9]+$'
        AND (${t.settingsSnapshot} ->> 'interruptThreshold') ~ '^[0-9]+$'
        AND (${t.settingsSnapshot} ->> 'interruptDelayMs') ~ '^[0-9]+$'
        AND (${t.settingsSnapshot} ->> 'version')::integer = 1
        AND (${t.settingsSnapshot} ->> 'revision')::bigint BETWEEN 0 AND 2147483647
        AND ${t.settingsSnapshot} ->> 'mode' IN ('off','nudge','nudge_then_interrupt')
        AND (${t.settingsSnapshot} ->> 'audienceMask')::integer BETWEEN 0 AND 63
        AND (${t.settingsSnapshot} ->> 'mode' = 'off' OR (${t.settingsSnapshot} ->> 'audienceMask')::integer <> 0)
        AND (${t.settingsSnapshot} ->> 'windowMs')::integer BETWEEN 10000 AND 300000
        AND (${t.settingsSnapshot} ->> 'nudgeThreshold')::integer BETWEEN 3 AND 20
        AND (${t.settingsSnapshot} ->> 'interruptThreshold')::integer BETWEEN 4 AND 30
        AND (${t.settingsSnapshot} ->> 'interruptThreshold')::integer >= (${t.settingsSnapshot} ->> 'nudgeThreshold')::integer + 1
        AND (${t.settingsSnapshot} ->> 'interruptDelayMs')::integer BETWEEN 100 AND 5000
        AND (${t.settingsSnapshot} ->> 'interruptDelayMs')::integer < (${t.settingsSnapshot} ->> 'windowMs')::integer`,
    ),
    check(
      "poll_guardrail_episodes_actions_check",
      sql`jsonb_typeof(${t.actions}) = 'object'
        AND (${t.actions} - 'nudge' - 'interrupt') = '{}'::jsonb
        AND octet_length(${t.actions}::text) <= 16384
        AND (${t.actions} -> 'nudge' IS NULL OR (
          jsonb_typeof(${t.actions} -> 'nudge') = 'object'
          AND ${t.actions} #>> '{nudge,version}' = '1'
          AND ${t.actions} #>> '{nudge,status}' = 'returned'
          AND ${t.actions} #>> '{nudge,outcome}' = 'mcp_error_returned'
        ))
        AND (${t.actions} -> 'interrupt' IS NULL OR (
          jsonb_typeof(${t.actions} -> 'interrupt') = 'object'
          AND ${t.actions} #>> '{interrupt,version}' = '1'
          AND ${t.actions} #>> '{interrupt,status}' IN ('pending','claimed','dispatching','applied','skipped','failed','unconfirmed')
        ))
        AND (
          (${t.actions} -> 'interrupt' IS NULL AND ${t.interruptDueAt} IS NULL)
          OR (${t.actions} #>> '{interrupt,status}' IN ('pending','claimed','dispatching') AND ${t.interruptDueAt} IS NOT NULL)
          OR (${t.actions} #>> '{interrupt,status}' IN ('applied','skipped','failed','unconfirmed') AND ${t.interruptDueAt} IS NULL)
        )`,
    ),
  ],
);

export const externalIdentityProvenanceEnum = [
  "email_auto_match",
  "self_serve_claim",
  "admin_mapping",
] as const;
export type ExternalIdentityProvenance = (typeof externalIdentityProvenanceEnum)[number];

export const externalIdentities = pgTable(
  "external_identities",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    provider: text("provider").$type<ExternalProvider>().notNull(),
    /**
     * The workspace the external id belongs to (Slack `team_id`).
     *
     * Part of the key, not decoration: **a provider user id is only unique
     * WITHIN a workspace.** An account with two bound workspaces — routine on
     * Grid — would otherwise resolve a lookup in workspace B to a binding
     * minted for a different human in workspace A. Same class of defect as
     * resolving a non-unique handle with `limit(1)`: an identity looked up with
     * too little scope returns *a* row instead of *the* row.
     */
    externalWorkspaceId: text("external_workspace_id").notNull(),
    externalUserId: text("external_user_id").notNull(),
    userId: text("user_id").notNull(),
    provenance: text("provenance").$type<ExternalIdentityProvenance>().notNull(),
    mappedByUserId: text("mapped_by_user_id").references(() => users.id, { onDelete: "set null" }),
    /**
     * Set when THIS binding is what created the account membership — i.e. a
     * self-serve claim by someone who had no unc account (or no membership of
     * this account) before.
     *
     * Live-state marker, not the durable audit record: the row CASCADE-dies
     * with the `members` row it refers to (`external_identities_account_member_fkey`),
     * so offboarding erases it. The durable trail is the structured log line
     * emitted at grant time in `integrations/slack/claim.ts`.
     */
    membershipGrantedAt: timestamp("membership_granted_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // Both uniques are scoped BY WORKSPACE. Dropping the workspace from either
    // one breaks the moment an account binds a second workspace.
    uniqueIndex("external_identities_account_workspace_user_uidx").on(
      t.accountId,
      t.provider,
      t.externalWorkspaceId,
      t.externalUserId,
    ),
    // One external identity per unc user PER WORKSPACE. Without the per-user
    // half a user accumulates several ids in one workspace — via two claims
    // redeemed under one session, or an admin mapping laid on top of a claim —
    // and the outbound side has no defensible answer to "which DM do we open?".
    // Without the workspace in the key, the same person can never bind in the
    // SECOND workspace: they are DM'd a claim every 24h and every click fails
    // `already_bound`. Both violations are translated to domain errors by
    // `redeemClaim` / `mapIdentityByAdmin` rather than surfacing as raw 23505.
    uniqueIndex("external_identities_account_workspace_unc_user_uidx").on(
      t.accountId,
      t.provider,
      t.externalWorkspaceId,
      t.userId,
    ),
    index("external_identities_account_user_id_idx").on(t.accountId, t.userId),
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [members.organizationId, members.userId],
      name: "external_identities_account_member_fkey",
    }).onDelete("cascade"),
  ],
);

/**
 * Pending identity claims — the deep link DM'd automatically to an unmapped
 * Slack user or explicitly sent/rotated by an account admin.
 *
 * Security shape, all of it load-bearing:
 * - `tokenHash` is a sha256 of a 32-byte random token (same posture as
 *   user API tokens). The raw token exists only in the DM.
 * - Single-use: consumption is a compare-and-set `UPDATE ... WHERE consumed_at
 *   IS NULL AND expires_at > now()`, so two concurrent redeems cannot both win.
 * - `email` is NOT NULL and comes from the Slack profile. Redemption is bound
 *   to it exactly like an invitation: a claim link that leaks (forwarded,
 *   pasted) cannot hand a stranger membership. It is cleared on consume.
 * - Redeeming grants ACCOUNT MEMBERSHIP, so the eligibility check
 *   (`isSlackUserEligibleForAutoBinding`) is re-run against a fresh
 *   `users.info` at redeem time, not just at issue time.
 */
export const externalIdentityClaims = pgTable(
  "external_identity_claims",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    accountIntegrationId: text("account_integration_id").notNull(),
    /** Project context at issue time. Audit provenance only. */
    originProjectId: text("origin_project_id"),
    /** Project binding context at issue time. Audit provenance only. */
    originIntegrationId: text("origin_integration_id"),
    provider: text("provider").$type<ExternalProvider>().notNull(),
    /** Workspace of `externalUserId` — see the same column on `external_identities`. */
    externalWorkspaceId: text("external_workspace_id").notNull(),
    externalUserId: text("external_user_id").notNull(),
    /** True when an account admin explicitly sent or resent this claim. */
    adminIssued: boolean("admin_issued").notNull().default(false),
    /**
     * Set while the current token is being delivered to Slack. A null value
     * means delivery completed (or had an ambiguous outcome); see claim.ts.
     */
    deliveryPendingAt: timestamp("delivery_pending_at", {
      mode: "date",
      withTimezone: true,
    }),
    /** SHA-256 hex digest of the raw claim token. */
    tokenHash: text("token_hash").notNull(),
    tokenCiphertext: text("token_ciphertext"),
    /**
     * Email from the provider profile at issue time.
     *
     * Nullable ONLY because consumption clears it — a redeemed claim stops
     * holding personal data. An OPEN claim always has one: no provider email
     * means no claim route at all (the claimer would otherwise have to type
     * one, which composes with email auto-match into an account takeover — see
     * the refusal comment in `api/claim/[token]/sign-up/route.ts`). Do not add a
     * NOT NULL constraint; it would break the clear-on-consume.
     */
    email: text("email"),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
    consumedByUserId: text("consumed_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("external_identity_claims_retention_idx").on(
      sql`coalesce(${t.consumedAt}, ${t.expiresAt})`,
    ),
    uniqueIndex("external_identity_claims_token_hash_uidx").on(t.tokenHash),
    index("external_identity_claims_account_external_user_idx").on(
      t.accountId,
      t.provider,
      t.externalWorkspaceId,
      t.externalUserId,
    ),
    // At most one OPEN claim per external user. Automatic issuance
    // short-circuits on a live row; admin resend rotates that same row with a
    // token-hash CAS. The partial unique remains the concurrent no-incumbent
    // insert backstop and translates the loser into "pending".
    uniqueIndex("external_identity_claims_open_uidx")
      .on(t.accountIntegrationId, t.externalUserId)
      .where(sql`consumed_at IS NULL`),
    foreignKey({
      columns: [t.accountId, t.accountIntegrationId],
      foreignColumns: [accountIntegrations.accountId, accountIntegrations.id],
      name: "external_identity_claims_account_integration_fkey",
    }).onDelete("cascade"),
  ],
);

export const memoryKinds = pgTable(
  "memory_kinds",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("memory_kinds_project_name_uidx").on(t.projectId, t.name)],
);

/**
 * Bitwise visibility flags for memories. A memory is visible to an agent type
 * iff `visibility & <bit> != 0`. Default is ALL (15) — visible to every type.
 *
 * Invariant: the manager bit is ALWAYS set. The manager curates every memory
 * regardless of which other audience can see it, so any valid visibility value
 * has bit 2 (value 4) set (i.e. value is in {4..15} with bit 4 set). Enforced
 * at the DB level by the `memories_visibility_range` check constraint.
 */
export const MEMORY_VISIBILITY_WORKER = 1 << 0; // 1
export const MEMORY_VISIBILITY_COORDINATOR = 1 << 1; // 2
export const MEMORY_VISIBILITY_MANAGER = 1 << 2; // 4
export const MEMORY_VISIBILITY_VALIDATOR = 1 << 3; // 8
export const MEMORY_VISIBILITY_ALL =
  MEMORY_VISIBILITY_WORKER |
  MEMORY_VISIBILITY_COORDINATOR |
  MEMORY_VISIBILITY_MANAGER |
  MEMORY_VISIBILITY_VALIDATOR; // 15

/**
 * Non-manager audiences a memory can additionally target. Manager is always
 * implicitly included (DB invariant) so it is never part of this list — the
 * API boundary works in terms of these audience names (or a raw bitmask) rather
 * than a fixed set of named combinations, which no longer scales past 3 bits.
 */
export const MEMORY_AUDIENCE_NAMES = ["worker", "coordinator", "validator"] as const;
export type MemoryAudience = (typeof MEMORY_AUDIENCE_NAMES)[number];

const AUDIENCE_BIT: Record<MemoryAudience, number> = {
  worker: MEMORY_VISIBILITY_WORKER,
  coordinator: MEMORY_VISIBILITY_COORDINATOR,
  validator: MEMORY_VISIBILITY_VALIDATOR,
};

/** Build a visibility bitmask from a set of non-manager audiences. The manager
 *  bit is always OR'd in (DB invariant). An empty list yields manager-only. */
export function visibilityFromAudiences(audiences: readonly MemoryAudience[]): number {
  let value = MEMORY_VISIBILITY_MANAGER;
  for (const a of audiences) value |= AUDIENCE_BIT[a];
  return value;
}

/** Inverse of {@link visibilityFromAudiences} — the non-manager audiences set
 *  on the given bitmask, in stable `MEMORY_AUDIENCE_NAMES` order. */
export function audiencesFromVisibility(value: number): MemoryAudience[] {
  return MEMORY_AUDIENCE_NAMES.filter((a) => (value & AUDIENCE_BIT[a]) !== 0);
}

/** A valid stored visibility: the manager bit is set and no bits outside the
 *  known audience range are present (i.e. value ∈ {4..15} with bit 4 set). */
export function isValidVisibility(value: number): boolean {
  return (
    Number.isInteger(value) &&
    (value & MEMORY_VISIBILITY_MANAGER) === MEMORY_VISIBILITY_MANAGER &&
    value >= MEMORY_VISIBILITY_MANAGER &&
    value <= MEMORY_VISIBILITY_ALL
  );
}

/**
 * Default max content length for non-unc memories — enforces atomicity at the
 * boundary. The `unc` kind is exempt: guidance memories may be longer than
 * regular knowledge entries.
 */
export const MEMORY_CONTENT_MAX_DEFAULT = 4096;

/**
 * Fixed dimension of the memory embedding vectors. Pinned to 384 — the output
 * size of `bge-small-en-v1.5`. The model setting only selects between
 * 384-dim models for version/cache purposes; the column dimension never changes.
 */
export const MEMORY_EMBEDDING_DIM = 384;

export const memories = pgTable(
  "memories",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    description: text("description").notNull(),
    kindId: text("kind_id")
      .notNull()
      .references(() => memoryKinds.id, { onDelete: "restrict" }),
    content: text("content").notNull(),
    /**
     * Bumped by every successful mutation; the base version a write quotes.
     * Guarded writes are a CAS (`... WHERE id = ? AND version = ?`), so two
     * writers that both read version N cannot both land — the loser gets zero
     * rows back and is rejected. Unguarded writes still increment in SQL.
     */
    version: integer("version").notNull().default(1),
    readOnly: boolean("read_only").notNull().default(false),
    visibility: integer("visibility").notNull().default(MEMORY_VISIBILITY_ALL),
    createdByAgentId: integer("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Permanent archive marker for a global read-only memory migrated to a rule. */
    migratedToRuleAt: timestamp("migrated_to_rule_at", { mode: "date", withTimezone: true }),
    descriptionVec: tsvector("description_vec").generatedAlwaysAs(
      sql`setweight(unc_search_vec(coalesce(description, '')), 'A')`,
    ),
    /**
     * Dense semantic embedding of the memory's `description` (bge-small-en-v1.5,
     * CLS pooling, L2-normalized — see {@link MEMORY_EMBEDDING_DIM}). 1:1 with the
     * memory, alongside the lexical `descriptionVec` tsvector. NULL until indexed;
     * computed by the reindex routine for indexable memories only
     * (`kind != 'unc' AND readOnly = false`). Consumed by semantic search.
     */
    descriptionEmbedding: vector("description_embedding", {
      dimensions: MEMORY_EMBEDDING_DIM,
    }),
  },
  (t) => [
    index("memories_created_by_agent_id_idx").on(t.createdByAgentId),
    uniqueIndex("memories_project_seq_uidx").on(t.projectId, t.seq),
    index("memories_project_id_idx").on(t.projectId),
    index("memories_kind_id_idx").on(t.kindId),
    index("memories_migrated_to_rule_at_idx")
      .on(t.migratedToRuleAt)
      .where(sql`${t.migratedToRuleAt} IS NOT NULL`),
    index("memories_description_vec_idx").using("gin", t.descriptionVec),
    check(
      "memories_visibility_range",
      sql`(${t.visibility} & 4) = 4 AND ${t.visibility} >= 4 AND ${t.visibility} <= 15`,
    ),
  ],
);

/** Project-scoped prompt prose selected by effective model and audience. */
export const agentRules = pgTable(
  "agent_rules",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    content: text("content").notNull(),
    modelMatch: text("model_match").notNull().default(""),
    audienceMask: integer("audience_mask").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    position: integer("position").notNull().default(0),
    sourceMemoryId: text("source_memory_id").references(() => memories.id, {
      onDelete: "restrict",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("agent_rules_project_order_idx").on(t.projectId, t.position, t.id),
    index("agent_rules_project_enabled_idx").on(t.projectId, t.enabled),
    uniqueIndex("agent_rules_source_memory_uidx")
      .on(t.sourceMemoryId)
      .where(sql`${t.sourceMemoryId} IS NOT NULL`),
    check(
      "agent_rules_name_check",
      sql`char_length(${t.name}) BETWEEN 1 AND ${sqlIntegerLiteral(AGENT_RULE_NAME_MAX)}`,
    ),
    check(
      "agent_rules_content_check",
      sql`char_length(${t.content}) BETWEEN 1 AND ${sqlIntegerLiteral(AGENT_RULE_CONTENT_MAX)}`,
    ),
    check(
      "agent_rules_model_match_check",
      sql`char_length(${t.modelMatch}) <= ${sqlIntegerLiteral(MODEL_MATCH_MAX)} AND ${t.modelMatch} = btrim(${t.modelMatch})`,
    ),
    check("agent_rules_audience_check", sql`${t.audienceMask} BETWEEN 1 AND 63`),
    check(
      "agent_rules_position_check",
      sql`${t.position} BETWEEN 0 AND ${sqlIntegerLiteral(ORDERED_PROJECT_ITEM_POSITION_MAX)}`,
    ),
  ],
);

/** Project overrides for automatic compaction and assignment limits by model substring. */
export const projectModels = pgTable(
  "project_models",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    modelMatch: text("model_match").notNull(),
    autoCompactTokens: integer("auto_compact_tokens").notNull(),
    maxCompactions: integer("max_compactions").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("project_models_project_model_match_uidx").on(t.projectId, t.modelMatch),
    index("project_models_project_idx").on(t.projectId),
    check(
      "project_models_model_match_check",
      sql`char_length(${t.modelMatch}) <= ${sqlIntegerLiteral(PROJECT_MODEL_MATCH_MAX)} AND ${t.modelMatch} = btrim(${t.modelMatch})`,
    ),
    check(
      "project_models_auto_compact_tokens_check",
      sql`${t.autoCompactTokens} BETWEEN ${sqlIntegerLiteral(MIN_AUTO_COMPACT_TOKENS)} AND ${sqlIntegerLiteral(MAX_AUTO_COMPACT_TOKENS)}`,
    ),
    check(
      "project_models_max_compactions_check",
      sql`${t.maxCompactions} BETWEEN ${sqlIntegerLiteral(MIN_MAX_COMPACTIONS)} AND ${sqlIntegerLiteral(MAX_MAX_COMPACTIONS)}`,
    ),
  ],
);

export const memoryConnections = pgTable(
  "memory_connections",
  {
    id: text("id").primaryKey(),
    fromMemory: text("from_memory")
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    toMemory: text("to_memory")
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    label: text("label"),
    position: integer("position").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("memory_connections_from_to_position_uidx").on(
      t.fromMemory,
      t.toMemory,
      t.position,
    ),
    index("memory_connections_from_idx").on(t.fromMemory),
    index("memory_connections_to_idx").on(t.toMemory),
    check("memory_connections_no_self_loop", sql`${t.fromMemory} != ${t.toMemory}`),
  ],
);

/**
 * One row per content chunk of an indexable memory. Produced by the reindex
 * routine: a memory's `content` is split into CommonMark blocks (headings
 * dropped, lists per-item, link labels kept, deduped, `minWords`/`maxChunkChars`
 * bounded) and each block is embedded with bge-small (CLS, L2-normalized). Only
 * indexable memories are chunked (`kind != 'unc' AND readOnly = false`).
 * Reindex deletes + reinserts a project's rows, so chunks are derived state.
 */
export const memoryChunks = pgTable(
  "memory_chunks",
  {
    id: text("id").primaryKey(),
    memoryId: text("memory_id")
      .notNull()
      .references(() => memories.id, { onDelete: "cascade" }),
    /** 0-based position of the chunk within its memory's chunk sequence. */
    chunkIndex: integer("chunk_index").notNull(),
    /** Denormalized kind name of the source memory (for per-kind index stats). */
    kind: text("kind").notNull(),
    /** The chunk's plain text — the embedded unit, surfaced as the match "why". */
    text: text("text").notNull(),
    /**
     * Source char span `[charStart, charEnd)` into the originating memory's raw
     * `content`, locating where this chunk came from (block line map → char
     * offsets). Lets a related-region suggestion point at the exact
     * region. Split sub-chunks share their parent block's span.
     */
    charStart: integer("char_start").notNull(),
    charEnd: integer("char_end").notNull(),
    /** L2-normalized bge-small embedding (cosine == dot product). */
    vector: vector("vector", { dimensions: MEMORY_EMBEDDING_DIM }).notNull(),
    /**
     * Full-text search tsvector for the chunk's body text. GIN-indexed; used by
     * the RRF lexical-chunk leg. Generated from `text` so it stays
     * in sync on every reindex insert (chunks are delete+reinsert, never UPDATE).
     */
    textVec: tsvector("text_vec").generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(text, ''))`,
    ),
    /**
     * When this chunk row was (re)embedded. Chunks are re-indexed via delete +
     * insert (never an in-place UPDATE), so a row is brand new on every re-embed
     * and `createdAt` is the time that chunk was last embedded — the project's
     * re-embedding freshness signal (MAX over a project = "last re-embedded").
     */
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("memory_chunks_memory_id_chunk_index_uidx").on(t.memoryId, t.chunkIndex),
    index("memory_chunks_memory_id_idx").on(t.memoryId),
    // Approximate-nearest-neighbor index for cosine similarity. Vectors are
    // L2-normalized so cosine distance ranks identically to inner product;
    // `vector_cosine_ops` keeps the operator explicit for the query side.
    index("memory_chunks_vector_ann_idx").using("hnsw", t.vector.op("vector_cosine_ops")),
    index("memory_chunks_text_vec_idx").using("gin", t.textVec),
  ],
);

/**
 * Materialized cross-memory kNN neighbor graph for the PageRank ranker. One row
 * per directed edge (both directions stored), populated by `buildChunkNeighborGraph`
 * during reindex. Stores up to `CHUNK_NEIGHBOR_K_MAX` cross-memory neighbors per
 * chunk. ON DELETE CASCADE keeps this table self-consistent as chunks are reindexed.
 */
export const memoryChunkNeighbors = pgTable(
  "memory_chunk_neighbors",
  {
    chunkId: text("chunk_id")
      .notNull()
      .references(() => memoryChunks.id, { onDelete: "cascade" }),
    neighborChunkId: text("neighbor_chunk_id")
      .notNull()
      .references(() => memoryChunks.id, { onDelete: "cascade" }),
    /** Cosine similarity weight of the edge. */
    sim: real("sim").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.chunkId, t.neighborChunkId] }),
    index("memory_chunk_neighbors_chunk_id_idx").on(t.chunkId),
    // The PK covers the `chunk_id` cascade; the `neighbor_chunk_id` one has no
    // index of its own, so every chunk delete seq-scanned this table once per
    // deleted row. On a project with 112k edges that is what put 260 waits of
    // over a second on `delete from memory_chunks` in four days of prod.
    index("memory_chunk_neighbors_neighbor_chunk_id_idx").on(t.neighborChunkId),
  ],
);

/** Durable project-owned cursor for quota-policy task/card publication. */
export const projectQuotaPolicyWork = pgTable(
  "project_quota_policy_work",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    afterTaskId: text("after_task_id"),
    availableAt: timestamp("available_at", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("project_quota_policy_work_due_idx")
      .on(effectiveDueAtSql(t.availableAt, t.retryNotBefore), t.projectId)
      .where(
        sql`${t.availableAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("project_quota_policy_work_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
  ],
);

/** Commit-order-independent versions of per-memory graph invalidation. */
export const memoryGraphDirtyRevisionSequence = pgSequence("memory_graph_dirty_revision_seq");

/** No memory FK: a deleted memory's tombstone must survive until a refresh settles it. */
export const memoryGraphDirty = pgTable(
  "memory_graph_dirty",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    memoryId: text("memory_id").notNull(),
    revision: bigint("revision", { mode: "number" })
      .notNull()
      .default(sql`nextval('memory_graph_dirty_revision_seq')`),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.memoryId] })],
);

/** Debounced incremental graph demand and its per-project worker lease. */
export const memoryGraphWork = pgTable(
  "memory_graph_work",
  {
    projectId: text("project_id")
      .primaryKey()
      .references(() => projects.id, { onDelete: "cascade" }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    dirtySince: timestamp("dirty_since", { mode: "date", withTimezone: true }),
    writtenAt: timestamp("written_at", { mode: "date", withTimezone: true }),
    revision: bigint("revision", { mode: "number" }).notNull(),
    availableAt: timestamp("available_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("memory_graph_work_due_idx")
      .on(effectiveDueAtSql(t.availableAt, t.retryNotBefore), t.projectId)
      .where(
        sql`${t.availableAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("memory_graph_work_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
  ],
);

export const memoryStageStatus = pgEnum("memory_stage_status", [
  "pending",
  "conflict",
  "applied",
  "discarded",
]);
export const memoryChangelogStatus = pgEnum("memory_changelog_status", [
  "pending",
  "applied",
  "discarded",
]);

export interface MemoryStageReference {
  seq: number;
  label: string | null;
  position: number;
}
export interface MemoryStageSnapshot {
  description: string;
  content: string;
  kindId: string;
  visibility: number;
  version: string;
  readOnly?: boolean;
  migratedToRuleAt?: string | null;
}
export interface MemoryStageConflict {
  base: MemoryStageSnapshot | null;
  current: MemoryStageSnapshot | null;
  proposed: MemoryStageSnapshot | null;
  markerContent: string;
  categories: string[];
}

export const memorySeqCounters = pgTable("memory_seq_counters", {
  // No project FK: staged creates hold task locks before this leaf counter.
  projectId: text("project_id").primaryKey(),
  nextSeq: integer("next_seq").notNull(),
});

export const memoryStages = pgTable(
  "memory_stages",
  {
    id: text("id").primaryKey(),
    // No project FK: stage writes lock tasks first and must not take a project KEY SHARE.
    projectId: text("project_id").notNull(),
    ownerTaskId: text("owner_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    cycle: integer("cycle").notNull(),
    memoryId: text("memory_id").references(() => memories.id, { onDelete: "set null" }),
    seq: integer("seq").notNull(),
    op: text("op").$type<"create" | "update" | "delete">().notNull(),
    status: memoryStageStatus("status").notNull().default("pending"),
    revision: integer("revision").notNull().default(1),
    baseKind: text("base_kind").$type<"none" | "shared" | "stage">().notNull(),
    baseStageId: text("base_stage_id").references((): AnyPgColumn => memoryStages.id, {
      onDelete: "set null",
    }),
    baseVersion: integer("base_version"),
    baseRevision: integer("base_revision"),
    baseDescription: text("base_description"),
    baseContent: text("base_content"),
    baseKindId: text("base_kind_id").references(() => memoryKinds.id, { onDelete: "restrict" }),
    baseVisibility: integer("base_visibility"),
    description: text("description").notNull(),
    content: text("content").notNull(),
    kindId: text("kind_id")
      .notNull()
      .references(() => memoryKinds.id, { onDelete: "restrict" }),
    visibility: integer("visibility").notNull().default(MEMORY_VISIBILITY_ALL),
    references: jsonb("references").$type<MemoryStageReference[]>().notNull().default([]),
    descriptionVec: tsvector("description_vec").generatedAlwaysAs(
      sql`setweight(unc_search_vec(coalesce(description, '')), 'A')`,
    ),
    descriptionEmbedding: vector("description_embedding", { dimensions: MEMORY_EMBEDDING_DIM }),
    indexDigest: text("index_digest"),
    conflict: jsonb("conflict").$type<MemoryStageConflict>(),
    appliedBaseDescription: text("applied_base_description"),
    appliedBaseContent: text("applied_base_content"),
    appliedBaseKindId: text("applied_base_kind_id"),
    appliedBaseVisibility: integer("applied_base_visibility"),
    appliedDescription: text("applied_description"),
    appliedContent: text("applied_content"),
    appliedKindId: text("applied_kind_id"),
    appliedVisibility: integer("applied_visibility"),
    appliedVersion: text("applied_version"),
    settleReason: text("settle_reason"),
    settledAt: timestamp("settled_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_stages_base_stage_id_idx").on(t.baseStageId),
    uniqueIndex("memory_stages_active_owner_seq_uidx")
      .on(t.ownerTaskId, t.projectId, t.seq)
      .where(sql`${t.status} IN ('pending', 'conflict')`),
    index("memory_stages_owner_status_idx").on(t.ownerTaskId, t.status),
    index("memory_stages_memory_idx").on(t.memoryId),
    index("memory_stages_description_vec_idx").using("gin", t.descriptionVec),
    check("memory_stages_revision_check", sql`${t.revision} >= 1`),
  ],
);

export const memoryStageChunks = pgTable(
  "memory_stage_chunks",
  {
    id: text("id").primaryKey(),
    stageId: text("stage_id")
      .notNull()
      .references(() => memoryStages.id, { onDelete: "cascade" }),
    chunkIndex: integer("chunk_index").notNull(),
    kind: text("kind").notNull(),
    text: text("text").notNull(),
    charStart: integer("char_start").notNull(),
    charEnd: integer("char_end").notNull(),
    vector: vector("vector", { dimensions: MEMORY_EMBEDDING_DIM }).notNull(),
    textVec: tsvector("text_vec").generatedAlwaysAs(
      sql`to_tsvector('english', coalesce(text, ''))`,
    ),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex("memory_stage_chunks_stage_index_uidx").on(t.stageId, t.chunkIndex)],
);

export const memoryStageContributions = pgTable(
  "memory_stage_contributions",
  {
    goalStageId: text("goal_stage_id")
      .notNull()
      .references(() => memoryStages.id, { onDelete: "cascade" }),
    originStageId: text("origin_stage_id")
      .notNull()
      .references(() => memoryStages.id, { onDelete: "cascade" }),
    originTaskId: text("origin_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("memory_stage_contributions_origin_stage_id_idx").on(t.originStageId),
    index("memory_stage_contributions_origin_task_id_idx").on(t.originTaskId),
    primaryKey({ columns: [t.goalStageId, t.originStageId] }),
  ],
);

export type MemoryChangelogAction = "memory-created" | "memory-updated" | "memory-deleted";

interface FieldChange {
  old: string | null;
  new: string | null;
}

export interface MemoryChangelogDiff {
  type: "memory";
  description?: FieldChange;
  content?: FieldChange;
  kind?: FieldChange;
  /** Deletes only: the removed row's visibility, so history keeps its audience once the row is gone. */
  visibility?: number;
}

export const memoryChangelog = pgTable(
  "memory_changelog",
  {
    id: text("id").primaryKey(),
    memoryId: text("memory_id").references(() => memories.id, { onDelete: "set null" }),
    status: memoryChangelogStatus("status").notNull().default("applied"),
    stageId: text("stage_id").references(() => memoryStages.id, { onDelete: "set null" }),
    // Survives origin-task retention until the owning goal publishes or discards.
    stagedGoalTaskId: text("staged_goal_task_id"),
    // No project FK: stage changelog writes must not take project KEY SHARE after task locks.
    projectId: text("project_id"),
    seq: integer("seq"),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
    agentId: integer("agent_id").references(() => agents.id, { onDelete: "set null" }),
    action: text("action").$type<MemoryChangelogAction>().notNull(),
    diff: jsonb("diff").$type<MemoryChangelogDiff | null>(),
    rationale: text("rationale").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("memory_changelog_stage_id_idx").on(t.stageId),
    index("memory_changelog_agent_id_idx").on(t.agentId),
    index("memory_changelog_memory_id_idx").on(t.memoryId),
    index("memory_changelog_task_id_idx").on(t.taskId),
    index("memory_changelog_staged_goal_idx").on(t.stagedGoalTaskId, t.seq),
  ],
);

export const todoKindEnum = ["todo", "assignment", "question", "blocker"] as const;
export type TodoKind = (typeof todoKindEnum)[number];

export const todoTargetTypeEnum = ["agent", "user"] as const;
export type TodoTargetType = (typeof todoTargetTypeEnum)[number];

export const todos = pgTable(
  "todos",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** Per-task sequence. Exposed to agents via MCP as plain integer `id`. */
    seq: integer("seq").notNull(),
    content: text("content").notNull(),
    completed: boolean("completed").notNull().default(false),
    resolution: text("resolution"),
    /**
     * The unc user whose answer completed this todo, when a human answered.
     *
     * Null for an agent's `answer_question`, for a system-derived answer, and
     * for rows written before this column existed.
     *
     * It exists because `resolution` alone cannot identify WHO answered: for a
     * single-question todo it stores the answer text and nothing else, so two
     * people answering "yes" are indistinguishable in the record. A repair path
     * that has to decide whether a completion was ITS OWN would then misattribute
     * one person's answer to another — near-certain on choice questions, where
     * the whole point is that everyone picks from the same short list. Recording
     * the answerer is the fix; widening `resolution` is not, because its format
     * is an output contract the delivery line and the web UI both read.
     */
    answeredByUserId: text("answered_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /**
     * An answer that has been ACCEPTED from an external transport but whose
     * delivery is not yet finished. Null in the ordinary case.
     *
     * This is a claim and a retained submission at once, and it exists because a
     * Slack interaction is ONE-SHOT: Slack never retries `view_submission`, and
     * the modal is gone the instant it is submitted. Without somewhere durable to
     * put the answer, any failure between "the human pressed Send" and "the agent
     * has it" loses what they typed — `answerQuestionCore` lets PTY, runtime,
     * database and event failures propagate by design, so that is an ordinary
     * outcome rather than a crash window.
     *
     * Claimed with a single conditional statement, which is what makes it the
     * mutual exclusion between two concurrent submissions:
     *
     *   UPDATE todos SET pending_answer = $1
     *    WHERE id = $2 AND completed = false AND pending_answer IS NULL
     *   RETURNING *
     *
     * Three states, all read off this row: null + open = free; set + open =
     * accepted, delivery unfinished, RESUMABLE with these exact answers; the
     * `completed` flag = done. Cleared only once the answer has both reached the
     * asker and been recorded in the thread.
     *
     * Structured answers remain available for exact resume; the formatted
     * resolution line does not replace the positional answers.
     */
    pendingAnswer: jsonb("pending_answer").$type<PendingAnswerJson | null>(),
    commitSha: text("commit_sha"),
    /** Non-null = todo created from a webhook PR comment. Stores { prNumber, commentId } for reply-on-complete. */
    createdByAgentId: integer("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    /** Unified kind discriminator (todo | assignment | question | blocker). */
    kind: text("kind").$type<TodoKind>().notNull(),
    /** Cascade link — child todos (assignment) point to a parent blocker todo. */
    parentTodoId: text("parent_todo_id"),
    /**
     * Cross-task link — joins a goal child's question todo to its mirrored
     * question todo on the goal task, targeting the goalie. Unlike
     * `parentTodoId` (same-task), this can point at a todo on a different
     * task. Column only in this slice — no propagation logic yet (B2).
     */
    linkedTodoId: text("linked_todo_id"),
    /** Deletion-safe authority identity retained on a mirrored child question. */
    childAdmissionId: text("child_admission_id").references(
      (): AnyPgColumn => taskChildAdmissions.id,
    ),
    /** Target discriminator (agent | user). */
    targetType: text("target_type").$type<TodoTargetType>().notNull(),
    /** Agent target (set when target_type='agent'). */
    targetAgentId: integer("target_agent_id").references(() => agents.id, {
      onDelete: "cascade",
    }),
    /** User handle target (set when target_type='user'). Display value. */
    targetUser: text("target_user"),
    /**
     * Resolved id of the targeted user. `targetUser` above is a bare handle and
     * `users.name` is NOT unique, so re-resolving it downstream (routing an
     * answer back to a Slack DM, say) would reintroduce the arbitrary-match bug
     * this column exists to kill. Resolution happens exactly once, account-
     * scoped, at write time in `mcpAskUser`; everything after routes on the id.
     *
     * Nullable because rows written before this column existed (and the
     * test-only `e2e.seedTodo` path) have no id to record. Not covered by
     * `todos_target_shape_chk`.
     */
    targetUserId: text("target_user_id").references(() => users.id, { onDelete: "set null" }),
    /** Selectable choice buttons on user-target question todos. */
    choices: jsonb("choices").$type<MessageChoicesJson>(),
    /** Multi-question items for user-target question todos. Null = legacy single-question. */
    questions: jsonb("questions").$type<UserQuestionItemsJson>(),
    /** Non-null = a `request_document_access` question: the requested documents. */
    documentAccess: jsonb("document_access").$type<DocumentAccessRequestJson>(),
    channelAttachment: jsonb("channel_attachment").$type<ChannelAttachmentRequestJson>(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("todos_created_by_agent_id_idx").on(t.createdByAgentId),
    index("todos_open_target_agent_idx")
      .on(t.targetAgentId)
      .where(sql`${t.completed} = false`),
    index("todos_open_outbound_agent_nudge_idx")
      .on(t.createdByAgentId)
      .where(sql`${t.completed} = false AND ${t.kind} IN ('question', 'blocker', 'assignment')`),
    index("todos_open_parent_idx")
      .on(t.parentTodoId)
      .where(sql`${t.completed} = false`),
    index("todos_open_blocker_task_target_idx")
      .on(t.taskId, t.targetAgentId, t.createdAt)
      .where(sql`${t.completed} = false AND ${t.kind} = 'blocker' AND ${t.targetType} = 'agent'`),
    index("todos_target_agent_id_idx").on(t.targetAgentId),
    index("todos_parent_todo_id_idx").on(t.parentTodoId),
    index("todos_task_id_idx").on(t.taskId),
    uniqueIndex("todos_task_seq_uidx").on(t.taskId, t.seq),
    unique("todos_task_id_id_uidx").on(t.taskId, t.id),
    index("todos_task_kind_completed_created_idx").on(t.taskId, t.kind, t.completed, t.createdAt),
    index("todos_open_user_question_idx")
      .on(t.targetUser)
      .where(sql`${t.completed} = false AND ${t.kind} = 'question' AND ${t.targetType} = 'user'`),
    index("todos_task_open_user_question_idx")
      .on(t.taskId, t.id)
      .where(sql`${t.completed} = false AND ${t.kind} = 'question' AND ${t.targetType} = 'user'`),
    index("todos_linked_todo_id_idx").on(t.linkedTodoId),
    foreignKey({
      columns: [t.parentTodoId],
      foreignColumns: [t.id],
      name: "todos_parent_todo_id_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.linkedTodoId],
      foreignColumns: [t.id],
      name: "todos_linked_todo_id_fkey",
    }).onDelete("set null"),
    check(
      "todos_target_shape_chk",
      sql`(${t.targetType} = 'agent' AND ${t.targetAgentId} IS NOT NULL AND ${t.targetUser} IS NULL)
          OR (${t.targetType} = 'user' AND ${t.targetUser} IS NOT NULL AND ${t.targetAgentId} IS NULL AND ${t.kind} = 'question')`,
    ),
    check("todos_todo_kind_no_parent_chk", sql`${t.kind} <> 'todo' OR ${t.parentTodoId} IS NULL`),
    check(
      "todos_choices_scope_chk",
      sql`${t.choices} IS NULL OR (${t.kind} = 'question' AND ${t.targetType} = 'user')`,
    ),
    check(
      "todos_questions_scope_chk",
      sql`${t.questions} IS NULL OR (${t.kind} = 'question' AND ${t.targetType} = 'user')`,
    ),
    check(
      "todos_channel_attachment_scope_chk",
      sql`${t.channelAttachment} IS NULL OR (${t.kind} = 'question' AND ${t.targetType} = 'user' AND ${t.documentAccess} IS NULL)`,
    ),
    check(
      "todos_document_access_scope_chk",
      sql`${t.documentAccess} IS NULL OR (${t.kind} = 'question' AND ${t.targetType} = 'user')`,
    ),
  ],
);

/**
 * The vocabulary a project files its documents under — project-scoped and
 * user-defined, the same shape as `memory_kinds`.
 *
 * `documents.kind` carries the NAME, not this row's id, and a composite foreign
 * key on `(project_id, kind)` keeps the two honest. Every path that leaves the
 * server — the `DocumentUpdated` wire payload, the changelog's jsonb diff, MCP
 * tool output, the search palette's chip — wants the readable name, so storing
 * anything else would only buy a join.
 *
 * Declared BEFORE `documents`: `pgTable`'s extra-config callback runs eagerly,
 * so the foreign key below cannot reference a table defined later in the file.
 */
export const documentKinds = pgTable(
  "document_kinds",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  // A table CONSTRAINT, not a bare unique index: it is a foreign key target, and
  // a constraint is emitted inline with `CREATE TABLE` rather than as a separate
  // statement the generator is free to order after the key that needs it.
  (t) => [unique("document_kinds_project_name_uidx").on(t.projectId, t.name)],
);

export const documentPlacementEnum = ["task", "library"] as const;
export type DocumentPlacement = (typeof documentPlacementEnum)[number];
export const documentRetentionStateEnum = ["ordinary", "pinned", "released"] as const;
export type DocumentRetentionState = (typeof documentRetentionStateEnum)[number];
export const documentStateEnum = ["reserved", "live"] as const;
export type DocumentState = (typeof documentStateEnum)[number];

/**
 * Collaboratively edited prose — initially produced by an `answer` task, then
 * editable by project members through the control plane. NOT `artifacts`,
 * which holds auto-created system records (git refs, memory refs, runtime
 * screenshots/files) and is never directly editable.
 *
 * A document is `title + kind + body`: the markdown lives in `body`, whole,
 * and every successful mutation bumps the document-wide `version` and writes a
 * `document_revisions` row holding the body verbatim. `update_document` gates
 * on `version`; `patch_document` gates on content instead — its `old_string`
 * must occur exactly once in the body, so concurrent edits elsewhere in the
 * prose never block each other and a stale quote never lands.
 */
export const documents = pgTable(
  "documents",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Nullable compatibility link for projections that still display a live task. */
    taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
    /** Private manager Result admission only; never expose in document/API projections. */
    managerTaskId: text("manager_task_id").references(() => tasks.id, { onDelete: "set null" }),
    placement: text("placement").$type<DocumentPlacement>().notNull().default("task"),
    /** Live source relation. Frozen number and title remain after the task row is deleted. */
    sourceTaskId: text("source_task_id").references(() => tasks.id, { onDelete: "set null" }),
    sourceTaskNumber: integer("source_task_number"),
    sourceTaskTitle: text("source_task_title"),
    state: text("state").$type<DocumentState>().notNull().default("live"),
    /** Projection pointer. The revision row points back to this document without a reverse FK. */
    currentRevisionId: text("current_revision_id"),
    retentionState: text("retention_state")
      .$type<DocumentRetentionState>()
      .notNull()
      .default("ordinary"),
    /**
     * A member deleted this Library document while a task, proposal or Result
     * still referenced it: hidden from the Library and discovery, deleted by
     * the released-document sweep once nothing pins it.
     */
    releasedAt: timestamp("released_at", { mode: "date", withTimezone: true }),
    releasedByUserId: text("released_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    /** The member's delete rationale, written to the changelog when the sweep deletes it. */
    releaseRationale: text("release_rationale"),
    /** Per-project monotonic sequence — the agent-facing id is `doc_<seq>`. */
    seq: integer("seq").notNull(),
    /** A `document_kinds.name` in this project — see the composite key below. */
    kind: text("kind"),
    title: text("title"),
    /** Normalized markdown (`normalizeDocumentBody`), at most `DOCUMENT_LIMITS.body` chars. */
    body: text("body"),
    /** Bumped by every successful mutation; the base version `update_document` quotes. */
    version: integer("version"),
    createdByAgentId: integer("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    updatedByAgentId: integer("updated_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    /** Title and body search for the global palette's Documents group. */
    searchVec: tsvector("search_vec").generatedAlwaysAs(
      sql`unc_tsvector_join(setweight(unc_search_vec(coalesce(title, '')), 'A'), setweight(unc_search_vec(coalesce(body, '')), 'B'))`,
    ),
  },
  (t) => [
    index("documents_created_by_agent_id_idx").on(t.createdByAgentId),
    index("documents_updated_by_agent_id_idx").on(t.updatedByAgentId),
    uniqueIndex("documents_project_seq_uidx").on(t.projectId, t.seq),
    unique("documents_project_id_uidx").on(t.projectId, t.id),
    index("documents_task_id_idx").on(t.taskId),
    index("documents_source_task_id_idx").on(t.sourceTaskId),
    index("documents_manager_task_id_idx").on(t.managerTaskId),
    index("documents_search_vec_idx").using("gin", t.searchVec),
    check("documents_placement_check", sql`${t.placement} IN ('task', 'library')`),
    check("documents_state_check", sql`${t.state} IN ('reserved', 'live')`),
    check(
      "documents_projection_state_check",
      sql`(${t.state} = 'reserved' AND ${t.currentRevisionId} IS NULL AND ${t.kind} IS NULL AND ${t.title} IS NULL AND ${t.body} IS NULL AND ${t.version} IS NULL)
        OR (${t.state} = 'live' AND ${t.currentRevisionId} IS NOT NULL AND ${t.kind} IS NOT NULL AND ${t.title} IS NOT NULL AND ${t.body} IS NOT NULL AND ${t.version} > 0)`,
    ),
    check(
      "documents_retention_state_check",
      sql`${t.retentionState} IN ('ordinary', 'pinned', 'released')`,
    ),
    check(
      "documents_release_state_check",
      sql`(${t.retentionState} = 'released') = (${t.releasedAt} IS NOT NULL) AND (${t.releasedAt} IS NOT NULL OR (${t.releasedByUserId} IS NULL AND ${t.releaseRationale} IS NULL))`,
    ),
    index("documents_released_idx").on(t.retentionState, t.id),
    // The released-document sweep's orphaned task document lookup.
    index("documents_orphaned_task_idx")
      .on(t.retentionState, t.id)
      .where(sql`${t.placement} = 'task' AND ${t.taskId} IS NULL AND ${t.sourceTaskId} IS NULL`),
    check(
      "documents_source_snapshot_pair_check",
      sql`(${t.sourceTaskNumber} IS NULL) = (${t.sourceTaskTitle} IS NULL)`,
    ),
    check(
      "documents_task_placement_source_check",
      sql`${t.placement} <> 'task' OR (${t.sourceTaskNumber} IS NOT NULL AND ${t.sourceTaskTitle} IS NOT NULL)`,
    ),
    // The kind vocabulary is per-project, so the key carries the project too:
    // project A's `runbook` is not project B's. RESTRICT is the deletion guard —
    // a kind cannot be removed while a document is filed under it. Both tables
    // cascade from `projects`, and RESTRICT is non-deferrable, so project and
    // account deletion pre-delete `documents` in `preDeleteWave1ProjectData`.
    foreignKey({
      columns: [t.projectId, t.kind],
      foreignColumns: [documentKinds.projectId, documentKinds.name],
      name: "documents_project_kind_fkey",
    })
      .onDelete("restrict")
      .onUpdate("cascade"),
  ],
);

export const documentChangelogActionEnum = [
  "create",
  "update",
  "patch",
  "promote",
  "delete",
] as const;
export type DocumentChangelogAction = (typeof documentChangelogActionEnum)[number];

export interface DocumentChangelogDiff {
  type: "document";
  title?: FieldChange;
  kind?: FieldChange;
  placement?: { old: DocumentPlacement; new: DocumentPlacement };
  task?: { old: string; new: string };
  /** Unified diff of the body (jsdiff `createTwoFilesPatch`); present only when the body changed. */
  body?: { patch: string };
}

/**
 * Immutable audit rows for document mutations.
 *
 * `documentId` is the live FK used while the document exists. The snapshot id,
 * project id, and project-scoped sequence are deliberately duplicated so an
 * authorized project lookup still has a stable identity after a hard document
 * delete SET NULLs the live FK. `(document_id_snapshot, document_version)` is
 * also the durable one-change-per-CAS-version backstop.
 */
export const documentChangelog = pgTable(
  "document_changelog",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    documentId: text("document_id").references(() => documents.id, { onDelete: "set null" }),
    documentIdSnapshot: text("document_id_snapshot").notNull(),
    documentSeq: integer("document_seq").notNull(),
    documentVersion: integer("document_version").notNull(),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "set null" }),
    agentId: integer("agent_id").references(() => agents.id, { onDelete: "set null" }),
    userId: text("user_id").references(() => users.id, { onDelete: "set null" }),
    action: text("action").$type<DocumentChangelogAction>().notNull(),
    diff: jsonb("diff").$type<DocumentChangelogDiff>().notNull(),
    rationale: text("rationale").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("document_changelog_snapshot_version_uidx").on(
      t.documentIdSnapshot,
      t.documentVersion,
    ),
    index("document_changelog_project_document_created_idx").on(
      t.projectId,
      t.documentSeq,
      t.createdAt,
    ),
    index("document_changelog_document_id_idx").on(t.documentId),
    index("document_changelog_task_id_idx").on(t.taskId),
    index("document_changelog_agent_id_idx").on(t.agentId),
    index("document_changelog_user_id_idx").on(t.userId),
    check("document_changelog_version_check", sql`${t.documentVersion} > 0`),
    check(
      "document_changelog_action_check",
      sql`${t.action} IN ('create', 'update', 'patch', 'promote', 'delete')`,
    ),
  ],
);

export const artifactTypeEnum = [
  "branch-pushed",
  "commit",
  "pr",
  "memory-created",
  "memory-updated",
  "memory-deleted",
  "task",
  "screenshot",
  "file",
  "html-snippet",
  "diff",
  "markdown",
  "text",
  "pdf",
  "video",
  "audio",
] as const;
export type ArtifactType = (typeof artifactTypeEnum)[number];

export const projectSerialKindEnum = pgEnum("project_serial_kind", [
  "task",
  "plan",
  "result",
  "validation",
  "observation",
  "document",
  "wireframe",
]);
export type ProjectSerialKind = (typeof projectSerialKindEnum.enumValues)[number];

/** Durable counters for all canonical project-local entity numbers except artifacts. */
export const projectSerials = pgTable(
  "project_serials",
  {
    projectId: text("project_id").notNull(),
    kind: projectSerialKindEnum("kind").notNull(),
    value: integer("value").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.kind] })],
);

export const projectArtifactSerials = pgTable("project_artifact_serials", {
  projectId: text("project_id").primaryKey(),
  value: integer("value").notNull().default(0),
});

export type FileStorageBackend = "local" | "s3";
export type FileBlobKind =
  | "upload"
  | "artifact"
  | "session-export"
  | "slack-staging"
  | "image"
  | "diff-snapshot";
export type FileBlobState = "pending" | "live" | "deleting" | "delete_failed";

/** Durable ownership exists before object I/O and survives resource cascades. */
export const fileBlobs = pgTable(
  "file_blobs",
  {
    id: uuid("id").primaryKey(),
    backend: text("backend").$type<FileStorageBackend>().notNull(),
    kind: text("kind").$type<FileBlobKind>().notNull(),
    objectKey: text("object_key").notNull(),
    dedupeKey: text("dedupe_key"),
    sizeBytes: bigint("size_bytes", { mode: "number" }),
    sha256: text("sha256"),
    state: text("state").$type<FileBlobState>().notNull().default("pending"),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    referenceCheckedAt: timestamp("reference_checked_at", { withTimezone: true, mode: "date" }),
    deleteFirstFailedAt: timestamp("delete_first_failed_at", { withTimezone: true, mode: "date" }),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("file_blobs_backend_key_uidx").on(t.backend, t.objectKey),
    uniqueIndex("file_blobs_dedupe_uidx")
      .on(t.dedupeKey)
      .where(sql`${t.dedupeKey} IS NOT NULL AND ${t.state} NOT IN ('deleting', 'delete_failed')`),
    index("file_blobs_expiry_idx").on(t.state, t.expiresAt),
    index("file_blobs_pending_expiry_idx")
      .on(t.expiresAt, t.id)
      .where(sql`${t.state} = 'pending' AND ${t.expiresAt} IS NOT NULL`),
    index("file_blobs_staging_expiry_idx")
      .on(t.expiresAt, t.id)
      .where(
        sql`${t.state} = 'live' AND ${t.kind} = 'slack-staging' AND ${t.expiresAt} IS NOT NULL`,
      ),
    index("file_blobs_delete_idx").on(t.state, t.nextAttemptAt),
    index("file_blobs_reference_idx")
      .on(sql`coalesce(${t.referenceCheckedAt}, '-infinity'::timestamptz)`, t.id)
      .where(sql`${t.state} = 'live' AND ${t.kind} <> 'slack-staging'`),
    check("file_blobs_backend_check", sql`${t.backend} IN ('local','s3')`),
    check(
      "file_blobs_kind_check",
      sql`${t.kind} IN ('upload','artifact','session-export','slack-staging','image','diff-snapshot')`,
    ),
    check(
      "file_blobs_state_check",
      sql`${t.state} IN ('pending','live','deleting','delete_failed')`,
    ),
    check("file_blobs_size_check", sql`${t.sizeBytes} IS NULL OR ${t.sizeBytes} >= 0`),
    check(
      "file_blobs_pending_expiry_check",
      sql`${t.state} <> 'pending' OR ${t.expiresAt} IS NOT NULL`,
    ),
    check(
      "file_blobs_deleting_due_check",
      sql`${t.state} <> 'deleting' OR ${t.nextAttemptAt} IS NOT NULL`,
    ),
  ],
);

/**
 * Uploaded avatar / logo bytes for exactly one owner: a user, an organization
 * or a role. The owner's display column (`users.image`, `accounts.logo`,
 * `roles.avatar_image`) holds this row's public path; both change together in
 * `server/images.ts`. Owner deletion cascades the row, which leaves the blob
 * unreferenced for maintenance to reclaim.
 */
export const images = pgTable(
  "images",
  {
    id: uuid("id").primaryKey(),
    blobId: uuid("blob_id")
      .notNull()
      .unique()
      .references(() => fileBlobs.id, { onDelete: "restrict" }),
    userId: text("user_id").references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").references(() => accounts.id, { onDelete: "cascade" }),
    roleId: text("role_id").references(() => roles.id, { onDelete: "cascade" }),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("images_user_uidx")
      .on(t.userId)
      .where(sql`${t.userId} IS NOT NULL`),
    uniqueIndex("images_account_uidx")
      .on(t.accountId)
      .where(sql`${t.accountId} IS NOT NULL`),
    uniqueIndex("images_role_uidx")
      .on(t.roleId)
      .where(sql`${t.roleId} IS NOT NULL`),
    index("images_created_by_idx").on(t.createdBy),
    check(
      "images_one_owner_check",
      sql`num_nonnulls(${t.userId}, ${t.accountId}, ${t.roleId}) = 1`,
    ),
  ],
);

export type SessionExportState = "pending" | "completed" | "failed" | "consumed" | "expired";
export const sessionExports = pgTable(
  "session_exports",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    agentId: integer("agent_id").notNull(),
    // Only the requester may consume the one-shot download; a null requester
    // cannot consume it.
    requestedBy: text("requested_by"),
    filename: text("filename").notNull(),
    state: text("state").$type<SessionExportState>().notNull().default("pending"),
    blobId: uuid("blob_id").references(() => fileBlobs.id, { onDelete: "restrict" }),
    pendingExpiresAt: timestamp("pending_expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    index("session_exports_pending_idx").on(t.state, t.pendingExpiresAt),
    index("session_exports_expiry_idx").on(t.state, t.expiresAt),
    index("session_exports_blob_idx").on(t.blobId),
    check(
      "session_exports_state_check",
      sql`${t.state} IN ('pending','completed','failed','consumed','expired')`,
    ),
  ],
);

export const EMAIL_OUTBOX_STATUSES = ["pending", "sent", "failed", "expired"] as const;
export type EmailOutboxStatus = (typeof EMAIL_OUTBOX_STATUSES)[number];

/**
 * Durable email queue drained by the `email-outbox` due-work job. Bodies are
 * nulled once a row settles; taskless expiry bounds the retained ledger.
 */
export const emailOutbox = pgTable(
  "email_outbox",
  {
    id: text("id").primaryKey(),
    tag: text("tag").notNull(),
    toAddress: text("to_address").notNull(),
    subject: text("subject").notNull(),
    html: text("html"),
    textBody: text("text_body"),
    idempotencyKey: text("idempotency_key").notNull().unique(),
    status: text("status").$type<EmailOutboxStatus>().notNull().default("pending"),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }),
    settledAt: timestamp("settled_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
  },
  (t) => [
    index("email_outbox_expiry_idx").on(t.createdAt, t.id),
    index("email_outbox_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("email_outbox_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    index("email_outbox_settled_idx")
      .on(t.settledAt)
      .where(sql`${t.settledAt} IS NOT NULL`),
    check(
      "email_outbox_status_check",
      sql`${t.status} IN ('pending', 'sent', 'failed', 'expired')`,
    ),
    check("email_outbox_settled_check", sql`(${t.status} = 'pending') = (${t.settledAt} IS NULL)`),
    check("email_outbox_retry_check", sql`${t.retryAttempts} >= 0`),
  ],
);

export const storageMaintenance = pgTable(
  "storage_maintenance",
  {
    id: text("id").primaryKey(),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { withTimezone: true, mode: "date" }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryNotBefore: timestamp("retry_not_before", { withTimezone: true, mode: "date" }),
    retryLastError: text("retry_last_error"),
  },
  (t) => [check("storage_maintenance_singleton_check", sql`${t.id} = 'files'`)],
);

export const telemetryHeartbeat = pgTable(
  "telemetry_heartbeat",
  {
    id: text("id").primaryKey().default("heartbeat"),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { withTimezone: true, mode: "date" }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryNotBefore: timestamp("retry_not_before", { withTimezone: true, mode: "date" }),
    retryLastError: text("retry_last_error"),
    attemptDay: text("attempt_day"),
  },
  (t) => [
    check("telemetry_heartbeat_singleton_check", sql`${t.id} = 'heartbeat'`),
    check(
      "telemetry_heartbeat_attempt_day_check",
      sql`${t.attemptDay} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}$'`,
    ),
  ],
);

export const uncCloudSync = pgTable(
  "unc_cloud_sync",
  {
    id: text("id").primaryKey().default("sync"),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }),
    claimToken: text("claim_token"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true, mode: "date" }),
    attempts: integer("attempts").notNull().default(0),
    retryNotBefore: timestamp("retry_not_before", { withTimezone: true, mode: "date" }),
    lastAttemptAt: timestamp("last_attempt_at", { withTimezone: true, mode: "date" }),
    lastError: text("last_error"),
    registrationLeaseToken: text("registration_lease_token"),
    registrationLeaseExpiresAt: timestamp("registration_lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => [check("unc_cloud_sync_singleton_check", sql`${t.id} = 'sync'`)],
);

export const artifacts = pgTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    ciRetryAttempts: integer("ci_retry_attempts").notNull().default(0),
    ciRetryFirstFailedAt: timestamp("ci_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    ciRetryNotBefore: timestamp("ci_retry_not_before", { mode: "date", withTimezone: true }),
    ciRetryGaveUpAt: timestamp("ci_retry_gave_up_at", { mode: "date", withTimezone: true }),
    ciRetryLastError: text("ci_retry_last_error"),
    mergeabilityRetryAttempts: integer("mergeability_retry_attempts").notNull().default(0),
    mergeabilityRetryFirstFailedAt: timestamp("mergeability_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    mergeabilityRetryNotBefore: timestamp("mergeability_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    mergeabilityRetryGaveUpAt: timestamp("mergeability_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    mergeabilityRetryLastError: text("mergeability_retry_last_error"),
    mergeabilityRetryHeadSha: text("mergeability_retry_head_sha"),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** Project tenant for the canonical project-wide artifact serial. Task cascade owns
     * deletion so artifact writes never need a project-row FK lock after a task lock. */
    projectId: text("project_id"),
    agentId: integer("agent_id").references(() => agents.id, { onDelete: "set null" }),
    type: text("type").$type<ArtifactType>().notNull(),
    title: text("title").notNull().default(""),
    /**
     * Project-local monotonic sequence used by the canonical artifact ref.
     * Every insert allocates it, although the column is still nullable.
     */
    seq: integer("seq"),
    refData: jsonb("ref_data").$type<ArtifactRefData>().notNull(),
    blobId: uuid("blob_id").references(() => fileBlobs.id, { onDelete: "restrict" }),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    ciNextCheckAt: timestamp("ci_next_check_at", { mode: "date", withTimezone: true }),
    ciReconcileHead: text("ci_reconcile_head"),
    ciClaimToken: text("ci_claim_token"),
    ciClaimUntil: timestamp("ci_claim_until", { mode: "date", withTimezone: true }),
    mergeabilityNextCheckAt: timestamp("mergeability_next_check_at", {
      mode: "date",
      withTimezone: true,
    }),
    mergeabilityClaimToken: text("mergeability_claim_token"),
    mergeabilityClaimUntil: timestamp("mergeability_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
    mergeabilityCheckAttempts: integer("mergeability_check_attempts").notNull().default(0),
    /** `present_file` correlation id echoed by the runtime's `AgentArtifact` signal. */
    presentId: text("present_id"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("artifacts_agent_id_idx").on(t.agentId),
    index("artifacts_present_id_idx")
      .on(t.presentId)
      .where(sql`${t.presentId} IS NOT NULL`),
    index("artifacts_ci_due_idx")
      .on(effectiveDueAtSql(t.ciNextCheckAt, t.ciRetryNotBefore), t.id)
      .where(
        sql`${t.ciNextCheckAt} IS NOT NULL AND ${t.ciClaimToken} IS NULL AND ${t.ciRetryGaveUpAt} IS NULL`,
      ),
    index("artifacts_ci_claim_idx")
      .on(t.ciClaimUntil)
      .where(sql`${t.ciClaimUntil} IS NOT NULL`),
    index("artifacts_mergeability_due_idx")
      .on(effectiveDueAtSql(t.mergeabilityNextCheckAt, t.mergeabilityRetryNotBefore), t.id)
      .where(
        sql`${t.mergeabilityNextCheckAt} IS NOT NULL AND ${t.mergeabilityClaimToken} IS NULL AND ${t.mergeabilityRetryGaveUpAt} IS NULL`,
      ),
    index("artifacts_mergeability_claim_idx")
      .on(t.mergeabilityClaimUntil)
      .where(sql`${t.mergeabilityClaimUntil} IS NOT NULL`),
    index("artifacts_blob_idx").on(t.blobId),
    index("artifacts_task_id_idx").on(t.taskId),
    unique("artifacts_task_id_id_uidx").on(t.taskId, t.id),
    unique("artifacts_project_task_id_uidx").on(t.projectId, t.taskId, t.id),
    uniqueIndex("artifacts_project_seq_uidx")
      .on(t.projectId, t.seq)
      .where(sql`${t.projectId} IS NOT NULL AND ${t.seq} IS NOT NULL`),
    index("artifacts_task_running_ci_idx").on(t.taskId, t.id)
      .where(sql`${t.type} = 'pr' AND jsonb_path_exists(
        ${t.refData},
        '$.keyvalue() ? (((@.key like_regex "^ci_") && !(@.key like_regex "_err$") && @.value == "running") || (@.key == "merge_conflict" && @.value == "checking"))'
      )`),
    index("artifacts_task_code_latest_idx")
      .on(t.taskId, t.createdAt.desc().nullsLast(), t.id.desc().nullsLast())
      .where(sql`${t.type} IN ('commit', 'branch-pushed')`),
    index("artifacts_task_pr_latest_idx")
      .on(t.taskId, t.createdAt.desc().nullsLast(), t.id.desc().nullsLast())
      .where(sql`${t.type} = 'pr'`),
    index("artifacts_forge_pr_repo_head_idx")
      .on(
        sql`(${t.refData}->'repository'->>'forgeRepoId')`,
        sql`lower(${t.refData}->>'headSha')`,
        t.taskId,
      )
      .where(sql`${t.type} = 'pr'`),
    // CI-head owner liveness: `artifactHeadShaSql` and PR-witness lookups.
    index("artifacts_forge_head_sha_idx")
      .on(
        sql`lower(CASE WHEN ${t.type} = 'pr' THEN ${t.refData}->>'headSha' ELSE ${t.refData}->>'sha' END)`,
        sql`(${t.refData}->'repository'->>'forgeRepoId')`,
      )
      .where(sql`${t.type} IN ('pr', 'branch-pushed')`),
    index("artifacts_pr_number_idx")
      .on(t.prNumber, sql`(${t.refData}->'repository'->>'forgeRepoId')`)
      .where(sql`${t.type} = 'pr'`),
  ],
);

export const eventSourceEnum = ["user", "system", "runtime", "agent"] as const;
export type EventSource = (typeof eventSourceEnum)[number];

export const events = pgTable(
  "events",
  {
    id: text("id").primaryKey(),
    followupRetryAttempts: integer("followup_retry_attempts").notNull().default(0),
    followupRetryFirstFailedAt: timestamp("followup_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    followupRetryNotBefore: timestamp("followup_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    followupRetryGaveUpAt: timestamp("followup_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    followupRetryLastError: text("followup_retry_last_error"),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    agentId: integer("agent_id").references(() => agents.id, { onDelete: "set null" }),
    channelId: uuid("channel_id").references((): AnyPgColumn => taskChannels.id, {
      onDelete: "set null",
    }),
    eventType: text("event_type").notNull(),
    source: text("source").$type<EventSource>().notNull(),
    payload: jsonb("payload").$type<EventPayloadJson>().notNull(),
    dedupeKey: text("dedupe_key"),
    /** Durable proof that this closed-success source authorized its one pending input. */
    followupInputEnqueuedAt: timestamp("followup_input_enqueued_at", {
      mode: "date",
      withTimezone: true,
    }),
    lifecycleSubjectKind: text("lifecycle_subject_kind").$type<LifecycleSubjectKind>(),
    lifecycleTaskId: text("lifecycle_task_id"),
    lifecycleAgentId: integer("lifecycle_agent_id"),
    previousLifecycleEventId: text("previous_lifecycle_event_id"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    followupRepairAt: timestamp("followup_repair_at", { mode: "date", withTimezone: true }),
    followupRepairClaimToken: text("followup_repair_claim_token"),
    followupRepairClaimUntil: timestamp("followup_repair_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (t) => [
    index("events_agent_id_idx").on(t.agentId),
    index("events_lifecycle_subject_kind_lifecycle_task_id_previous_li_idx").on(
      t.lifecycleSubjectKind,
      t.lifecycleTaskId,
      t.previousLifecycleEventId,
    ),
    index("events_lifecycle_agent_id_previous_lifecycle_event_id_idx").on(
      t.lifecycleAgentId,
      t.previousLifecycleEventId,
    ),
    index("events_followup_repair_at_idx")
      .on(effectiveDueAtSql(t.followupRepairAt, t.followupRetryNotBefore), t.id)
      .where(
        sql`${t.followupRepairAt} IS NOT NULL AND ${t.followupRepairClaimToken} IS NULL AND ${t.followupRetryGaveUpAt} IS NULL`,
      ),
    index("events_followup_repair_claim_idx")
      .on(t.followupRepairClaimUntil)
      .where(sql`${t.followupRepairClaimUntil} IS NOT NULL`),

    index("events_task_id_idx").on(t.taskId),
    // Single-row draft-provenance probe; the task_id index costs it as a scan of every task event.
    index("events_task_created_idx")
      .on(t.taskId)
      .where(sql`${t.eventType} = 'TaskCreated'`),
    unique("events_task_id_id_uidx").on(t.taskId, t.id),
    uniqueIndex("events_task_id_dedupe_key_uidx").on(t.taskId, t.dedupeKey),
    unique("events_lifecycle_task_event_uidx").on(t.lifecycleTaskId, t.id),
    unique("events_lifecycle_agent_event_uidx").on(t.lifecycleTaskId, t.lifecycleAgentId, t.id),
    unique("events_lifecycle_kind_task_event_uidx").on(
      t.lifecycleSubjectKind,
      t.lifecycleTaskId,
      t.id,
    ),
    unique("events_lifecycle_agent_id_event_uidx").on(t.lifecycleAgentId, t.id),
    uniqueIndex("events_task_lifecycle_successor_uidx")
      .on(t.lifecycleTaskId, t.previousLifecycleEventId)
      .where(sql`${t.lifecycleSubjectKind} = 'task' AND ${t.previousLifecycleEventId} IS NOT NULL`),
    uniqueIndex("events_agent_lifecycle_successor_uidx")
      .on(t.lifecycleTaskId, t.lifecycleAgentId, t.previousLifecycleEventId)
      .where(
        sql`${t.lifecycleSubjectKind} = 'agent' AND ${t.previousLifecycleEventId} IS NOT NULL`,
      ),
    uniqueIndex("events_task_lifecycle_baseline_uidx")
      .on(t.lifecycleTaskId)
      .where(sql`${t.lifecycleSubjectKind} = 'task' AND ${t.previousLifecycleEventId} IS NULL`),
    uniqueIndex("events_agent_lifecycle_baseline_uidx")
      .on(t.lifecycleTaskId, t.lifecycleAgentId)
      .where(sql`${t.lifecycleSubjectKind} = 'agent' AND ${t.previousLifecycleEventId} IS NULL`),
    check("events_id_ulid_check", sql`${t.id} ~ '^[0-7][0-9A-HJKMNP-TV-Z]{25}$'`),
    check(
      "events_lifecycle_subject_shape_check",
      sql`(
        ${t.lifecycleSubjectKind} IS NULL
        AND ${t.lifecycleTaskId} IS NULL
        AND ${t.lifecycleAgentId} IS NULL
        AND ${t.previousLifecycleEventId} IS NULL
      ) OR (
        ${t.lifecycleSubjectKind} = 'task'
        AND ${t.lifecycleTaskId} = ${t.taskId}
        AND ${t.lifecycleAgentId} IS NULL
      ) OR (
        ${t.lifecycleSubjectKind} = 'agent'
        AND ${t.lifecycleTaskId} = ${t.taskId}
        AND ${t.lifecycleAgentId} = ${t.agentId}
        AND ${t.agentId} IS NOT NULL
      )`,
    ),
    foreignKey({
      columns: [t.lifecycleSubjectKind, t.lifecycleTaskId, t.previousLifecycleEventId],
      foreignColumns: [t.lifecycleSubjectKind, t.lifecycleTaskId, t.id],
      name: "events_previous_lifecycle_event_fkey",
    }).onDelete("no action"),
    foreignKey({
      columns: [t.lifecycleAgentId, t.previousLifecycleEventId],
      foreignColumns: [t.lifecycleAgentId, t.id],
      name: "events_previous_agent_lifecycle_event_fkey",
    }).onDelete("no action"),
    // Used by `task.list` to look up the latest AgentStateChanged event per
    // agent (for the `hasAgentAskingUser` attention flag). Partial so the
    // index stays small relative to the full events table.
    index("events_agent_state_changed_latest_idx")
      .on(t.agentId, t.createdAt.desc())
      .where(sql`${t.eventType} = 'AgentStateChanged'`),
    index("events_task_nudge_cooldown_idx").on(t.taskId, sql`(${t.payload}->>'kind')`, t.id.desc())
      .where(sql`${t.eventType} = 'SystemInput'
        AND ${t.payload}->>'kind' IN ('long_idle_workers_nudge', 'stale_blocker_nudge')`),
    // Task-scoped MCP tool-call scans (`task-uncover-view`, `dream-metrics`,
    // `agent-guards`). Partial so it covers only McpToolCall rows.
    index("events_mcp_tool_call_idx")
      .on(t.taskId, t.createdAt)
      .where(sql`${t.eventType} = 'McpToolCall'`),
    // One tool's calls, e.g. the get-before-write guard's `get_memory` lookup
    // (`engine/memory/agent-guards.ts`), which BitmapAnds it with
    // `events_agent_id_idx`.
    index("events_mcp_tool_call_tool_idx")
      .on(sql`(${t.payload}->>'tool')`, t.taskId)
      .where(sql`${t.eventType} = 'McpToolCall'`),
    // Per-project dream count (`countProjectDreams`) for memory-health quiescence.
    index("events_agent_dreaming_started_idx")
      .on(t.taskId, t.createdAt)
      .where(sql`${t.eventType} = 'AgentDreamingStarted'`),
    // Staged-goal provenance by document (`goalPrivateDocumentProposalsSql`) and
    // publication attribution by document + proposal.
    index("events_goal_document_proposal_staged_idx")
      .on(sql`(${t.payload}->>'documentId')`, sql`(${t.payload}->>'proposalId')`)
      .where(sql`${t.eventType} = 'GoalDocumentProposalStaged'`),
    index("events_input_sent_created_at_idx")
      .on(t.createdAt)
      .where(sql`${t.eventType} = 'InputSent'`),
    // Backs the Messages group of the global palette (`search.everything`).
    //
    // An EXPRESSION index, not a generated `tsvector` column like
    // `tasks.search_vec`: `events` is by far the largest table and only the two
    // prose-carrying types have a `payload.text` worth indexing, so a stored
    // column would be NULL/empty on the overwhelming majority of rows. The
    // partial predicate keeps the index proportional to the chat volume rather
    // than the signal volume. `event_type` mirrors `payload.type` at every
    // write site, so predicating on the plain column (rather than a second
    // jsonb extraction) is both equivalent and cheaper to check.
    //
    // Both halves are IMMUTABLE — jsonb `->>` is, and so is `unc_search_vec`
    // (see `server/db/text-search.ts`) — which is what makes them index-legal.
    // The Messages query builds the same expression with `chatTextVec`, so the
    // two cannot drift apart.
    //
    // THE RULE FOR EXTENDING THE PREDICATE: an event type belongs in this list
    // exactly when its payload carries human-readable prose in `payload.text`.
    // Documents are indexed on `documents.search_vec` (title and body);
    // `DocumentUpdated.payload.text` is only the title and does not belong in
    // Messages. Extending the predicate IS a
    // schema change: regenerate the migration
    // (`pnpm db:generate` — it emits DROP INDEX + CREATE INDEX), and move
    // `CHAT_EVENT_TYPES` in `trpc/routers/search.ts` in the same commit, or the
    // query stops matching the index expression and seq-scans the biggest table
    // in the schema.
    index("events_chat_text_vec_idx")
      .using("gin", chatTextVec(t.payload))
      .where(sql`${t.eventType} in ('UserChat', 'AgentMessage')`),
    // Discard probe for chat search: is there a cancel naming this chat row?
    index("events_user_chat_cancelled_trigger_idx")
      .on(sql`(${t.payload}->>'triggeringEventId')`)
      .where(sql`${t.eventType} = 'UserChatCancelled'`),
    index("events_channel_idx").on(t.channelId),
  ],
);

/**
 * Analytics tombstones written by task data retention immediately before an
 * archived task group is hard-deleted (`db/analytics-archive.ts`). The task
 * delete cascades `agents` and `events`, the sole sources of the project and
 * account analytics, so the analytics-relevant facts are copied here first and
 * every analytics/health query reads `live UNION ALL archived`. Rows exist only
 * for deleted tasks, so the two sources never overlap. `task_id` deliberately
 * has no FK: the task is gone. Rows disappear with their project.
 */
export const analyticsArchivedTasks = pgTable(
  "analytics_archived_tasks",
  {
    taskId: text("task_id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
    /** Earliest analytics-activity event of the task; null when it had none. */
    firstActivityAt: timestamp("first_activity_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }),
    kind: text("kind").$type<TaskKind>(),
    source: taskSourceEnum("source"),
    validated: boolean("validated").notNull().default(false),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("analytics_archived_tasks_project_id_idx").on(t.projectId),
    index("analytics_archived_tasks_created_by_idx").on(t.createdBy),
  ],
);

/** Usage and launch facts for a retained agent; `agent_id` is the deleted `agents.id`. */
export const analyticsArchivedAgents = pgTable(
  "analytics_archived_agents",
  {
    agentId: integer("agent_id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => analyticsArchivedTasks.taskId, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull(),
    tokenUsage: jsonb("token_usage").$type<AgentTokenUsageJson>(),
    runningMs: bigint("running_ms", { mode: "number" }).notNull().default(0),
    lastSpawnAt: timestamp("last_spawn_at", { mode: "date", withTimezone: true }),
    adapterType: text("adapter_type"),
    roleIsValidator: boolean("role_is_validator"),
    roleIsCoordinator: boolean("role_is_coordinator"),
  },
  (t) => [
    index("analytics_archived_agents_task_created_idx").on(t.taskId, t.createdAt),
    check("analytics_archived_agents_running_ms_nonnegative", sql`${t.runningMs} >= 0`),
  ],
);

export const analyticsArchivedDocuments = pgTable(
  "analytics_archived_documents",
  {
    documentId: text("document_id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull(),
    archivedAt: timestamp("archived_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [index("analytics_archived_documents_project_created_idx").on(t.projectId, t.createdAt)],
);

/**
 * One memory MCP tool call per project whose memories it read: the only store
 * memory health and the memory analytics read. The MCP journal writes the rows
 * in the `McpToolCall` event's transaction (`engine/memory/memory-calls.ts`);
 * a search spanning projects writes one row per searched project. Rows outlive
 * task retention (no FK to events or tasks), leave with their project, and
 * expire 5× the project's task retention (`pruneMemoryCalls`).
 */
export const memoryCalls = pgTable(
  "memory_calls",
  {
    eventId: text("event_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id").notNull(),
    agentId: integer("agent_id"),
    tool: text("tool").notNull(),
    /** The touched memory's seq (`entityRef.memoryId`). */
    memorySeq: integer("memory_seq"),
    /** Seqs a search returned from this project, rank-ordered; `{}` for none. */
    resultSeqs: integer("result_seqs").array(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.eventId, t.projectId] }),
    // Covers the memory-health reads and search hits as index-only scans.
    index("memory_calls_project_tool_created_idx").on(
      t.projectId,
      t.tool,
      t.createdAt,
      t.memorySeq,
      t.resultSeqs,
    ),
    // The per-project expiry range `pruneMemoryCalls` reads.
    index("memory_calls_project_created_idx").on(t.projectId, t.createdAt),
  ],
);

/**
 * A retained `AgentDreamingStarted` event; `event_id` is the deleted `events.id`.
 * Keeps the dead-memory prune rotation index (`countProjectDreams`) monotonic.
 */
export const analyticsArchivedDreams = pgTable(
  "analytics_archived_dreams",
  {
    eventId: text("event_id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => analyticsArchivedTasks.taskId, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [index("analytics_archived_dreams_task_created_idx").on(t.taskId, t.createdAt)],
);

export const pendingAgentInputKindEnum = [
  "blocker_resolved",
  "worker_errored",
  "worker_exited",
  "worker_spawn_failed",
  "assignment",
  "question",
  "blocker",
  "assignment_finished",
  "question_answered",
  "blocker_cascade_ready",
  "goal_child_notice",
  "child_status_notice",
  "resume_continue_nudge",
  "memory_review",
  "incomplete_todos_nudge",
  "pre_plan_changes_nudge",
  "unsubmitted_result_nudge",
  "ci_failure_unfixed_nudge",
  "long_idle_workers_nudge",
  "stale_blocker_nudge",
  "worker_work_unintegrated_nudge",
  "workers_idle_unstopped_nudge",
  "result_accept_workers_unstopped_nudge",
  "result_accept_work_unintegrated_nudge",
  "result_accept_goal_children_nudge",
  "goal_idle_nudge",
  "goal_pending_decision_nudge",
  "run_dev_server_nudge",
  "validation_settlement",
  "plan_verdict",
  "task_assignment",
  "integration_delivery",
  "result_invalidated_notice",
  "chat_mention_notice",
  "colleague_joined_notice",
  "todo_cancelled_notice",
  "goal_replacement_notice",
  "goal_relation_notice",
  "goal_feedback_notice",
  "review_notice",
  "document_repair_notice",
  "replanning_notice",
  "user_chat",
  "handoff_return_notice",
  "memory_repair_notice",
  "document_attachment_notice",
  "document_comments",
  "plan_comments",
  "wireframe_comments",
  "code_comments",
  "git_sync_request",
  "finding_notice",
  "validation_notice",
  "git_push_request",
  "fork_failure_notice",
  "merge_conflict_notice",
  "channel_routing_notice",
  "channel_attached_notice",
  "plan_validation_findings_nudge",
  "result_validation_findings_nudge",
] as const;
export type PendingAgentInputKind = (typeof pendingAgentInputKindEnum)[number];

export interface FrozenDocumentManifestEntry {
  projectId: string;
  documentId: string;
  revisionId: string | null;
  proposalId?: string;
  ref: string;
  relativePath: string;
}

/**
 * A document attachment notice withheld because the row that carries it cites
 * the document readably. `revisionId` is the durable revision identity; the
 * trigger's ref is rebuilt from it when the notice is restored.
 */
export interface CoveredAttachmentNotice {
  trigger: {
    publicationOwner?: "creation";
    notificationId: string;
    taskId: string;
    attachmentId: string;
    documentProjectId: string;
    documentId: string;
    operation: "grant" | "advance" | "revoke" | "access";
    previousRevisionRef: string | null;
    nextRevisionRef: string | null;
  };
  revisionId: string;
}

export interface NudgeIdleBinding {
  executionGeneration: number;
  spawnIncarnationId: string;
  turnEpoch: number | null;
}

export type ReviewReminderOwner =
  | { type: "plan_round"; cycle: number; planId: string; roundId: string }
  | { type: "result_round"; cycle: number; resultId: string; attemptId: string; roundId: string }
  | {
      type: "worker_integration";
      cycle: number;
      reopenedEventId: string | null;
      subject:
        | { type: "plan"; planId: string }
        | { type: "result"; attemptId: string }
        | { type: "cycle" };
    };

/** Eligibility facts persisted with a runtime input and checked under owner locks. */
export interface InputTransportAttempt {
  taskId: string;
  agentId: number;
  deadline: string;
  verdict?: "started" | "dropped";
  phase: "pre_frame" | "possible_send";
  runtimeId: string;
  executionGeneration: number;
  incarnation: string;
  attemptId: string;
  pendingId: string;
}

export type PendingInputDispatchGuard =
  | {
      kind: "integration_input";
      slotId: string | null;
      deliveryId: string;
      staged: boolean;
      scalarRequeue?: true;
      prior?: InputTransportAttempt;
      attempt?: InputTransportAttempt;
    }
  | {
      kind: "forge_assignment";
      deliveryId: string;
      executionGeneration: number;
      attempt?: InputTransportAttempt;
    }
  | { kind: "git_push_remote_head_moved"; cycle: number; coordinatorAgentId: number; epoch: number }
  | {
      kind: "nudge";
      nudgeKind: string;
      owner?: ReviewReminderOwner;
      /**
       * The Idle observation this reminder answers. Once the agent moves past
       * it the reminder is moot: dispatch drops it, the incarnation's exit
       * drops it, and it never demands a start.
       */
      idle?: NudgeIdleBinding;
    }
  | {
      /**
       * A `stale_blocker_nudge`'s listed blocker todos. Delivery sends only
       * the ones still open and unhandled, and drops the reminder when none are.
       */
      kind: "stale_blocker";
      blockerTodoIds: string[];
    }
  | {
      /**
       * A nudge written for a member's refused Result acceptance. It is moot
       * once `attemptId` no longer owns the task's Result review in `cycle`.
       */
      kind: "result_acceptance_refusal";
      cycle: number;
      attemptId: string;
    }
  | {
      kind: "dream";
      executionGeneration: number;
      spawnIncarnationId: string;
      dreamingRequestedAt: string;
      dormancyStartedAt?: string;
      phaseChangedAt?: string;
    };

export interface MemoryConflictMaterialization {
  heads: { stageId: string; revision: number; seq: number }[];
  incarnationId: string | null;
  executionGeneration: number | null;
  status: "materializing" | "materialized";
  attempts: number;
  ackedBatches: string[];
  lastError?: string | null;
}

/** Durable runtime-input outbox. Claimed rows remain until their turn starts. */
export const pendingAgentInputs = pgTable(
  "pending_agent_inputs",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    targetAgentId: integer("target_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    payload: text("payload").notNull(),
    /** Discriminator for dedup / staleness decisions. */
    kind: text("kind").$type<PendingAgentInputKind>().notNull(),
    /** Optional ref (todo id, message id, commit sha) — used for per-event dedup. */
    refId: text("ref_id"),
    /** Exact document files that must materialize before this frozen input is sent. */
    documentManifest: jsonb("document_manifest").$type<readonly FrozenDocumentManifestEntry[]>(),
    /** Attachment notices this row stands in for; restored if the row leaves the queue unsent on its own. */
    coveredAttachmentNotices: jsonb("covered_attachment_notices").$type<
      readonly CoveredAttachmentNotice[]
    >(),
    /** Conflict files are a prerequisite; this never changes payload/contentHash. */
    materialization: jsonb("materialization").$type<MemoryConflictMaterialization>(),
    /** Chat attempt and recipient owning this delivery. */
    chatOrigin: jsonb("chat_origin").$type<ChatInputOrigin>(),
    /** Opaque event id of the UserChat that triggered this delivery. Echoed back in InputSent for client-side pending-bubble correlation. */
    triggeringEventId: text("triggering_event_id"),
    /** Control-plane dedup identity for durable at-least-once system notices. */
    notificationId: text("notification_id"),
    integrationDeliveryId: uuid("integration_delivery_id"),
    /** Direct child whose live goal relation authorizes this notice. */
    sourceChildTaskId: text("source_child_task_id").references(() => tasks.id, {
      onDelete: "no action",
    }),
    /** SendInput must be followed by an exact-turn interrupt when a live turn accepts this row. */
    interruptAfterInput: boolean("interrupt_after_input").notNull().default(false),
    dispatchClaimedAt: timestamp("dispatch_claimed_at", { mode: "date", withTimezone: true }),
    deliveryAttemptId: text("delivery_attempt_id"),
    sentSpawnIncarnationId: text("sent_spawn_incarnation_id"),
    /** SHA-256 dedup identity for system-generated input. Conversation input leaves it null. */
    contentHash: text("content_hash"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    dispatchGuard: jsonb("dispatch_guard").$type<PendingInputDispatchGuard>(),
  },
  (t) => [
    index("pending_agent_inputs_target_unclaimed_idx")
      .on(t.targetAgentId, t.taskId)
      .where(sql`${t.dispatchClaimedAt} IS NULL`),
    index("pending_agent_inputs_target_lost_claim_idx")
      .on(t.targetAgentId, t.sentSpawnIncarnationId, t.dispatchClaimedAt)
      .where(sql`${t.dispatchClaimedAt} IS NOT NULL`),
    index("pending_agent_inputs_target_created_id_idx").on(t.targetAgentId, t.createdAt, t.id),
    index("pending_agent_inputs_task_id_idx").on(t.taskId),
    index("pending_agent_inputs_closed_orphan_candidates_idx")
      .on(t.integrationDeliveryId, t.taskId, t.id)
      .where(sql`coalesce(${t.notificationId}, '') NOT LIKE 'first-start-assignment:%'`),
    index("pending_agent_inputs_integration_delivery_idx").on(t.integrationDeliveryId),
    index("pending_agent_inputs_source_child_task_id_idx").on(t.sourceChildTaskId),
    uniqueIndex("pending_agent_inputs_notification_uidx")
      .on(t.notificationId)
      .where(sql`${t.notificationId} IS NOT NULL`),
    uniqueIndex("pending_agent_inputs_delivery_attempt_uidx")
      .on(t.deliveryAttemptId)
      .where(sql`${t.deliveryAttemptId} IS NOT NULL`),
    uniqueIndex("pending_agent_inputs_content_hash_uidx")
      .on(t.targetAgentId, t.contentHash)
      .where(sql`${t.contentHash} IS NOT NULL`),
    check(
      "pending_agent_inputs_payload_bytes_check",
      sql`octet_length(${t.payload}) <= ${sqlIntegerLiteral(PENDING_AGENT_INPUT_MAX_PAYLOAD_BYTES)}`,
    ),
    check(
      "pending_agent_inputs_dispatch_claim_shape_check",
      sql`(${t.dispatchClaimedAt} IS NULL AND ${t.deliveryAttemptId} IS NULL AND ${t.sentSpawnIncarnationId} IS NULL) OR (${t.dispatchClaimedAt} IS NOT NULL AND ${t.deliveryAttemptId} IS NOT NULL AND ${t.sentSpawnIncarnationId} IS NOT NULL)`,
    ),
    check(
      "pending_agent_inputs_goal_child_shape_check",
      sql`(${t.kind} IN ('goal_child_notice', 'child_status_notice')) = (${t.sourceChildTaskId} IS NOT NULL)`,
    ),
  ],
);

/** Runtime retractions survive task and agent deletion until their exact copy is settled. */
export const pendingInputCancellations = pgTable(
  "pending_input_cancellations",
  {
    id: text("id").primaryKey(),
    agentId: integer("agent_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    spawnIncarnationId: text("spawn_incarnation_id").notNull(),
    deliveryAttemptId: text("delivery_attempt_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    lastError: text("last_error"),
  },
  (t) => [
    index("pending_input_cancellations_expiry_idx").on(t.createdAt, t.id),
    index("pending_input_cancellations_agent_idx").on(t.agentId),
    uniqueIndex("pending_input_cancellations_delivery_attempt_uidx").on(t.deliveryAttemptId),
    index("pending_input_cancellations_runtime_id_idx").on(t.runtimeId),
    index("pending_input_cancellations_runtime_pending_idx")
      .on(t.runtimeId, t.nextAttemptAt)
      .where(sql`${t.claimToken} IS NULL`),
    index("pending_input_cancellations_runtime_lease_idx")
      .on(t.runtimeId, t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check(
      "pending_input_cancellations_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    check("pending_input_cancellations_attempt_count_check", sql`${t.attemptCount} >= 0`),
  ],
);

/** Linked child provenance is retained independently of development handoff returns. */
export const taskChildAdmissions = pgTable(
  "task_child_admissions",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    parentTaskId: text("parent_task_id").references(() => tasks.id, { onDelete: "set null" }),
    childTaskId: text("child_task_id").references(() => tasks.id, { onDelete: "set null" }),
    sourceProjectId: text("source_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    targetProjectId: text("target_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    parentTaskIdentity: text("parent_task_identity").notNull(),
    childTaskIdentity: text("child_task_identity").notNull(),
    sourceProjectIdentity: text("source_project_identity").notNull(),
    targetProjectIdentity: text("target_project_identity").notNull(),
    childNumber: integer("child_number").notNull(),
    targetLabelHistory: jsonb("target_label_history")
      .$type<HandoffTargetLabelInterval[]>()
      .notNull(),
    tombstoneState: text("tombstone_state")
      .$type<"source_deleted" | "target_deleted">()
      .generatedAlwaysAs(
        sql`CASE WHEN source_project_id IS NULL OR parent_task_id IS NULL THEN 'source_deleted' WHEN target_project_id IS NULL OR child_task_id IS NULL THEN 'target_deleted' ELSE NULL END`,
      ),
    principalUserId: text("principal_user_id").notNull(),
    admissionSource: jsonb("admission_source").$type<ChildAdmissionSource>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    uniqueIndex("task_child_admissions_child_uidx").on(t.childTaskIdentity),
    index("task_child_admissions_parent_idx").on(t.parentTaskIdentity),
    index("task_child_admissions_link_idx").on(t.sourceProjectIdentity, t.targetProjectIdentity),
    index("task_child_admissions_parent_task_idx").on(t.parentTaskId),
    index("task_child_admissions_child_task_idx").on(t.childTaskId),
  ],
);

/** Durable delegation history. Current authority always comes from the live link and principal. */
export const taskHandoffs = pgTable(
  "task_handoffs",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    sourceProjectId: text("source_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    targetProjectId: text("target_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    sourceProjectIdentity: text("source_project_identity").notNull(),
    targetProjectIdentity: text("target_project_identity").notNull(),
    sourceTaskId: text("source_task_id").references(() => tasks.id, { onDelete: "set null" }),
    targetTaskId: text("target_task_id").references(() => tasks.id, { onDelete: "set null" }),
    tombstoneState: text("tombstone_state")
      .$type<"source_deleted" | "target_deleted">()
      .generatedAlwaysAs(
        sql`CASE WHEN source_project_id IS NULL OR source_task_id IS NULL THEN 'source_deleted' WHEN target_project_id IS NULL OR target_task_id IS NULL THEN 'target_deleted' ELSE NULL END`,
      ),
    sourceTaskIdentity: text("source_task_identity").notNull(),
    targetTaskIdentity: text("target_task_identity").notNull(),
    sourceCoordinatorAgentId: integer("source_coordinator_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    principalUserId: text("principal_user_id").notNull(),
    principalAdmission: loopHistoryJsonb("principalAdmission")("principal_admission")
      .$type<{ sourceTaskId: string; loopRevisionId: string | null }>()
      .notNull(),
    callerKey: text("caller_key").notNull(),
    originLogicalKey: text("origin_logical_key"),
    targetNumber: integer("target_number").notNull(),
    targetProjectSlug: text("target_project_slug").notNull(),
    targetLabelHistory: jsonb("target_label_history").$type<HandoffTargetLabelInterval[]>(),
    targetTitle: text("target_title").notNull(),
    queued: boolean("queued").notNull(),
    progressPhase: text("progress_phase").$type<"queued" | "started">().notNull().default("queued"),
    noticeDueAt: timestamp("notice_due_at", { withTimezone: true }).defaultNow(),
    noticePhase: text("notice_phase").$type<"queued" | "started" | "terminal">(),
    noticeExemption: text("notice_exemption"),
    terminalStatus: text("terminal_status").$type<"completed" | "cancelled" | "failed">(),
    terminalCycle: integer("terminal_cycle"),
    terminalTransitionId: text("terminal_transition_id"),
    terminalResult: jsonb("terminal_result").$type<{
      attemptId: string | null;
      summary: string;
    }>(),
    returnState: text("return_state").$type<
      "admitted" | "enqueued" | "consumed" | "removed_before_consumption" | "exempted"
    >(),
    pendingInputId: text("pending_input_id"),
    deliveryAttemptId: text("delivery_attempt_id"),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    removalReason: text("removal_reason"),
    reopenEventId: text("reopen_event_id"),
    reopenOwnerAgentId: integer("reopen_owner_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    returnTranscriptEventId: text("return_transcript_event_id"),
    coordinatorExemption: text("coordinator_exemption"),
    coordinatorClaimToken: text("coordinator_claim_token"),
    coordinatorClaimUntil: timestamp("coordinator_claim_until", { withTimezone: true }),
    coordinatorNextAttemptAt: timestamp("coordinator_next_attempt_at", { withTimezone: true }),
    coordinatorAttempts: integer("coordinator_attempts").notNull().default(0),
    coordinatorLastError: text("coordinator_last_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("task_handoffs_target_task_id_idx").on(t.targetTaskId),
    index("task_handoffs_source_coordinator_agent_id_idx").on(t.sourceCoordinatorAgentId),
    index("task_handoffs_reopen_owner_agent_id_idx").on(t.reopenOwnerAgentId),
    uniqueIndex("task_handoffs_source_key_uidx").on(t.accountId, t.sourceTaskIdentity, t.callerKey),
    uniqueIndex("task_handoffs_target_uidx").on(t.targetTaskIdentity),
    index("task_handoffs_source_idx").on(t.sourceTaskId),
    index("task_handoffs_coordinator_due_idx")
      .on(t.coordinatorNextAttemptAt)
      .where(
        sql`${t.returnState} IN ('admitted', 'enqueued', 'removed_before_consumption') AND ${t.coordinatorNextAttemptAt} IS NOT NULL`,
      ),
    index("task_handoffs_notice_due_idx")
      .on(t.noticeDueAt)
      .where(sql`${t.noticeDueAt} IS NOT NULL`),
    index("task_handoffs_missing_target_idx")
      .on(t.targetTaskId, t.id)
      .where(sql`${t.terminalTransitionId} IS NULL`),
    index("task_handoffs_target_deleted_pending_idx")
      .on(t.tombstoneState, t.id)
      .where(
        sql`${t.returnState} IN ('admitted', 'enqueued', 'removed_before_consumption') AND ${t.noticeExemption} IS DISTINCT FROM 'target_deleted'`,
      ),
    check("task_handoffs_progress_check", sql`${t.progressPhase} IN ('queued', 'started')`),
    check(
      "task_handoffs_return_check",
      sql`${t.returnState} IS NULL OR ${t.returnState} IN ('admitted', 'enqueued', 'consumed', 'removed_before_consumption', 'exempted')`,
    ),
    check(
      "task_handoffs_terminal_check",
      sql`${t.terminalStatus} IS NULL OR ${t.terminalStatus} IN ('completed', 'cancelled', 'failed')`,
    ),
  ],
);

/**
 * User-issued Personal Access Tokens for client-MCP access.
 * Each token is backed by a dedicated manager agent row on the user's manager task.
 * The raw token is never stored — only the SHA-256 hash.
 */
export const userApiTokens = pgTable(
  "user_api_tokens",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Dedicated manager agent row for this PAT (never shared with the UI chat agent). */
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    label: text("label").notNull(),
    /** Fixed prefix segment of the raw token, e.g. "unc_pat_". */
    tokenPrefix: text("token_prefix").notNull(),
    /** Last 4 chars of the raw token, for display only. */
    tokenLastFour: varchar("token_last_four", { length: 4 }).notNull(),
    /** SHA-256 hex digest of the raw token. Unique — used for lookups. */
    tokenHash: text("token_hash").notNull().unique(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { mode: "date", withTimezone: true }),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("user_api_tokens_agent_id_idx").on(t.agentId),
    index("user_api_tokens_user_id_idx").on(t.userId),
    index("user_api_tokens_account_id_idx").on(t.accountId),
    index("user_api_tokens_project_id_idx").on(t.projectId),
  ],
);

/**
 * Web Push subscriptions registered by a user's browser/device.
 * Each subscription is uniquely identified by its endpoint URL.
 * A user may have multiple active subscriptions (one per device/browser).
 */
export const userPushSubscriptions = pgTable(
  "user_push_subscriptions",
  {
    id: text("id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    /** Push endpoint URL provided by the browser's push service. */
    endpoint: text("endpoint").notNull(),
    /** Admitted browser origin; null represents the canonical app origin. */
    origin: text("origin"),
    /** ECDH public key from the PushSubscription (base64url). */
    p256dh: text("p256dh").notNull(),
    /** App-secret envelope for the PushSubscription authentication secret. */
    auth: text("auth_ciphertext").notNull(),
    /** Optional user-agent string to label the device in settings UI. */
    userAgent: text("user_agent"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { mode: "date", withTimezone: true }),
  },
  (t) => [unique("user_push_subscriptions_user_endpoint_uidx").on(t.userId, t.endpoint)],
);

export const userNotifications = pgTable(
  "user_notifications",
  {
    id: text("id").primaryKey(),
    conditionCheckRetryAttempts: integer("condition_check_retry_attempts").notNull().default(0),
    conditionCheckRetryFirstFailedAt: timestamp("condition_check_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    conditionCheckRetryNotBefore: timestamp("condition_check_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    conditionCheckRetryGaveUpAt: timestamp("condition_check_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    conditionCheckRetryLastError: text("condition_check_retry_last_error"),
    pushRetryAttempts: integer("push_retry_attempts").notNull().default(0),
    pushRetryFirstFailedAt: timestamp("push_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    pushRetryNotBefore: timestamp("push_retry_not_before", { mode: "date", withTimezone: true }),
    pushRetryGaveUpAt: timestamp("push_retry_gave_up_at", { mode: "date", withTimezone: true }),
    pushRetryLastError: text("push_retry_last_error"),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    severity: text("severity").$type<NotificationSeverity>().notNull(),
    category: text("category").$type<NotificationCategory>().notNull(),
    subjectRef: text("subject_ref").notNull(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    url: text("url").notNull(),
    state: text("state").$type<"pending" | "acked" | "resolved">().notNull().default("pending"),
    pushDueAt: timestamp("push_due_at", { mode: "date", withTimezone: true }),
    pushStatus: text("push_status")
      .$type<"queued" | "sent" | "suppressed" | "failed">()
      .notNull()
      .default("queued"),
    pushAttempts: integer("push_attempts").notNull().default(0),
    pushClaimToken: text("push_claim_token"),
    pushClaimedUntil: timestamp("push_claimed_until", { mode: "date", withTimezone: true }),
    pushLastError: text("push_last_error"),
    pushedAt: timestamp("pushed_at", { mode: "date", withTimezone: true }),
    closedAt: timestamp("closed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .default(MILLISECOND_NOW),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .default(MILLISECOND_NOW),
    conditionCheckAt: timestamp("condition_check_at", { mode: "date", withTimezone: true }),
    conditionCheckClaimToken: text("condition_check_claim_token"),
    conditionCheckClaimUntil: timestamp("condition_check_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (t) => [
    index("user_notifications_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
    index("user_notifications_task_id_idx").on(t.taskId),
    index("user_notifications_condition_check_at_idx")
      .on(effectiveDueAtSql(t.conditionCheckAt, t.conditionCheckRetryNotBefore), t.id)
      .where(
        sql`${t.conditionCheckAt} IS NOT NULL AND ${t.conditionCheckClaimToken} IS NULL AND ${t.conditionCheckRetryGaveUpAt} IS NULL`,
      ),
    index("user_notifications_condition_check_claim_idx")
      .on(t.conditionCheckClaimUntil)
      .where(sql`${t.conditionCheckClaimUntil} IS NOT NULL`),

    uniqueIndex("user_notifications_pending_episode_idx")
      .on(t.userId, t.taskId, t.severity)
      .where(sql`${t.state} = 'pending'`),
    index("user_notifications_user_state_idx").on(t.userId, t.state),
    index("user_notifications_pending_subject_idx")
      .on(pendingNotificationSubjectSql(t.state, t.subjectRef))
      .where(sql`${pendingNotificationSubjectSql(t.state, t.subjectRef)} IS NOT NULL`),
    index("user_notifications_pending_reconcile_idx")
      .on(t.id)
      .where(sql`${t.state} = 'pending'`),
    index("user_notifications_push_due_idx")
      .on(
        pendingNotificationDeadlineSql(
          t.state,
          sql`greatest(${t.pushDueAt}, ${t.pushRetryNotBefore})`,
        ),
        t.id,
      )
      .where(
        sql`${t.pushStatus} = 'queued' AND ${t.pushRetryGaveUpAt} IS NULL AND ${t.pushClaimToken} IS NULL AND ${t.pushDueAt} IS NOT NULL
          AND (${pendingNotificationDeadlineSql(t.state, sql`greatest(${t.pushDueAt}, ${t.pushRetryNotBefore})`)}) IS NOT NULL`,
      ),
    index("user_notifications_push_claim_expiry_idx")
      .on(pendingNotificationDeadlineSql(t.state, t.pushClaimedUntil))
      .where(
        sql`${t.pushStatus} = 'queued' AND ${t.pushRetryGaveUpAt} IS NULL AND ${t.pushClaimToken} IS NOT NULL
          AND (${pendingNotificationDeadlineSql(t.state, t.pushClaimedUntil)}) IS NOT NULL`,
      ),
    check("user_notifications_attempts_check", sql`${t.pushAttempts} >= 0`),
    check(
      "user_notifications_lease_check",
      sql`(${t.pushClaimToken} IS NULL) = (${t.pushClaimedUntil} IS NULL)`,
    ),
    check("user_notifications_state_check", sql`${t.state} IN ('pending','acked','resolved')`),
    check("user_notifications_severity_check", sql`${t.severity} IN ('amber','green','red')`),
    check(
      "user_notifications_push_status_check",
      sql`${t.pushStatus} IN ('queued','sent','suppressed','failed')`,
    ),
  ],
);

export const uploads = pgTable(
  "uploads",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    draftId: text("draft_id"),
    /** Null for files ingested by an external provider rather than a signed-in human. */
    uploadedBy: text("uploaded_by").references(() => users.id, { onDelete: "set null" }),
    filename: text("filename").notNull(),
    blobId: uuid("blob_id")
      .notNull()
      .references(() => fileBlobs.id, { onDelete: "restrict" }),
    sizeBytes: integer("size_bytes").notNull(),
    mimeType: text("mime_type").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    /**
     * Set when a setup save removed the upload's last pill from brief/content.
     * Hidden from listings, still readable; a save that references it again
     * clears it. First start deletes still-detached uploads.
     */
    detachedAt: timestamp("detached_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("uploads_task_id_idx").on(t.taskId),
    index("uploads_blob_idx").on(t.blobId),
    index("uploads_project_task_idx").on(t.projectId, t.taskId),
    index("uploads_project_draft_idx").on(t.projectId, t.draftId),
    unique("uploads_project_task_id_uidx").on(t.projectId, t.taskId, t.id),
    check("uploads_scope_chk", sql`(${t.taskId} IS NOT NULL) <> (${t.draftId} IS NOT NULL)`),
  ],
);

export const userProjectRuntimePrefs = pgTable(
  "user_project_runtime_prefs",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    runtimeId: text("runtime_id").notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.projectId] })],
);

/**
 * One user's manual "up next" membership for one project's left-sidebar Tasks
 * pane.
 *
 * A planning preference kept per user: nothing in the engine, scheduler or
 * task-state projection reads it. It is not a column on `tasks`, so one
 * person's planning never changes anybody else's sidebar.
 *
 * Membership here is only the MANUAL half of the group. A running, errored or
 * otherwise started task is up next automatically, derived on the client from
 * the card it already holds — see `isAutoUpNext` in `app-sidebar-left.tsx`.
 * The group has no stored order: the pane sorts it by task number. Rows
 * cascade away with the user, the project, or the task.
 */
export const userTaskUpNext = pgTable(
  "user_task_up_next",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("user_task_up_next_task_id_idx").on(t.taskId),
    primaryKey({ columns: [t.userId, t.taskId] }),
    index("user_task_up_next_user_project_idx").on(t.userId, t.projectId),
  ],
);

export const taskParticipantRoleEnum = pgEnum("task_participant_role", ["owner", "participant"]);

export const taskParticipants = pgTable(
  "task_participants",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: taskParticipantRoleEnum("role").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.userId] }),
    index("task_participants_user_idx").on(t.userId),
  ],
);

/**
 * The `text_seq` of a task one user has seen, written only by the task page
 * (`taskSeen.mark`) and by the creating UI paths. The Tasks pane shows a
 * `setup` draft as unseen when this row is missing or `tasks.text_seq` is
 * greater than `seen_seq`.
 */
export const userTaskSeen = pgTable(
  "user_task_seen",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    seenSeq: integer("seen_seq").notNull(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("user_task_seen_task_id_idx").on(t.taskId),
    primaryKey({ columns: [t.userId, t.taskId] }),
  ],
);

/**
 * Project vocabulary for grouping backlog drafts in the left sidebar's Tasks
 * pane, shaped like `document_kinds` plus a user-ordered `position`. Tasks point
 * at a label by id (`tasks.label_id`), so a label can be renamed freely. The
 * description is for agents; no MCP tool reads or writes labels yet.
 */
export const taskLabels = pgTable(
  "task_labels",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    description: text("description").notNull(),
    position: integer("position").notNull().default(0),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("task_labels_project_name_uidx").on(t.projectId, t.name),
    index("task_labels_project_position_idx").on(t.projectId, t.position),
  ],
);

/**
 * One user's open/closed state for a left-sidebar group in one project. Shared
 * by the Tasks pane label groups (`label:<labelId>`) and the Docs pane groups
 * (`doc-kind:<kindName>`, `doc-tasks`). No row means the group's default:
 * labels and kinds are open, `doc-tasks` is closed. Keys name rows of other
 * tables without a foreign key, so `taskLabel.delete` and
 * `document.deleteKind` delete their rows.
 */
export const userSidebarFolds = pgTable(
  "user_sidebar_folds",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    groupKey: text("group_key").notNull(),
    open: boolean("open").notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.projectId, t.groupKey] })],
);

/**
 * A user muting one global notice (`lib/notices.ts`) until the end of their
 * local day.
 *
 * `mutedUntil` is the expiry instant rather than a dismissal timestamp plus a
 * duration, because "end of today" depends on the dismisser's timezone — only
 * the client knows it, so it computes the deadline once and the server clamps
 * and stores it.
 *
 * Rows are keyed by a notice key derived from user-visible data, so
 * `user.dismissNotice` validates the key against built-in and registered notice
 * kinds and the caller's active org before writing; the table cannot become free
 * user-controlled storage. Nothing prunes it deliberately: rows are tiny and cascade away with
 * the user.
 */
export const noticeDismissals = pgTable(
  "notice_dismissals",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    noticeKey: text("notice_key").notNull(),
    /**
     * The condition shape that was dismissed. A different one re-raises the
     * notice immediately, without waiting for the mute to lapse.
     */
    fingerprint: text("fingerprint").notNull(),
    mutedUntil: timestamp("muted_until", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.noticeKey] })],
);

/**
 * The authoritative composite task-state snapshot.
 */
export const taskStates = pgTable(
  "task_states",
  {
    taskId: text("task_id")
      .primaryKey()
      .references(() => tasks.id, { onDelete: "cascade" }),
    lifecycleVersion: integer("lifecycle_version").notNull(),
    cycle: integer("cycle").notNull(),
    phase: text("phase").$type<TaskPhase>().notNull(),
    outcome: text("outcome").$type<TaskOutcome>(),
    /** `closure.outcome` is identical to `outcome`, so only its cause is stored. */
    closureCause: text("closure_cause").$type<TaskClosureCause>(),
    planGate: text("plan_gate").$type<PlanGate>().notNull(),
    assessMode: text("assess_mode").$type<AssessMode>().notNull(),
    pausedAt: timestamp("paused_at", { mode: "date", withTimezone: true }),
    pausedBy: text("paused_by"),
    phaseChangedAt: timestamp("phase_changed_at", { mode: "date", withTimezone: true }).notNull(),
    finishedAt: timestamp("finished_at", { mode: "date", withTimezone: true }),
    /** Head of this task's immutable lifecycle chain. */
    lastLifecycleEventId: text("last_lifecycle_event_id").notNull(),
    lastLifecycleSubjectKind: text("last_lifecycle_subject_kind").$type<"task">().notNull(),
    projectionUpdatedAt: timestamp("projection_updated_at", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (t) => [
    index("task_states_phase_idx").on(t.phase),
    check("task_states_lifecycle_version_check", sql`${t.lifecycleVersion} >= 1`),
    check("task_states_cycle_check", sql`${t.cycle} >= 1`),
    check("task_states_pause_pair_check", sql`(${t.pausedAt} IS NULL) = (${t.pausedBy} IS NULL)`),
    check(
      "task_states_closed_unpaused_check",
      sql`${t.phase} <> 'closed' OR ${t.pausedAt} IS NULL`,
    ),
    check(
      "task_states_phase_outcome_check",
      sql`(${t.phase} = 'closed') = (${t.outcome} IS NOT NULL)`,
    ),
    check(
      "task_states_outcome_closure_cause_check",
      sql`(${t.outcome} IS NOT NULL) = (${t.closureCause} IS NOT NULL)`,
    ),
    check(
      "task_states_outcome_finished_at_check",
      sql`(${t.outcome} IS NOT NULL) = (${t.finishedAt} IS NOT NULL)`,
    ),
    check("task_states_lifecycle_cursor_shape_check", sql`${t.lastLifecycleSubjectKind} = 'task'`),
    foreignKey({
      columns: [t.lastLifecycleSubjectKind, t.taskId, t.lastLifecycleEventId],
      foreignColumns: [events.lifecycleSubjectKind, events.lifecycleTaskId, events.id],
      name: "task_states_last_lifecycle_event_fkey",
    }).onDelete("no action"),
  ],
);

/** Durable predecessor proof and admitted successor capacity for a user pause. */
export const taskAgentResumeOwners = pgTable(
  "task_agent_resume_owners",
  {
    id: text("id").primaryKey(),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    runtimeId: text("runtime_id")
      .notNull()
      .references(() => runtimes.id, { onDelete: "cascade" }),
    mode: text("mode").$type<"continue" | "rearm">().notNull(),
    state: text("state").$type<"remembered" | "admitted" | "launching">().notNull(),
    predecessorExecutionGeneration: integer("predecessor_execution_generation").notNull(),
    predecessorSpawnIncarnationId: text("predecessor_spawn_incarnation_id"),
    stopEffectId: text("stop_effect_id"),
    stopProvenAt: timestamp("stop_proven_at", { mode: "date", withTimezone: true }),
    stopProofId: text("stop_proof_id"),
    demandAt: timestamp("demand_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    demandOrderId: text("demand_order_id").notNull(),
    acceptedLaunch: jsonb("accepted_launch").$type<JsonObject>(),
    admittedCommandId: text("admitted_command_id"),
    admittedAt: timestamp("admitted_at", { mode: "date", withTimezone: true }),
    successorExecutionGeneration: integer("successor_execution_generation"),
    successorSpawnIncarnationId: text("successor_spawn_incarnation_id"),
    launchEffectId: text("launch_effect_id"),
    continueNotificationId: text("continue_notification_id").notNull(),
    continueInputEnqueuedAt: timestamp("continue_input_enqueued_at", {
      mode: "date",
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("task_agent_resume_owners_agent_uidx").on(t.agentId),
    index("task_agent_resume_owners_task_idx").on(t.taskId),
    index("task_agent_resume_owners_admitted_runtime_idx")
      .on(t.runtimeId, t.agentId)
      .where(sql`${t.state} IN ('admitted','launching')`),
    check("task_agent_resume_owners_mode_check", sql`${t.mode} IN ('continue','rearm')`),
    check(
      "task_agent_resume_owners_state_check",
      sql`${t.state} IN ('remembered','admitted','launching')`,
    ),
    check(
      "task_agent_resume_owners_proof_pair_check",
      sql`(${t.stopProvenAt} IS NULL) = (${t.stopProofId} IS NULL)`,
    ),
    check(
      "task_agent_resume_owners_admission_check",
      sql`(${t.state} = 'remembered' AND ${t.admittedAt} IS NULL AND ${t.admittedCommandId} IS NULL) OR (${t.state} IN ('admitted','launching') AND ${t.admittedAt} IS NOT NULL AND ${t.admittedCommandId} IS NOT NULL)`,
    ),
    check(
      "task_agent_resume_owners_successor_check",
      sql`${t.state} <> 'launching' OR (${t.successorExecutionGeneration} IS NOT NULL AND ${t.successorSpawnIncarnationId} IS NOT NULL AND ${t.launchEffectId} IS NOT NULL)`,
    ),
  ],
);

/** A shared validator process may be blocked by more than its own task. */
export const taskAgentPauseScopes = pgTable(
  "task_agent_pause_scopes",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    pauseEventId: text("pause_event_id")
      .notNull()
      .references(() => events.id),
    resumeOwnerId: text("resume_owner_id")
      .notNull()
      .references(() => taskAgentResumeOwners.id, { onDelete: "cascade" }),
  },
  (t) => [
    index("task_agent_pause_scopes_pause_event_fk_idx").on(t.pauseEventId),
    primaryKey({ columns: [t.taskId, t.resumeOwnerId] }),
    index("task_agent_pause_scopes_owner_idx").on(t.resumeOwnerId),
  ],
);

/** SIMPLE fork cancellation audit and aggregate Resume-notice ownership. */
export const taskPauseForkCancellations = pgTable(
  "task_pause_fork_cancellations",
  {
    pauseEventId: text("pause_event_id")
      .notNull()
      .references(() => events.id),
    rootAttemptId: text("root_attempt_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    wireName: text("wire_name").notNull(),
    reason: text("reason").notNull().default("cancelled: task paused"),
    notificationId: text("notification_id"),
    noticeEnqueuedAt: timestamp("notice_enqueued_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("task_pause_fork_cancellations_agent_fk_idx").on(t.agentId),
    primaryKey({ columns: [t.pauseEventId, t.rootAttemptId] }),
    index("task_pause_fork_cancellations_task_idx").on(t.taskId),
    check(
      "task_pause_fork_cancellations_reason_check",
      sql`${t.reason} = 'cancelled: task paused'`,
    ),
    check(
      "task_pause_fork_cancellations_notice_pair_check",
      sql`(${t.notificationId} IS NULL) = (${t.noticeEnqueuedAt} IS NULL)`,
    ),
  ],
);

/** Replay-derived exact dormant owner. Lifecycle-chain replay can rebuild this projection. */
export const taskDormantEpisodeOwners = pgTable(
  "task_dormant_episode_owners",
  {
    taskId: text("task_id")
      .primaryKey()
      .references(() => tasks.id, { onDelete: "cascade" }),
    dormantEventId: text("dormant_event_id").notNull(),
    returnPhase: text("return_phase").$type<"execute" | "assess">().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.taskId, t.dormantEventId],
      foreignColumns: [events.lifecycleTaskId, events.id],
      name: "task_dormant_episode_owners_event_fkey",
    }).onDelete("no action"),
    check(
      "task_dormant_episode_owners_return_phase_check",
      sql`${t.returnPhase} IN ('execute', 'assess')`,
    ),
  ],
);

/** One canonical process/input owner for each reopened follow-up cycle. */
export const taskFollowupCycleOwners = pgTable(
  "task_followup_cycle_owners",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    cycle: integer("cycle").notNull(),
    agentId: integer("agent_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    branchName: text("branch_name").notNull(),
    closedEventId: text("closed_event_id").notNull(),
    reopenedEventId: text("reopened_event_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("task_followup_cycle_owners_closed_event_fk_idx").on(t.taskId, t.closedEventId),
    index("task_followup_cycle_owners_reopened_event_fk_idx").on(t.taskId, t.reopenedEventId),
    index("task_followup_cycle_owners_task_agent_fk_idx").on(t.taskId, t.agentId),
    primaryKey({ columns: [t.taskId, t.cycle] }),
    foreignKey({
      columns: [t.taskId, t.agentId],
      foreignColumns: [agents.taskId, agents.id],
      name: "task_followup_cycle_owners_task_agent_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.taskId, t.closedEventId],
      foreignColumns: [events.lifecycleTaskId, events.id],
      name: "task_followup_cycle_owners_closed_event_fkey",
    }).onDelete("no action"),
    foreignKey({
      columns: [t.taskId, t.reopenedEventId],
      foreignColumns: [events.lifecycleTaskId, events.id],
      name: "task_followup_cycle_owners_reopened_event_fkey",
    }).onDelete("no action"),
    index("task_followup_cycle_owners_agent_idx").on(t.agentId),
    check("task_followup_cycle_owners_cycle_check", sql`${t.cycle} > 1`),
    check("task_followup_cycle_owners_generation_check", sql`${t.executionGeneration} >= 0`),
  ],
);

/** Immutable semantic-set header for one stable task effect origin, not lifecycle state. */
export const taskEffectOrigins = pgTable(
  "task_effect_origins",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    originKey: text("origin_key").notNull(),
    semanticHash: char("semantic_hash", { length: 64 }).notNull(),
    mutationHash: char("mutation_hash", { length: 64 }),
    effectCount: integer("effect_count").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.originKey] }),
    check("task_effect_origins_effect_count_check", sql`${t.effectCount} >= 0`),
  ],
);

interface RolloverToolchainsBudget {
  runId: string;
  instanceId: string;
  /** UTC epoch milliseconds, derived once from the first qualifying run's DB start time. */
  preparingUntil: number;
  finishedAt: number | null;
}

export const taskEffects = pgTable(
  "task_effects",
  {
    id: text("id").primaryKey(),
    demandAt: timestamp("demand_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    demandOrderId: text("demand_order_id"),
    capacityWaitingSince: timestamp("capacity_waiting_since", { mode: "date", withTimezone: true }),
    capacityWaitedUntil: timestamp("capacity_waited_until", { mode: "date", withTimezone: true }),
    /** Immutable application ownership generation; NULL journals have unknown execution history. */
    resultDocumentGeneration: integer("result_document_generation"),
    resultDocumentExecutionState: text("result_document_execution_state").$type<
      "not_started" | "started" | "settled" | "released"
    >(),
    resultDocumentExecutionStartedAt: timestamp("result_document_execution_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    resultDocumentReviewId: text("result_document_review_id").references(
      (): AnyPgColumn => resultReviews.id,
      { onDelete: "restrict" },
    ),
    /** Latest attempt admission; the high-water deadline also retains older overlapping attempts. */
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    failureNotice: jsonb("failure_notice").$type<ChatFailureNotice | StoredFailureNotice>(),
    /** One outstanding automatic-start charge for this logical spawn effect. */
    autoStartChargedAt: timestamp("auto_start_charged_at", { mode: "date", withTimezone: true }),
    originKey: text("origin_key")
      .notNull()
      .default(sql`'effect:' || gen_random_uuid()::text`),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    effectKind: text("effect_kind").$type<TaskEffectKind>().notNull(),
    target: text("target").notNull(),
    /**
     * Deliberately named `state`: EFFECT_LEASE_RULES.mutateCondition is pinned
     * to the literal `state = 'leased'`; do not rename this column to status.
     */
    state: text("state").$type<TaskEffectStatus>().notNull().default("pending"),
    availableAt: timestamp("available_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    delaySeconds: doublePrecision("delay_seconds"),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date", withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    ambiguousAt: timestamp("ambiguous_at", { mode: "date", withTimezone: true }),
    ambiguityDetail: jsonb("ambiguity_detail"),
    attemptState: text("attempt_state").$type<"claimed" | "dispatched" | "acked">(),
    dispatchedAt: timestamp("dispatched_at", { mode: "date", withTimezone: true }),
    /** Runtime connection seq and process instance that carried the current runtime command send. */
    dispatchConnectionSeq: bigint("dispatch_connection_seq", { mode: "number" }),
    dispatchInstanceId: text("dispatch_instance_id"),
    /** The first startup install observed by this conversation-rollover wake. */
    rolloverToolchainsBudget: jsonb("rollover_toolchains_budget").$type<RolloverToolchainsBudget>(),
    /**
     * A later-connection ActiveAgents snapshot omitted this command's exact execution.
     * Cleared by every new dispatch and in-place re-arm.
     */
    processAbsentAtSeq: bigint("process_absent_at_seq", { mode: "number" }),
    processAbsentInstanceId: text("process_absent_instance_id"),
    resultPublishStage: text("result_publish_stage").$type<ResultPublishStage>(),
    resultPublishCallAttempts: integer("result_publish_call_attempts"),
    /** Advances after a rejected push ACK; frozen intent and uncertain replay retain their ids. */
    resultPublishPushSequence: integer("result_publish_push_sequence").notNull().default(0),
    resultPublishCallStartedAt: timestamp("result_publish_call_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    resultPublishCallCompletedAt: timestamp("result_publish_call_completed_at", {
      mode: "date",
      withTimezone: true,
    }),
    resultPublishProviderPullRequestId: text("result_publish_provider_pull_request_id"),
    resultPublishProviderPullRequestNumber: integer("result_publish_provider_pull_request_number"),
    resultPublishProviderPullRequestUrl: text("result_publish_provider_pull_request_url"),
    runtimeId: text("runtime_id"),
    agentId: text("agent_id"),
    executionGeneration: integer("execution_generation"),
    spawnIncarnationId: text("spawn_incarnation_id"),
    turnEpoch: integer("turn_epoch"),
    originCycle: integer("origin_cycle").notNull(),
    payload: jsonb("payload"),
    conversationWakeRequiresPendingInput: boolean("conversation_wake_requires_pending_input"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    result: jsonb("result").$type<TaskEffectResult>(),
  },
  (t) => [
    check(
      "task_effects_document_execution_check",
      sql`(
      (${t.resultDocumentGeneration} IS NULL OR ${t.resultDocumentGeneration} >= 0)
      AND (${t.effectKind} = 'result_document_apply' OR (${t.resultDocumentGeneration} IS NULL AND ${t.resultDocumentExecutionState} IS NULL AND ${t.resultDocumentExecutionStartedAt} IS NULL AND ${t.resultDocumentReviewId} IS NULL))
      AND (${t.resultDocumentExecutionState} IS NULL
        OR (${t.resultDocumentExecutionState} IN ('not_started', 'released') AND ${t.resultDocumentExecutionStartedAt} IS NULL)
        OR (${t.resultDocumentExecutionState} IN ('started', 'settled') AND ${t.resultDocumentExecutionStartedAt} IS NOT NULL))
    )`,
    ),
    uniqueIndex("task_effects_task_origin_kind_target_uidx").on(
      t.taskId,
      t.originKey,
      t.effectKind,
      t.target,
    ),
    index("task_effects_open_process_loss_idx")
      .on(sql`(${t.processAbsentAtSeq} > ${t.dispatchConnectionSeq})`, t.id)
      .where(
        sql`${t.state} IN ('leased', 'ambiguous') AND ${t.attemptState} = 'dispatched' AND ${t.processAbsentAtSeq} IS NOT NULL`,
      ),
    index("task_effects_runtime_input_refusal_idx")
      .on(t.state, t.id)
      .where(
        sql`${t.effectKind} = 'runtime_input' AND ${t.attemptState} = 'dispatched' AND (${t.ambiguityDetail}->>'kind') = 'runtime_input_unknown_agent'`,
      ),
    index("task_effects_expired_recycle_stop_idx")
      .on(dispatchedStopLeaseDeadlineSql(t), t.id)
      .where(sql`${dispatchedStopLeaseDeadlineSql(t)} IS NOT NULL`),
    index("task_effects_open_recycle_stop_idx")
      .on(t.state, t.leaseExpiresAt, t.id)
      .where(
        sql`${t.effectKind} = 'runtime_stop' AND ${t.state} IN ('leased', 'ambiguous') AND ${t.attemptState} = 'dispatched'`,
      ),
    index("task_effects_retained_application_idx")
      .on(t.availableAt, t.id)
      .where(
        sql`${t.effectKind} = 'result_document_apply' AND ${t.state} IN ('dead', 'succeeded') AND ${t.resultDocumentExecutionState} IS DISTINCT FROM 'released' AND ${t.resultDocumentExecutionState} IS DISTINCT FROM 'settled'`,
      ),
    index("task_effects_stranded_start_idx")
      .on(sql`(${t.ambiguityDetail}->>'kind')`, t.createdAt, t.id)
      .where(
        sql`${t.effectKind} IN ('runtime_spawn', 'runtime_wake') AND ${t.state} = 'ambiguous' AND ${t.attemptState} = 'dispatched' AND (${t.payload}->>'firstStart') IS DISTINCT FROM 'true'`,
      ),
    index("task_effects_recycle_wedged_idx")
      .on(t.lastError, t.id)
      .where(
        sql`${t.effectKind} = 'worktree_cleanup' AND ${t.state} = 'dead' AND ${t.retryGaveUpAt} IS NULL AND jsonb_typeof(${t.payload}->'executionGeneration') = 'number'`,
      ),
    index("task_effects_runtime_owner_due_idx")
      .on(t.runtimeId, sql`greatest(${t.availableAt}, ${t.retryNotBefore})`)
      .where(
        sql`${t.state} = 'pending' AND ${t.retryGaveUpAt} IS NULL AND ${t.runtimeId} IS NOT NULL`,
      ),
    index("task_effects_runtime_owner_lease_idx")
      .on(t.runtimeId, t.leaseExpiresAt)
      .where(
        sql`${t.state} = 'leased' AND ${t.retryGaveUpAt} IS NULL AND ${t.runtimeId} IS NOT NULL`,
      ),
    index("task_effects_task_owner_due_idx")
      .on(t.taskId, sql`greatest(${t.availableAt}, ${t.retryNotBefore})`)
      .where(sql`${t.state} = 'pending' AND ${t.retryGaveUpAt} IS NULL`),
    index("task_effects_task_owner_lease_idx")
      .on(t.taskId, t.leaseExpiresAt)
      .where(sql`${t.state} = 'leased' AND ${t.retryGaveUpAt} IS NULL`),
    index("task_effects_payload_runtime_due_idx")
      .on(sql`(${t.payload}->>'runtimeId')`, sql`greatest(${t.availableAt}, ${t.retryNotBefore})`)
      .where(
        sql`${t.state} = 'pending' AND ${t.retryGaveUpAt} IS NULL AND ${t.effectKind} IN ('worktree_cleanup', 'agent_session_purge')`,
      ),
    index("task_effects_payload_runtime_lease_idx")
      .on(sql`(${t.payload}->>'runtimeId')`, t.leaseExpiresAt)
      .where(
        sql`${t.state} = 'leased' AND ${t.retryGaveUpAt} IS NULL AND ${t.effectKind} IN ('worktree_cleanup', 'agent_session_purge')`,
      ),
    index("task_effects_kind_lease_idx")
      .on(t.effectKind, t.leaseExpiresAt)
      .where(sql`${t.state} = 'leased' AND ${t.retryGaveUpAt} IS NULL`),
    index("task_effects_kind_due_idx")
      .on(t.effectKind, sql`greatest(${t.availableAt}, ${t.retryNotBefore})`)
      .where(sql`${t.state} = 'pending' AND ${t.retryGaveUpAt} IS NULL`),
    index("task_effects_manager_repair_due_idx")
      .on(sql`greatest(${t.availableAt}, ${t.retryNotBefore})`)
      .where(
        sql`${t.state} = 'pending' AND ${t.retryGaveUpAt} IS NULL AND ${t.effectKind} = 'db_repair' AND split_part(${t.payload}->>'repairKey', ':', 1) = 'manager_spawn_complete'`,
      ),
    index("task_effects_manager_repair_lease_idx")
      .on(t.leaseExpiresAt)
      .where(
        sql`${t.state} = 'leased' AND ${t.retryGaveUpAt} IS NULL AND ${t.effectKind} = 'db_repair' AND split_part(${t.payload}->>'repairKey', ':', 1) = 'manager_spawn_complete'`,
      ),
    index("task_effects_conversation_repair_due_idx")
      .on(sql`greatest(${t.availableAt}, ${t.retryNotBefore})`)
      .where(
        sql`${t.state} = 'pending' AND ${t.retryGaveUpAt} IS NULL AND ${t.effectKind} = 'db_repair' AND split_part(${t.payload}->>'repairKey', ':', 1) IN ('conversation_revive', 'conversation_wake')`,
      ),
    index("task_effects_conversation_repair_lease_idx")
      .on(t.leaseExpiresAt)
      .where(
        sql`${t.state} = 'leased' AND ${t.retryGaveUpAt} IS NULL AND ${t.effectKind} = 'db_repair' AND split_part(${t.payload}->>'repairKey', ':', 1) IN ('conversation_revive', 'conversation_wake')`,
      ),
    index("task_effects_runtime_owner_id_idx")
      .on(t.runtimeId, t.id)
      .where(sql`${t.runtimeId} IS NOT NULL`),
    index("task_effects_active_agent_kind_idx")
      .on(t.agentId, t.effectKind, t.executionGeneration)
      .where(sql`${t.state} IN ('pending', 'leased', 'ambiguous')`),
    index("task_effects_idle_park_guard_idx")
      .on(
        sql`(CASE WHEN ${t.effectKind} IN ('runtime_spawn', 'runtime_wake', 'runtime_stop')
          THEN ${t.agentId} ELSE ${t.taskId} END)`,
        sql`(CASE WHEN ${t.effectKind} = 'agent_spawn_request' THEN ${t.target}
          WHEN ${t.effectKind} = 'db_repair' THEN ${t.payload}->'dreamWake'->>'agentId'
          ELSE ${t.executionGeneration}::text END)`,
        t.id.asc().nullsFirst(),
      )
      .where(
        sql`${t.state} IN ('pending', 'leased', 'ambiguous') AND (${t.effectKind}
          IN ('runtime_spawn', 'runtime_wake', 'runtime_stop', 'agent_spawn_request')
          OR (${t.effectKind} = 'db_repair' AND ${t.payload}->>'repairKey' LIKE 'dream_wake:%'))
          AND (CASE WHEN ${t.effectKind} IN ('runtime_spawn', 'runtime_wake', 'runtime_stop')
            THEN ${t.agentId} ELSE ${t.taskId} END) IS NOT NULL
          AND (CASE WHEN ${t.effectKind} = 'agent_spawn_request' THEN ${t.target}
            WHEN ${t.effectKind} = 'db_repair' THEN ${t.payload}->'dreamWake'->>'agentId'
            ELSE ${t.executionGeneration}::text END) IS NOT NULL`,
      ),
    index("task_effects_retained_stop_runtime_idx")
      .on(t.runtimeId, t.agentId, t.executionGeneration)
      .where(
        sql`${t.effectKind} = 'runtime_stop' AND ${t.state} IN ('pending', 'leased', 'ambiguous')`,
      ),
    index("task_effects_live_recycle_stop_idx")
      .on(t.taskId, t.agentId, sql`(${t.payload}->>'validatorRecycleToken')`)
      .where(
        sql`${t.effectKind} = 'runtime_stop' AND ${t.state} IN ('pending', 'leased', 'ambiguous')
          AND ${t.payload}->>'validatorRecycleToken' IS NOT NULL`,
      ),
    index("task_effects_pending_claim_idx")
      .on(t.state, t.availableAt, t.id)
      .where(sql`${t.state} = 'pending'`),
    index("task_effects_pending_kind_claim_idx")
      .on(t.state, t.effectKind, t.availableAt, t.id)
      .where(sql`${t.state} = 'pending'`),
    index("task_effects_repair_key_idx")
      .on(sql`(${t.payload}->>'repairKey')`)
      .where(sql`${t.effectKind} = 'db_repair'`),
    index("task_effects_fork_batch_capacity_idx")
      .on(sql`((${t.payload}->'forkBatch'->>'sourceAgentId')::integer)`)
      .where(
        sql`${t.effectKind} = 'db_repair' AND ${t.state} IN ('pending', 'leased', 'ambiguous') AND ${t.payload}->>'repairKey' LIKE 'fork_batch:%' AND ${t.payload}->'forkBatch'->>'sourceReserved' = 'true'`,
      ),
    index("task_effects_runtime_committed_start_idx")
      .on(t.runtimeId)
      .where(
        sql`${t.effectKind} IN ('runtime_spawn','runtime_wake') AND ${t.state} IN ('pending','leased','ambiguous') AND (${t.dispatchedAt} IS NOT NULL OR ${t.state}='ambiguous')`,
      ),
    index("task_effects_runtime_unsent_owner_idx")
      .on(t.runtimeId, t.taskId, t.agentId, t.executionGeneration, t.spawnIncarnationId)
      .where(
        sql`${t.effectKind} IN ('runtime_spawn','runtime_wake') AND ${t.state} IN ('pending','leased') AND ${t.dispatchedAt} IS NULL AND ${t.agentId}=${t.target}`,
      ),
    index("task_effects_runtime_start_demand_idx")
      .on(t.runtimeId, t.demandAt, sql`coalesce(${t.demandOrderId}, ${t.id})`)
      .where(
        sql`${t.effectKind} IN ('runtime_spawn', 'runtime_wake') AND ${t.state} IN ('pending', 'leased', 'ambiguous')`,
      ),
    index("task_effects_runtime_request_demand_idx")
      .on(t.demandAt, sql`coalesce(${t.demandOrderId}, ${t.id})`)
      .where(sql`${t.effectKind} = 'agent_spawn_request' AND ${t.state} IN ('pending', 'leased')`),
    index("task_effects_task_id_idx").on(t.taskId),
    index("task_effects_agent_active_runtime_input_idx")
      .on(t.agentId, t.taskId, t.id)
      .where(
        sql`${t.effectKind} = 'runtime_input' AND ${t.state} IN ('pending', 'leased', 'ambiguous')`,
      ),
    index("task_effects_task_pending_runtime_input_idx")
      .on(t.taskId, t.id)
      .where(
        sql`${t.effectKind} = 'runtime_input' AND ${t.state} IN ('pending', 'leased', 'ambiguous')`,
      ),
    index("task_effects_lease_expires_at_idx")
      .on(t.state, t.leaseExpiresAt, t.id)
      .where(sql`${t.state} = 'leased'`),
    // The database-only spawn request owns `<agentId>:<generation>`. Legacy
    // agent-spawn repairs share the fence until their live rows drain.
    uniqueIndex("task_effects_live_agent_spawn_request_uidx")
      .on(t.taskId, t.target)
      .where(
        sql`${t.state} IN ('pending', 'leased', 'ambiguous') AND (${t.effectKind} = 'agent_spawn_request' OR (${t.effectKind} = 'db_repair' AND ${t.payload}->>'repairKey' LIKE 'agent_spawn:%'))`,
      ),
    // A request may hand off to one runtime wire owner. A second spawn/wake for
    // the same execution cannot coexist while delivery remains unsettled.
    uniqueIndex("task_effects_live_runtime_spawn_owner_uidx")
      .on(t.taskId, t.agentId, t.executionGeneration)
      .where(
        sql`${t.effectKind} IN ('runtime_spawn', 'runtime_wake') AND ${t.state} IN ('pending', 'leased', 'ambiguous')`,
      ),
    check(
      "task_effects_lease_pair_check",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)`,
    ),
    check(
      "task_effects_leased_token_check",
      sql`${t.state} <> 'leased' OR ${t.leaseToken} IS NOT NULL`,
    ),
    check(
      "task_effects_runtime_owner_fences_check",
      sql`${t.effectKind} NOT IN ('runtime_spawn', 'runtime_stop', 'runtime_wake', 'runtime_input') OR (${t.runtimeId} IS NOT NULL AND ${t.agentId} IS NOT NULL AND ${t.executionGeneration} IS NOT NULL)`,
    ),
    check(
      "task_effects_result_publish_push_sequence_check",
      sql`${t.resultPublishPushSequence} >= 0`,
    ),
    check(
      "task_effects_result_publish_checkpoint_check",
      sql`(${t.effectKind} = 'result_publish') = (${t.resultPublishStage} IS NOT NULL)
        AND (${t.effectKind} = 'result_publish') = (${t.resultPublishCallAttempts} IS NOT NULL)
        AND (${t.resultPublishStage} IS NULL OR ${t.resultPublishStage} IN ('intent', 'push_reconciliation', 'pr_lookup', 'create_dispatched', 'ambiguous_reconciliation', 'finalize'))
        AND (${t.effectKind} = 'result_publish' OR (${t.resultPublishCallStartedAt} IS NULL
          AND ${t.resultPublishCallCompletedAt} IS NULL
          AND ${t.resultPublishProviderPullRequestId} IS NULL
          AND ${t.resultPublishProviderPullRequestNumber} IS NULL
          AND ${t.resultPublishProviderPullRequestUrl} IS NULL))
        AND (${t.resultPublishCallAttempts} IS NULL OR ${t.resultPublishCallAttempts} >= 0)
        AND (${t.resultPublishCallCompletedAt} IS NULL OR ${t.resultPublishCallStartedAt} IS NOT NULL)
        AND ((${t.resultPublishProviderPullRequestId} IS NULL
          AND ${t.resultPublishProviderPullRequestNumber} IS NULL
          AND ${t.resultPublishProviderPullRequestUrl} IS NULL)
          OR (${t.resultPublishProviderPullRequestId} IS NOT NULL
            AND length(btrim(${t.resultPublishProviderPullRequestId})) > 0
            AND ${t.resultPublishProviderPullRequestNumber} > 0
            AND length(btrim(${t.resultPublishProviderPullRequestUrl})) > 0))`,
    ),
  ],
);

/** Mutable continuation checkpoints fenced by the task effect's current lease token. */
export const webhookEffectStages = pgTable("webhook_effect_stages", {
  effectId: text("effect_id")
    .primaryKey()
    .references(() => taskEffects.id, { onDelete: "cascade" }),
  stage: text("stage").notNull(),
  result: jsonb("result").$type<JsonObject>().notNull().default({}),
  leaseToken: text("lease_token").notNull(),
  updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
});

/** At-most-once reviewer mutation claims survive PR adoption and publication retries. */
export const gitReviewRequests = pgTable(
  "git_review_requests",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    /** Literal scalar URL or namespaced pinned repository/request/operation key. */
    repoUrl: text("repo_url").notNull(),
    prNumber: integer("pr_number").notNull(),
    linkId: text("link_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.repoUrl, t.prNumber, t.linkId] })],
);

export const gitPushRequestOrigins = ["auto", "manual", "ssh", "goal", "publication"] as const;
export type GitPushRequestOrigin = (typeof gitPushRequestOrigins)[number];
export const gitPushRequestStates = [
  "dispatching",
  "awaiting_result",
  "running",
  "succeeded",
  "failed",
] as const;
export type GitPushRequestState = (typeof gitPushRequestStates)[number];
export const gitPushErrorClasses = [
  "credential_key_retired",
  "transient",
  "permanent",
  "conflict",
  "remote_head_moved",
  "credential_expired",
  "credential_reissue_exhausted",
  "redaction_capacity_exceeded",
  "permission_denied",
  "credential_rejected",
] as const;
export type GitPushErrorClass = (typeof gitPushErrorClasses)[number];

/** Immutable commit ownership is independent of forge event families and mutable paths. */
export const codeOwnershipRecords = pgTable(
  "code_ownership_records",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    host: text("host").notNull(),
    forgeRepoId: text("forge_repo_id").notNull(),
    commitSha: text("commit_sha").notNull(),
    kind: text("kind").$type<"merge" | "tag">().notNull(),
    refName: text("ref_name"),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    evidenceRef: text("evidence_ref").notNull(),
    recordedAt: timestamp("recorded_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("code_ownership_records_task_id_idx").on(t.taskId),
    unique("code_ownership_records_identity_uidx")
      .on(t.host, t.forgeRepoId, t.commitSha, t.kind, t.taskId, t.refName)
      .nullsNotDistinct(),
    index("code_ownership_records_lookup_idx").on(t.accountId, t.host, t.forgeRepoId, t.commitSha),
    check("code_ownership_records_kind_check", sql`${t.kind} IN ('merge', 'tag')`),
    check(
      "code_ownership_records_ref_check",
      sql`(${t.kind} = 'merge' AND ${t.refName} IS NULL) OR (${t.kind} = 'tag' AND ${t.refName} IS NOT NULL)`,
    ),
  ],
);

/** One immutable tag occurrence, leased independently of loop delivery and provider I/O. */
export const forgeTagConfirmations = pgTable(
  "forge_tag_confirmations",
  {
    id: text("id").primaryKey(),
    inboxId: uuid("inbox_id").references(() => integrationInbox.id, { onDelete: "set null" }),
    occurrenceKey: text("occurrence_key"),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").$type<GitProvider>().notNull(),
    authority: jsonb("authority").$type<JsonObject>().notNull(),
    tag: text("tag").notNull(),
    objectSha: text("object_sha").notNull(),
    confirmedSha: text("confirmed_sha"),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    outcome: text("outcome").$type<"confirmed" | "unowned" | "ambiguous" | "moved" | "revoked">(),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("forge_tag_confirmations_task_id_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("forge_tag_confirmations_inbox_idx")
      .on(t.inboxId)
      .where(sql`${t.inboxId} IS NOT NULL`),
    uniqueIndex("forge_tag_confirmations_occurrence_uidx").on(t.accountId, t.occurrenceKey),
    index("forge_tag_confirmations_taskless_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
    index("forge_tag_confirmations_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("forge_tag_confirmations_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check(
      "forge_tag_confirmations_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    check("forge_tag_confirmations_retry_check", sql`${t.retryAttempts} >= 0`),
  ],
);

/**
 * One runtime push of a task's coordinator branch. `id` is the `pushId` and
 * the wire command id of the `GitPush` / `GitPushSsh` that starts it.
 *
 * The repository and owner columns are frozen at insert: dispatch and the
 * follow-ups compare them against the live project and coordinator, and a
 * mismatch makes the push obsolete. `state`:
 * - `dispatching`: may send (again, with the same id and body);
 * - `awaiting_result`: a send may be live, so nothing is sent; only
 *   `GitPushFinished` or the deadline settles it;
 * - `running`: the runtime ACKed the start;
 * - `succeeded` / `failed`: settled by the signal or the deadline sweep.
 * `send_attempts` counts sends that may have reached the wire; it is written
 * before each send. `error_class` is the class of a failure: `transient` when
 * the same push may succeed later (the runtime's classified network failure,
 * or a disconnect before any send), `conflict` when the runtime refused a head
 * that conflicts with `merge_check_base`, `redaction_capacity_exceeded` for
 * terminal registry admission refusal, `permission_denied` when the forge
 * refused a credential lacking a permission (GitHub's workflow scope),
 * `credential_rejected` when the forge rejected a credential that has no
 * replacement path, `permanent` otherwise, null when
 * unknown or not failed. `merge_check_base` (publication rows only, frozen at
 * insert) is the base branch the runtime merges the head with before pushing.
 */
type StoredPushProbeAuthority = Extract<GitCredentialAuthority, { kind: "pat" | "bot" }>;
/** Landing-only evidence, never authority to send Git or to select credentials. */
interface LandingReview {
  pushId: string;
  linkId: string;
  accountId: string;
  providerId: string;
  connectionKey: string;
}
export interface PinnedPushFence {
  review?: LandingReview | null;
  /** Current landing that releases this failed automatic writer. */
  publishedByPushId?: string;
  checkout: import("zod").infer<
    typeof import("../task-state/effects/git-push-witness").sshPushExecutionSchema
  >;
  sourceSha?: string;
  actorId: string | null;
  generation?: Omit<import("../git/remote-connection").RemoteAnchor, "remoteId">;
  /** Absent: no wait. Null: waiting for current proof. An id names the superseding landing. */
  recoveredByPushId?: string | null;
  episode?: { causeId: string; episode: number; failureRevision: number; credentialEpoch: number };
}
type StoredTokenPushCommand = Extract<RuntimeCommandBody, { type: "GitPush" }>;
type StoredPushRenewal = Extract<RuntimeCommandBody, { type: "RenewGitPushCredential" }>;

export const gitPushRequests = pgTable(
  "git_push_requests",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectId: text("project_id").notNull(),
    runtimeId: text("runtime_id").notNull(),
    coordinatorAgentId: integer("coordinator_agent_id").notNull(),
    repoUrl: text("repo_url").notNull(),
    /** Immutable repository identity for provider-neutral ownership; null evidence cannot claim an owner. */
    forgeRepoId: text("forge_repo_id"),
    gitProvider: text("git_provider").$type<GitProvider>().notNull(),
    defaultBranch: text("default_branch").notNull(),
    branch: text("branch").notNull(),
    expectedRemoteHeadSha: text("expected_remote_head_sha"),
    codeTargetEpoch: integer("code_target_epoch"),
    origin: text("origin").$type<GitPushRequestOrigin>().notNull(),
    ownerEffectId: text("owner_effect_id").references(() => taskEffects.id, {
      onDelete: "set null",
    }),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    command: jsonb("command").$type<
      StoredTokenPushCommand & {
        probeAuthority?: StoredPushProbeAuthority;
      }
    >(),
    credentialReissueOf: text("credential_reissue_of")
      .unique()
      .references((): AnyPgColumn => gitPushRequests.id, { onDelete: "cascade" }),
    /** A refused credential retains job ownership until a terminal report or recovery proof. */
    linkChangePending: boolean("link_change_pending").notNull().default(false),
    credentialReissueReason: text("credential_reissue_reason").$type<"auth" | "link_changed">(),
    credentialUserFence: jsonb("credential_user_fence").$type<UserCredentialFence>(),
    renewalCredentialUserFence: jsonb("renewal_credential_user_fence").$type<UserCredentialFence>(),
    renewalCredentialPrincipal: text(
      "renewal_credential_principal",
    ).$type<GitCredentialPrincipal>(),
    credentialPrincipal: text("credential_principal").$type<GitCredentialPrincipal>(),
    /**
     * Coverage revisions `command` was issued under, written with `command`.
     * Every send of the frozen command re-checks it; NULL (PAT or legacy) skips.
     */
    credentialFence: jsonb("credential_fence").$type<
      CoverageFence | PinnedPushFence | { review: LandingReview | null }
    >(),
    /** Exact cause key and generation of the credential sealed into `command`. */
    credentialIdentity: jsonb("credential_identity").$type<CredentialIdentity>(),
    credentialExpiresAt: timestamp("credential_expires_at", { mode: "date", withTimezone: true }),
    renewalRequestId: text("renewal_request_id"),
    renewalCommand: jsonb("renewal_command").$type<{
      commandId: WireCommandId;
      body: StoredPushRenewal;
      probeAuthority?: StoredPushProbeAuthority;
    }>(),
    /** Coverage revisions `renewalCommand` was issued under, written with it. */
    renewalCredentialFence: jsonb("renewal_credential_fence").$type<CoverageFence>(),
    /** Exact cause key and generation of the credential sealed into `renewalCommand`. */
    renewalCredentialIdentity: jsonb("renewal_credential_identity").$type<CredentialIdentity>(),
    /** The runtime accepted `renewalCommand`, so its waiting push received that credential. */
    renewalDeliveredAt: timestamp("renewal_delivered_at", { mode: "date", withTimezone: true }),
    timeoutSeconds: integer("timeout_seconds").notNull(),
    state: text("state").$type<GitPushRequestState>().notNull().default("dispatching"),
    /** Process owning the last fenced start dispatch; reconnects preserve this identity. */
    dispatchInstanceId: text("dispatch_instance_id"),
    sendAttempts: integer("send_attempts").notNull().default(0),
    headSha: text("head_sha"),
    /** Runtime-confirmed negotiated commit whose send outcome remains unconfirmed. */
    attemptedHeadSha: text("attempted_head_sha"),
    error: text("error"),
    preparationFailure: text("preparation_failure").$type<"credential">(),
    failureCause: text("failure_cause").$type<
      "credential_preparation_failed" | "push_not_started" | "runtime_no_report"
    >(),
    errorClass: text("error_class").$type<GitPushErrorClass>(),
    mergeCheckBase: text("merge_check_base"),
    deadlineAt: timestamp("deadline_at", { mode: "date", withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
    deadlineClaimToken: text("deadline_claim_token"),
    deadlineClaimUntil: timestamp("deadline_claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("git_push_requests_task_id_idx").on(t.taskId),
    index("git_push_requests_runtime_dispatching_idx")
      .on(t.runtimeId, t.taskId)
      .where(sql`${t.state} = 'dispatching'`),
    index("git_push_requests_deadline_claim_idx")
      .on(t.deadlineClaimUntil)
      .where(sql`${t.deadlineClaimUntil} IS NOT NULL`),
    uniqueIndex("git_push_requests_task_active_uidx")
      .on(t.taskId)
      .where(sql`${t.state} IN ('dispatching', 'awaiting_result', 'running')`),
    index("git_push_requests_state_deadline_idx").on(t.state, t.deadlineAt),
    index("git_push_requests_active_deadline_idx")
      .on(t.deadlineAt, t.id)
      .where(sql`${t.state} IN ('dispatching', 'awaiting_result', 'running')`),
    index("git_push_requests_owner_effect_idx").on(t.ownerEffectId),
    check(
      "git_push_requests_origin_check",
      sql`${t.origin} IN ('auto', 'manual', 'ssh', 'goal', 'publication')`,
    ),
    check(
      "git_push_requests_state_check",
      sql`${t.state} IN ('dispatching', 'awaiting_result', 'running', 'succeeded', 'failed')`,
    ),
    check("git_push_requests_send_attempts_check", sql`${t.sendAttempts} >= 0`),
    check(
      "git_push_requests_preparation_failure_check",
      sql`${t.preparationFailure} IN ('credential')`,
    ),
    check(
      "git_push_requests_failure_cause_check",
      sql`${t.failureCause} IN ('credential_preparation_failed', 'push_not_started', 'runtime_no_report')`,
    ),
    check(
      "git_push_requests_error_class_check",
      sql`${t.errorClass} IS NULL OR (${t.state} = 'failed' AND ${t.errorClass} IN ('transient', 'permanent', 'conflict', 'remote_head_moved', 'credential_expired', 'credential_reissue_exhausted', 'redaction_capacity_exceeded', 'credential_key_retired', 'permission_denied', 'credential_rejected'))`,
    ),
    check(
      "git_push_requests_terminal_check",
      sql`(${t.state} IN ('succeeded', 'failed')) = (${t.completedAt} IS NOT NULL)`,
    ),
  ],
);

/** Durable dispatch demand and pass ownership for one runtime. */
export const schedulerWakeups = pgTable(
  "scheduler_wakeups",
  {
    runtimeId: text("runtime_id")
      .primaryKey()
      .references(() => runtimes.id, { onDelete: "cascade" }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    seq: bigint("seq", { mode: "number" }).notNull().default(0),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimedSeq: bigint("claimed_seq", { mode: "number" }),
    claimedConnectionId: text("claimed_connection_id"),
    claimedConnectionSeq: bigint("claimed_connection_seq", { mode: "number" }),
    leaseToken: text("lease_token"),
    leaseUntil: timestamp("lease_until", { mode: "date", withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    waitingRuntimeIds: text("waiting_runtime_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .default(MILLISECOND_NOW),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .default(MILLISECOND_NOW),
  },
  (t) => [
    index("scheduler_wakeups_due_idx")
      .on(t.dueAt)
      .where(sql`${t.dueAt} IS NOT NULL`),
    index("scheduler_wakeups_lease_until_idx")
      .on(t.leaseUntil)
      .where(sql`${t.leaseUntil} IS NOT NULL`),
  ],
);

/** Durable dispatch demand and pass ownership for one runtime. */
export const schedulerServiceWakeups = pgTable(
  "scheduler_service_wakeups",
  {
    runtimeId: text("runtime_id")
      .primaryKey()
      .references(() => runtimes.id, { onDelete: "cascade" }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    seq: bigint("seq", { mode: "number" }).notNull().default(0),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimedSeq: bigint("claimed_seq", { mode: "number" }),
    claimedConnectionId: text("claimed_connection_id"),
    claimedConnectionSeq: bigint("claimed_connection_seq", { mode: "number" }),
    leaseToken: text("lease_token"),
    leaseUntil: timestamp("lease_until", { mode: "date", withTimezone: true }),
    attempts: integer("attempts").notNull().default(0),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true })
      .notNull()
      .default(MILLISECOND_NOW),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true })
      .notNull()
      .default(MILLISECOND_NOW),
  },
  (t) => [
    index("scheduler_service_wakeups_due_idx")
      .on(t.dueAt)
      .where(sql`${t.dueAt} IS NOT NULL`),
    index("scheduler_service_wakeups_lease_until_idx")
      .on(t.leaseUntil)
      .where(sql`${t.leaseUntil} IS NOT NULL`),
  ],
);

/** One durable finite-plan authoring claim per composite task-state cycle. */
export const taskPlanCycleClaims = pgTable(
  "task_plan_cycle_claims",
  {
    projectId: text("project_id").notNull(),
    number: integer("number").notNull(),
    taskId: text("task_id").notNull(),
    cycle: integer("cycle").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("task_plan_cycle_claims_project_task_fk_idx").on(t.projectId, t.taskId),
    primaryKey({ columns: [t.taskId, t.cycle] }),
    unique("task_plan_cycle_claims_project_number_uidx").on(t.projectId, t.number),
    foreignKey({
      columns: [t.projectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "task_plan_cycle_claims_project_task_fkey",
    }).onDelete("cascade"),
    check("task_plan_cycle_claims_number_check", sql`${t.number} >= 1`),
    check("task_plan_cycle_claims_cycle_check", sql`${t.cycle} >= 1`),
  ],
);

/**
 * The project card counter is isolated from `projects`: holding its row lock
 * through commit must not serialize unrelated project mutations.
 */
export const projectTaskCardCounters = pgTable("project_task_card_counters", {
  projectId: text("project_id")
    .primaryKey()
    .references(() => projects.id, { onDelete: "cascade" }),
  seq: bigint("seq", { mode: "number" }).notNull().default(0),
  /**
   * Highest pruned delete-marker cursor. A reconnect below it may have missed a
   * delete, so `task.listCardChanges` asks the client to resync.
   */
  journalFloorSeq: bigint("journal_floor_seq", { mode: "number" }).notNull().default(0),
});

/**
 * Durable project-local card change journal. Neither owner column has a foreign
 * key: delete rows must survive removal of the task they identify, and a card
 * writer that holds the task row must not ask for a project-row lock afterward.
 * Project and account deletion remove these rows explicitly before their project.
 * Retention deletes a task's upsert rows with the task; integration-inbox
 * retention prunes delete markers past the client cache lifetime.
 */
export const taskCardChanges = pgTable(
  "task_card_changes",
  {
    projectId: text("project_id").notNull(),
    cardChangeSeq: bigint("card_change_seq", { mode: "number" }).notNull(),
    taskId: text("task_id").notNull(),
    kind: text("kind").$type<"upsert" | "delete">().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.cardChangeSeq] }),
    index("task_card_changes_task_idx").on(t.projectId, t.taskId, t.cardChangeSeq),
    index("task_card_changes_delete_created_idx")
      .on(t.createdAt)
      .where(sql`${t.kind} = 'delete'`),
    check("task_card_changes_kind_check", sql`${t.kind} IN ('upsert', 'delete')`),
  ],
);

/* ——— Result, durable document revision, and provider-neutral integration base ——— */

export const documentRevisionSourceKindEnum = ["backfill", "agent", "user", "provider"] as const;
export type DocumentRevisionSourceKind = (typeof documentRevisionSourceKindEnum)[number];

/** Immutable full-content revision of one document. */
export const documentRevisions = pgTable(
  "document_revisions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    documentId: text("document_id").notNull(),
    version: integer("version").notNull(),
    canonicalMarkdown: text("canonical_markdown").notNull(),
    contentHash: text("content_hash").notNull(),
    title: text("title").notNull(),
    /** Null only when migration evidence cannot prove the historic kind. */
    kind: text("kind"),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorAgentId: integer("actor_agent_id").references(() => agents.id, { onDelete: "set null" }),
    actingTaskId: text("acting_task_id").references(() => tasks.id, { onDelete: "set null" }),
    rationale: text("rationale").notNull(),
    sourceKind: text("source_kind").$type<DocumentRevisionSourceKind>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("document_revisions_actor_agent_id_idx").on(t.actorAgentId),
    index("document_revisions_acting_task_id_idx").on(t.actingTaskId),
    unique("document_revisions_document_version_uidx").on(t.documentId, t.version),
    unique("document_revisions_document_id_uidx").on(t.documentId, t.id),
    unique("document_revisions_project_id_uidx").on(t.projectId, t.id),
    index("document_revisions_project_document_idx").on(t.projectId, t.documentId, t.version),
    foreignKey({
      columns: [t.projectId, t.documentId],
      foreignColumns: [documents.projectId, documents.id],
      name: "document_revisions_project_document_fkey",
    }).onDelete("cascade"),
    check("document_revisions_version_check", sql`${t.version} > 0`),
    check(
      "document_revisions_source_kind_check",
      sql`${t.sourceKind} IN ('backfill', 'agent', 'user', 'provider')`,
    ),
  ],
);

export const wireframeAppearanceStateEnum = ["neutral", "styled"] as const;
export type WireframeAppearanceState = (typeof wireframeAppearanceStateEnum)[number];

/** Project-owned wireframe identity. Revisions hold every immutable document body. */
export const wireframes = pgTable(
  "wireframes",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    title: text("title").notNull(),
    currentRevisionId: text("current_revision_id").notNull(),
    currentVersion: integer("current_version").notNull(),
    sourceTaskId: text("source_task_id").references(() => tasks.id, { onDelete: "set null" }),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdByAgentId: integer("created_by_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("wireframes_created_by_agent_id_idx").on(t.createdByAgentId),
    unique("wireframes_project_id_uidx").on(t.projectId, t.id),
    unique("wireframes_project_seq_uidx").on(t.projectId, t.seq),
    index("wireframes_source_task_id_idx").on(t.sourceTaskId),
    index("wireframes_project_updated_idx").on(t.projectId, t.updatedAt, t.seq),
    check("wireframes_seq_check", sql`${t.seq} > 0`),
    check("wireframes_current_version_check", sql`${t.currentVersion} > 0`),
  ],
);

/** Immutable canonical JSON revision and its successful command replay identity. */
export const wireframeRevisions = pgTable(
  "wireframe_revisions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    wireframeId: text("wireframe_id").notNull(),
    version: integer("version").notNull(),
    canonicalJson: text("canonical_json").notNull(),
    contentHash: char("content_hash", { length: 64 }).notNull(),
    appearanceState: text("appearance_state").$type<WireframeAppearanceState>().notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorAgentId: integer("actor_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    actingTaskId: text("acting_task_id").references(() => tasks.id, { onDelete: "set null" }),
    baseRevisionId: text("base_revision_id"),
    rationale: text("rationale").notNull(),
    commandScope: text("command_scope").notNull(),
    commandId: text("command_id").notNull(),
    commandRequestHash: char("command_request_hash", { length: 64 }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("wireframe_revisions_actor_agent_id_idx").on(t.actorAgentId),
    index("wireframe_revisions_acting_task_id_idx").on(t.actingTaskId),
    unique("wireframe_revisions_wireframe_version_uidx").on(t.wireframeId, t.version),
    unique("wireframe_revisions_wireframe_id_uidx").on(t.wireframeId, t.id),
    unique("wireframe_revisions_project_id_uidx").on(t.projectId, t.id),
    unique("wireframe_revisions_command_uidx").on(t.commandScope, t.commandId),
    index("wireframe_revisions_project_wireframe_idx").on(t.projectId, t.wireframeId, t.version),
    foreignKey({
      columns: [t.projectId, t.wireframeId],
      foreignColumns: [wireframes.projectId, wireframes.id],
      name: "wireframe_revisions_project_wireframe_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.wireframeId, t.baseRevisionId],
      foreignColumns: [t.wireframeId, t.id],
      name: "wireframe_revisions_base_revision_fkey",
    }).onDelete("cascade"),
    check("wireframe_revisions_version_check", sql`${t.version} > 0`),
    check(
      "wireframe_revisions_appearance_state_check",
      sql`${t.appearanceState} IN ('neutral', 'styled')`,
    ),
    check(
      "wireframe_revisions_base_check",
      sql`(${t.version} = 1 AND ${t.baseRevisionId} IS NULL) OR (${t.version} > 1 AND ${t.baseRevisionId} IS NOT NULL)`,
    ),
  ],
);

/** One owning-project task association per wireframe identity. */
export const documentProposalStateEnum = [
  "pending",
  "staged",
  "applied",
  "rejected",
  "cancelled",
  "invalidated",
  "conflicted",
] as const;
export type DocumentProposalState = (typeof documentProposalStateEnum)[number];

/** Immutable full-content proposal. Only lifecycle fields may change after insert. */
export const documentProposals = pgTable(
  "document_proposals",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    documentProjectId: text("document_project_id").notNull(),
    documentId: text("document_id").notNull(),
    number: integer("number").notNull(),
    taskProjectId: text("task_project_id").notNull(),
    taskId: text("task_id"),
    taskCycle: integer("task_cycle").notNull(),
    baseRevisionId: text("base_revision_id"),
    baseProposalId: text("base_proposal_id"),
    parentProposalId: text("parent_proposal_id"),
    rootProposalId: text("root_proposal_id").notNull(),
    title: text("title").notNull(),
    kind: text("kind"),
    canonicalMarkdown: text("canonical_markdown").notNull(),
    contentHash: text("content_hash").notNull(),
    rationale: text("rationale").notNull(),
    createdByAgentId: integer("created_by_agent_id").references(() => agents.id, {
      onDelete: "restrict",
    }),
    createdByAgentWireName: text("created_by_agent_wire_name").notNull(),
    state: text("state").$type<DocumentProposalState>().notNull().default("pending"),
    appliedRevisionId: text("applied_revision_id"),
    decidedByUserId: text("decided_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    decidedAt: timestamp("decided_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("document_proposals_task_fk_idx")
      .on(t.taskProjectId, t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("document_proposals_created_by_agent_id_idx").on(t.createdByAgentId),
    unique("document_proposals_document_number_uidx").on(t.documentId, t.number),
    unique("document_proposals_document_id_uidx").on(t.documentId, t.id),
    unique("document_proposals_task_project_id_uidx").on(t.taskProjectId, t.id),
    index("document_proposals_task_cycle_idx").on(t.taskId, t.taskCycle, t.createdAt),
    foreignKey({
      columns: [t.accountId, t.documentProjectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "document_proposals_account_document_project_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.accountId, t.taskProjectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "document_proposals_account_task_project_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentProjectId, t.documentId],
      foreignColumns: [documents.projectId, documents.id],
      name: "document_proposals_document_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.taskProjectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "document_proposals_task_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.baseRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "document_proposals_base_revision_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.appliedRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "document_proposals_applied_revision_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.parentProposalId],
      foreignColumns: [t.documentId, t.id],
      name: "document_proposals_parent_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.rootProposalId],
      foreignColumns: [t.documentId, t.id],
      name: "document_proposals_root_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.baseProposalId],
      foreignColumns: [t.documentId, t.id],
      name: "document_proposals_base_proposal_fkey",
    }).onDelete("restrict"),
    check("document_proposals_number_check", sql`${t.number} > 0`),
    check("document_proposals_task_cycle_check", sql`${t.taskCycle} > 0`),
    check(
      "document_proposals_state_check",
      sql`${t.state} IN ('pending', 'staged', 'applied', 'rejected', 'cancelled', 'invalidated', 'conflicted')`,
    ),
    check(
      "document_proposals_decision_check",
      sql`(${t.state} = 'pending' AND ${t.appliedRevisionId} IS NULL AND ${t.decidedByUserId} IS NULL AND ${t.decidedAt} IS NULL)
        OR (${t.state} = 'staged' AND ${t.appliedRevisionId} IS NULL AND ${t.decidedByUserId} IS NULL AND ${t.decidedAt} IS NOT NULL)
        OR (${t.state} = 'applied' AND ${t.appliedRevisionId} IS NOT NULL AND ${t.decidedAt} IS NOT NULL)
        OR (${t.state} IN ('rejected', 'cancelled', 'invalidated', 'conflicted') AND ${t.appliedRevisionId} IS NULL AND ${t.decidedAt} IS NOT NULL)`,
    ),
  ],
);

/** Private document tip owned by a goal, independent of execution cycle. */
export const goalDocumentHeads = pgTable(
  "goal_document_heads",
  {
    id: text("id").primaryKey(),
    goalTaskId: text("goal_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    stagedInCycle: integer("staged_in_cycle").notNull(),
    documentProjectId: text("document_project_id").notNull(),
    documentId: text("document_id").notNull(),
    proposalId: text("proposal_id").notNull(),
    generation: integer("generation").notNull().default(1),
    state: text("state")
      .$type<"pending" | "published" | "discarded">()
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("goal_document_heads_pending_document_uidx")
      .on(t.goalTaskId, t.documentId)
      .where(sql`${t.state} = 'pending'`),
    unique("goal_document_heads_goal_proposal_uidx").on(t.goalTaskId, t.proposalId),
    foreignKey({
      columns: [t.documentProjectId, t.documentId],
      foreignColumns: [documents.projectId, documents.id],
      name: "goal_document_heads_document_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.proposalId],
      foreignColumns: [documentProposals.documentId, documentProposals.id],
      name: "goal_document_heads_proposal_fkey",
    }).onDelete("restrict"),
    check("goal_document_heads_generation_check", sql`${t.generation} > 0`),
    check("goal_document_heads_cycle_check", sql`${t.stagedInCycle} > 0`),
    check(
      "goal_document_heads_state_check",
      sql`${t.state} IN ('pending', 'published', 'discarded')`,
    ),
  ],
);

export const taskDocumentAttachmentRoleEnum = ["reference", "dependency"] as const;
export type TaskDocumentAttachmentRole = (typeof taskDocumentAttachmentRoleEnum)[number];
export const taskDocumentAgentAccessEnum = ["read", "edit"] as const;
export type TaskDocumentAgentAccess = (typeof taskDocumentAgentAccessEnum)[number];

export const integrationEntityAvailabilityEnum = ["available", "unavailable", "removed"] as const;
export type IntegrationEntityAvailability = (typeof integrationEntityAvailabilityEnum)[number];

/**
 * One provider namespace where external ids are unique. Slack: one row per
 * workspace, `external_scope_id` = workspace id, shared by every installation
 * of that workspace. Providers without an external workspace identity key the
 * scope by account integration id, so a reinstall creates a new scope.
 */
export const providerScopes = pgTable(
  "provider_scopes",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: integrationProviderEnum("provider").notNull(),
    externalScopeId: text("external_scope_id").notNull(),
    displayName: text("display_name"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("provider_scopes_account_provider_external_uidx").on(
      t.accountId,
      t.provider,
      t.externalScopeId,
    ),
    unique("provider_scopes_account_id_uidx").on(t.accountId, t.id),
    check("provider_scopes_external_scope_id_check", sql`length(${t.externalScopeId}) > 0`),
  ],
);

/** Stable provider-owned entity identity under one provider scope. */
export const integrationEntities = pgTable(
  "integration_entities",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerScopeId: text("provider_scope_id").notNull(),
    /**
     * Installation that first saw the entity. Provenance only: identity is the
     * scope. Writers resolve it from the same account as `account_id`.
     */
    accountIntegrationId: text("account_integration_id"),
    entityKind: text("entity_kind").notNull(),
    externalId: text("external_id").notNull(),
    availability: text("availability")
      .$type<IntegrationEntityAvailability>()
      .notNull()
      .default("available"),
    removedAt: timestamp("removed_at", { mode: "date", withTimezone: true }),
    cachedDisplayName: text("cached_display_name"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("integration_entities_scope_key_uidx").on(t.providerScopeId, t.entityKind, t.externalId),
    unique("integration_entities_scope_id_uidx").on(t.providerScopeId, t.id),
    foreignKey({
      columns: [t.accountIntegrationId],
      foreignColumns: [accountIntegrations.id],
      name: "integration_entities_provenance_integration_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.accountId, t.providerScopeId],
      foreignColumns: [providerScopes.accountId, providerScopes.id],
      name: "integration_entities_provider_scope_fkey",
    }).onDelete("cascade"),
    check("integration_entities_kind_check", sql`length(${t.entityKind}) > 0`),
    check("integration_entities_external_id_check", sql`length(${t.externalId}) > 0`),
    check(
      "integration_entities_availability_check",
      sql`${t.availability} IN ('available', 'unavailable', 'removed')`,
    ),
    check(
      "integration_entities_removed_check",
      sql`(${t.availability} = 'removed') = (${t.removedAt} IS NOT NULL)`,
    ),
  ],
);

/**
 * `provisioning` until the provider copy becomes authoritative, then `live`.
 * `retiring` drains cleanup on its own credential, `cleanup_unavailable` waits
 * for that credential to recover. `unavailable` and `quarantined` are reserved
 * for provider-authoritative sync.
 */
export const documentBindingStateEnum = [
  "provisioning",
  "live",
  "unavailable",
  "quarantined",
  "retiring",
  "cleanup_unavailable",
  "removed",
] as const;
export type DocumentBindingState = (typeof documentBindingStateEnum)[number];
export const documentBindingOriginEnum = ["owned", "imported"] as const;
export type DocumentBindingOrigin = (typeof documentBindingOriginEnum)[number];

function documentObservationProjectIdColumn(): AnyPgColumn<{
  tableName: "document_observations";
}> {
  return documentObservations.projectId;
}

function documentObservationBindingIdColumn(): AnyPgColumn<{
  tableName: "document_observations";
}> {
  return documentObservations.bindingId;
}

function documentObservationDocumentIdColumn(): AnyPgColumn<{
  tableName: "document_observations";
}> {
  return documentObservations.documentId;
}

function documentObservationIdColumn(): AnyPgColumn<{
  tableName: "document_observations";
}> {
  return documentObservations.id;
}

/** Live or historical association between one unc document and one provider entity. */
export const documentBindings = pgTable(
  "document_bindings",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    /** NULL once the document is deleted and the binding only drains provider cleanup. */
    documentId: text("document_id"),
    /**
     * Immutable managed-by credential. Every provider call for this binding
     * uses it. NULL only in a null-scope `cleanup_unavailable` binding.
     */
    accountIntegrationId: text("account_integration_id"),
    providerScopeId: text("provider_scope_id"),
    /** NULL before the provider object exists and in null-scope cleanup. */
    integrationEntityId: text("integration_entity_id"),
    projectIntegrationId: text("project_integration_id"),
    state: text("state").$type<DocumentBindingState>().notNull().default("live"),
    origin: text("origin").$type<DocumentBindingOrigin>().notNull().default("owned"),
    /** Revision the provider copy should show. */
    desiredDocumentRevisionId: text("desired_document_revision_id"),
    /** Revision last written to the provider copy. */
    appliedDocumentRevisionId: text("applied_document_revision_id"),
    failureCode: text("failure_code"),
    currentObservationId: text("current_observation_id"),
    creationProvenance: text("creation_provenance").notNull(),
    /** Exact project-integration clock captured for provider scope checks. */
    projectBindingRevision: integer("project_binding_revision").notNull().default(0),
    /** Document-local clock advanced by observations, maps, and pull state. */
    documentBindingRevision: integer("document_binding_revision").notNull().default(0),
    lifecycleRevision: integer("lifecycle_revision").notNull().default(0),
    nextPullAt: timestamp("next_pull_at", { mode: "date", withTimezone: true }),
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    pullLeaseToken: text("pull_lease_token"),
    pullLeaseExpiresAt: timestamp("pull_lease_expires_at", { mode: "date", withTimezone: true }),
    lastPullAt: timestamp("last_pull_at", { mode: "date", withTimezone: true }),
    pullFailureCount: integer("pull_failure_count").notNull().default(0),
    bindingRevision: integer("binding_revision").notNull().default(0),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    removedAt: timestamp("removed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("document_bindings_project_id_uidx").on(t.projectId, t.id),
    unique("document_bindings_project_id_document_uidx").on(t.projectId, t.id, t.documentId),
    uniqueIndex("document_bindings_live_document_uidx")
      .on(t.documentId)
      .where(sql`${t.state} = 'live'`),
    uniqueIndex("document_bindings_live_entity_uidx")
      .on(t.integrationEntityId)
      .where(sql`${t.state} = 'live'`),
    foreignKey({
      columns: [t.projectId, t.documentId],
      foreignColumns: [documents.projectId, documents.id],
      name: "document_bindings_project_document_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.accountId, t.projectId, t.accountIntegrationId, t.projectIntegrationId],
      foreignColumns: [
        projectIntegrations.accountId,
        projectIntegrations.projectId,
        projectIntegrations.accountIntegrationId,
        projectIntegrations.id,
      ],
      name: "document_bindings_project_integration_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.id, t.documentId, t.currentObservationId],
      foreignColumns: [
        documentObservationProjectIdColumn(),
        documentObservationBindingIdColumn(),
        documentObservationDocumentIdColumn(),
        documentObservationIdColumn(),
      ],
      name: "document_bindings_current_observation_fkey",
    }).onDelete("restrict"),
    index("document_bindings_pull_due_idx")
      .on(t.nextPullAt, t.id)
      .where(sql`${t.state} IN ('provisioning', 'live') AND ${t.nextPullAt} IS NOT NULL`),
    index("document_bindings_pull_lease_idx")
      .on(liveCanvasPullExpirySql(t.state, t.pullLeaseExpiresAt), t.id)
      .where(
        sql`${t.pullLeaseToken} IS NOT NULL AND ${liveCanvasPullExpirySql(t.state, t.pullLeaseExpiresAt)} IS NOT NULL`,
      ),
    uniqueIndex("document_bindings_owned_document_uidx")
      .on(t.documentId)
      .where(
        sql`${t.origin} = 'owned' AND ${t.state} IN ('provisioning', 'live') AND ${t.documentId} IS NOT NULL`,
      ),
    uniqueIndex("document_bindings_project_scope_entity_uidx")
      .on(t.projectId, t.providerScopeId, t.integrationEntityId)
      .where(sql`${t.integrationEntityId} IS NOT NULL AND ${t.state} <> 'removed'`),
    foreignKey({
      columns: [t.providerScopeId, t.integrationEntityId],
      foreignColumns: [integrationEntities.providerScopeId, integrationEntities.id],
      name: "document_bindings_scope_entity_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.accountId, t.accountIntegrationId],
      foreignColumns: [accountIntegrations.accountId, accountIntegrations.id],
      name: "document_bindings_account_integration_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.desiredDocumentRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "document_bindings_desired_revision_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.appliedDocumentRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "document_bindings_applied_revision_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.accountId, t.providerScopeId],
      foreignColumns: [providerScopes.accountId, providerScopes.id],
      name: "document_bindings_provider_scope_fkey",
    }).onDelete("restrict"),
    check(
      "document_bindings_state_check",
      sql`${t.state} IN ('provisioning', 'live', 'unavailable', 'quarantined', 'retiring', 'cleanup_unavailable', 'removed')`,
    ),
    check("document_bindings_origin_check", sql`${t.origin} IN ('owned', 'imported')`),
    check(
      "document_bindings_scope_check",
      sql`(${t.providerScopeId} IS NOT NULL AND ${t.accountIntegrationId} IS NOT NULL)
        OR (${t.state} = 'cleanup_unavailable' AND ${t.providerScopeId} IS NULL AND ${t.accountIntegrationId} IS NULL AND ${t.integrationEntityId} IS NULL AND ${t.projectIntegrationId} IS NULL)`,
    ),
    check(
      "document_bindings_entity_check",
      sql`${t.integrationEntityId} IS NOT NULL OR ${t.providerScopeId} IS NULL OR ${t.state} IN ('provisioning', 'removed')`,
    ),
    check(
      "document_bindings_detached_revisions_check",
      sql`${t.documentId} IS NOT NULL OR (${t.desiredDocumentRevisionId} IS NULL AND ${t.appliedDocumentRevisionId} IS NULL)`,
    ),
    check(
      "document_bindings_removed_check",
      sql`(${t.state} = 'removed') = (${t.removedAt} IS NOT NULL)`,
    ),
    check("document_bindings_lifecycle_revision_check", sql`${t.lifecycleRevision} >= 0`),
    check("document_bindings_binding_revision_check", sql`${t.bindingRevision} >= 0`),
    check(
      "document_bindings_project_binding_revision_check",
      sql`${t.projectBindingRevision} >= 0`,
    ),
    check(
      "document_bindings_document_binding_revision_check",
      sql`${t.documentBindingRevision} >= 0`,
    ),
    check(
      "document_bindings_pull_lease_check",
      sql`(${t.pullLeaseToken} IS NULL) = (${t.pullLeaseExpiresAt} IS NULL)`,
    ),
    check("document_bindings_pull_failures_check", sql`${t.pullFailureCount} >= 0`),
  ],
);

export const documentBindingWorkKindEnum = [
  "provision",
  "push",
  "reconcile",
  "cleanup",
  "recover",
] as const;
export type DocumentBindingWorkKind = (typeof documentBindingWorkKindEnum)[number];

/**
 * Debounced, leased provider work for one binding. Claims and lease expiry
 * use the database clock. A NULL `next_attempt_at` is due now.
 */
export const documentBindingWork = pgTable(
  "document_binding_work",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    bindingId: text("binding_id").notNull(),
    workKind: text("work_kind").$type<DocumentBindingWorkKind>().notNull(),
    /** Start of the current dirty window. Drives the max-wait ceiling. */
    dirtySince: timestamp("dirty_since", { mode: "date", withTimezone: true }),
    /** Latest mark. Drives the debounce and fences the clearing release. */
    writtenAt: timestamp("written_at", { mode: "date", withTimezone: true }),
    /** Document version the latest mark asked for. */
    targetVersion: integer("target_version"),
    /** Retention leaves the provider copy as the surviving task artifact. */
    abandon: boolean("abandon").notNull().default(false),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "date", withTimezone: true }),
    /** Consecutive unclassified pass failures. Marks never reset it. */
    firstFailedAt: timestamp("first_failed_at", { withTimezone: true, mode: "date" }),
    failureCount: integer("failure_count").notNull().default(0),
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date", withTimezone: true }),
    lastErrorCode: text("last_error_code"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("document_binding_work_expiry_idx").on(t.createdAt, t.id),
    unique("document_binding_work_binding_kind_uidx").on(t.bindingId, t.workKind),
    index("document_binding_work_due_idx")
      .on(sql`coalesce(${t.nextAttemptAt}, '-infinity'::timestamptz)`, t.id)
      .where(
        sql`coalesce(${t.lastErrorCode}, '') NOT IN ('external_cause_blocked', 'external_unit_failed')`,
      ),
    index("document_binding_work_kind_due_idx")
      .on(t.workKind, sql`coalesce(${t.nextAttemptAt}, '-infinity'::timestamptz)`, t.id)
      .where(
        sql`coalesce(${t.lastErrorCode}, '') NOT IN ('external_cause_blocked', 'external_unit_failed')`,
      ),
    index("document_binding_work_debounce_idx")
      .on(sql`coalesce(${t.writtenAt}, '-infinity'::timestamptz)`)
      .where(
        sql`coalesce(${t.lastErrorCode}, '') NOT IN ('external_cause_blocked', 'external_unit_failed')`,
      ),
    index("document_binding_work_max_wait_idx")
      .on(sql`coalesce(${t.dirtySince}, '-infinity'::timestamptz)`)
      .where(
        sql`coalesce(${t.lastErrorCode}, '') NOT IN ('external_cause_blocked', 'external_unit_failed')`,
      ),
    index("document_binding_work_lease_idx")
      .on(t.leaseExpiresAt, t.id)
      .where(sql`${t.leaseToken} IS NOT NULL`),
    index("document_binding_work_project_idx").on(t.projectId),
    foreignKey({
      columns: [t.projectId, t.bindingId],
      foreignColumns: [documentBindings.projectId, documentBindings.id],
      name: "document_binding_work_binding_fkey",
    }).onDelete("cascade"),
    check(
      "document_binding_work_kind_check",
      sql`${t.workKind} IN ('provision', 'push', 'reconcile', 'cleanup', 'recover')`,
    ),
    check(
      "document_binding_work_lease_check",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)`,
    ),
    check("document_binding_work_failure_count_check", sql`${t.failureCount} >= 0`),
    check(
      "document_binding_work_target_version_check",
      sql`${t.targetVersion} IS NULL OR ${t.targetVersion} >= 0`,
    ),
  ],
);

/**
 * Why a creation request may skip the `canvas` kind requirement: a Slack
 * mention, or a member's Accept and publish of a Result.
 */
export type CanvasSyncRequestReason = "mention" | "publish";

/** Document-keyed sync request demand survives detached or deleted documents. */
export const documentSyncDrains = pgTable(
  "document_sync_drains",
  {
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    documentId: text("document_id").primaryKey(),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("document_sync_drains_expiry_idx").on(t.createdAt, t.documentId),
    index("document_sync_drains_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.documentId)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("document_sync_drains_claim_until_idx")
      .on(t.claimUntil, t.documentId)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check(
      "document_sync_drains_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
  ],
);

/**
 * Append-only Canvas sync requests. Arming hooks insert a row in the writer's
 * transaction; the Canvas sweep drains the rows of one document into binding
 * work, and creates the binding for a creation request, under the Canvas lock
 * order. No foreign keys and no conflict target, so an insert locks no existing
 * row and can run anywhere in any transaction.
 */
export const canvasSyncRequests = pgTable(
  "canvas_sync_requests",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    documentId: text("document_id").notNull(),
    projectId: text("project_id").notNull(),
    /** Set on a creation request: the task whose Slack integration may create the binding. */
    hostTaskId: text("host_task_id"),
    /** `mention` or `publish` lets a creation request skip the `canvas` kind requirement. */
    reason: text("reason").$type<CanvasSyncRequestReason>(),
    publicationRequestId: uuid("publication_request_id"),
    publicationRevisionId: text("publication_revision_id"),
    /**
     * The request can change the document's desired Canvas access set. The
     * drain makes reconcile work of the document's owned bindings due now for
     * such a request, whatever its failure backoff. Content writes and
     * attachment advance or access-mode changes write `false`.
     */
    access: boolean("access").notNull().default(true),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("canvas_sync_requests_expiry_idx").on(t.createdAt, t.id),
    index("canvas_sync_requests_document_idx").on(t.documentId, t.id),
    index("canvas_sync_requests_project_idx").on(t.projectId),
    check(
      "canvas_sync_requests_reason_check",
      sql`${t.reason} IS NULL OR ${t.reason} IN ('mention', 'publish')`,
    ),
  ],
);

export const canvasImportRequestStateEnum = ["pending", "done", "failed"] as const;
export type CanvasImportRequestState = (typeof canvasImportRequestStateEnum)[number];
export const canvasImportRequestOutcomeEnum = ["imported", "attached"] as const;
export type CanvasImportRequestOutcome = (typeof canvasImportRequestOutcomeEnum)[number];

/**
 * A Slack Canvas link a human posted into a task's Slack conversation. Ingress
 * inserts one row per (host task, Canvas) in the message transaction; the
 * Canvas sweep claims due rows under a DB-clock lease, reads the Canvas with
 * the bound installation, and either imports it as an `imported` binding or
 * attaches the document that already backs it. No foreign keys, so the
 * ingress insert locks no existing row.
 */
export const canvasImportRequests = pgTable(
  "canvas_import_requests",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    hostTaskId: text("host_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    accountIntegrationId: text("account_integration_id").notNull(),
    projectIntegrationId: text("project_integration_id").notNull(),
    externalWorkspaceId: text("external_workspace_id").notNull(),
    canvasId: text("canvas_id").notNull(),
    /** False for a bare Canvas paste with no team in the message; `files.info` proves it. */
    teamProven: boolean("team_proven").notNull().default(true),
    requestedByUserId: text("requested_by_user_id").notNull(),
    requesterExternalUserId: text("requester_external_user_id").notNull(),
    sourceAuthority: jsonb("source_authority").$type<SlackCanvasSourceAuthority>(),
    sourceRefId: text("source_ref_id"),
    channelId: text("channel_id").notNull(),
    messageTs: text("message_ts").notNull(),
    threadTs: text("thread_ts").notNull(),
    state: text("state").$type<CanvasImportRequestState>().notNull().default("pending"),
    outcome: text("outcome").$type<CanvasImportRequestOutcome>(),
    failureCode: text("failure_code"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { mode: "date", withTimezone: true }),
    documentId: text("document_id"),
    bindingId: text("binding_id"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("canvas_import_requests_task_canvas_uidx").on(t.hostTaskId, t.canvasId),
    index("canvas_import_requests_due_idx")
      .on(t.nextAttemptAt, t.id)
      .where(sql`${t.state} = 'pending'`),
    index("canvas_import_requests_project_idx").on(t.projectId),
    check("canvas_import_requests_state_check", sql`${t.state} IN ('pending', 'done', 'failed')`),
    check(
      "canvas_import_requests_outcome_check",
      sql`${t.outcome} IS NULL OR ${t.outcome} IN ('imported', 'attached')`,
    ),
    check("canvas_import_requests_attempts_check", sql`${t.attempts} >= 0`),
  ],
);

export const slackCanvasMirrorStatusEnum = [
  "active",
  "provisioning",
  "capability_unavailable",
  "cleanup_unavailable",
  "overflow",
  "ambiguous_create",
  "quarantined",
  "abandoned",
] as const;
export type SlackCanvasMirrorStatus = (typeof slackCanvasMirrorStatusEnum)[number];
export const slackCanvasConversionPhaseEnum = [
  "import_required",
  "grant_pending",
  "grant_unknown",
  "editable",
] as const;
export type SlackCanvasConversionPhase = (typeof slackCanvasConversionPhaseEnum)[number];

/** Durable cleanup authority, scoped to the original provider target and generation. */
export interface SlackCanvasAccessGrant {
  accountId: string;
  accountIntegrationId: string | null;
  providerScopeId: string | null;
  target: string;
  kind: IntegrationAccessPrincipalKind;
  id: string;
  generation: number;
  state: "confirmed" | "unknown";
  /** Only while a real receipt can still restore a definitely-unsent dispatch. */
  pendingReceiptId?: string;
}

/**
 * Slack Canvas mechanics of one binding. The Canvas id is the entity's
 * external id, access authority is projected here, the
 * mirrored version from the applied revision, and the source task from the
 * document.
 */
export const slackCanvasBindingState = pgTable(
  "slack_canvas_binding_state",
  {
    bindingId: text("binding_id").primaryKey(),
    projectId: text("project_id").notNull(),
    /** Lineage generation. Grows per document and keys disclosures. */
    generation: integer("generation").notNull().default(1),
    mirrorStatus: text("mirror_status").$type<SlackCanvasMirrorStatus>().notNull(),
    /** Destination task ref the link post targets. NULL until the first pass. */
    refId: text("ref_id"),
    title: text("title"),
    /** Stable-key Canvas or notice post still needs outbound reservation repair. */
    linkPending: boolean("link_pending").notNull().default(false),
    /** Earliest capability reprobe while `capability_unavailable`. */
    nextProbeAt: timestamp("next_probe_at", { mode: "date", withTimezone: true }),
    conversionPhase: text("conversion_phase").$type<SlackCanvasConversionPhase>(),
    conversionObservationId: text("conversion_observation_id"),
    /** Consecutive non-converging full-document reconciles. */
    unreconciledAttempts: integer("unreconciled_attempts").notNull().default(0),
    /** `replace:<semanticHash>` or `rename:<title>` of the last content operation. */
    contentAttemptsKey: text("content_attempts_key"),
    contentAttemptsCount: integer("content_attempts_count"),
    /** Canvas id of a null-scope `cleanup_unavailable` binding, which has no entity. */
    orphanCanvasId: text("orphan_canvas_id"),
    accessGrants: jsonb("access_grants").$type<SlackCanvasAccessGrant[]>(),
    /**
     * The task whose publish request created this Canvas lineage, kept for
     * audit. Set by the sync drain at creation and carried into later
     * generations. No FK: task deletion leaves the id in place.
     */
    publishTaskId: text("publish_task_id"),
    /**
     * The publishing task's `main` channel at publish time (a channel
     * principal) and its Slack team. The channel stays in the desired access
     * set while the binding's credential is live in that team, after the
     * publishing task closes or is deleted. Written and carried with
     * `publishTaskId`.
     */
    publishChannelId: text("publish_channel_id"),
    publishTeamId: text("publish_team_id"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.projectId, t.bindingId],
      foreignColumns: [documentBindings.projectId, documentBindings.id],
      name: "slack_canvas_binding_state_binding_fkey",
    }).onDelete("cascade"),
    check("slack_canvas_binding_state_generation_check", sql`${t.generation} >= 1`),
    check(
      "slack_canvas_binding_state_status_check",
      sql`${t.mirrorStatus} IN ('active', 'provisioning', 'capability_unavailable', 'cleanup_unavailable', 'overflow', 'ambiguous_create', 'quarantined', 'abandoned')`,
    ),
    check(
      "slack_canvas_binding_state_conversion_check",
      sql`${t.conversionPhase} IS NULL OR ${t.conversionPhase} IN ('import_required', 'grant_pending', 'grant_unknown', 'editable')`,
    ),
    check("slack_canvas_binding_state_unreconciled_check", sql`${t.unreconciledAttempts} >= 0`),
    check(
      "slack_canvas_binding_state_content_attempts_check",
      sql`(${t.contentAttemptsKey} IS NULL AND ${t.contentAttemptsCount} IS NULL)
        OR (${t.contentAttemptsKey} IS NOT NULL AND ${t.contentAttemptsCount} >= 0)`,
    ),
    check(
      "slack_canvas_binding_state_orphan_check",
      sql`${t.orphanCanvasId} IS NULL OR length(${t.orphanCanvasId}) > 0`,
    ),
  ],
);

export const documentObservationAvailabilityEnum = ["available", "unavailable", "removed"] as const;
export type DocumentObservationAvailability = (typeof documentObservationAvailabilityEnum)[number];

/** Exact provider observation of one immutable document revision. */
export const documentObservations = pgTable(
  "document_observations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    number: integer("number").notNull(),
    bindingId: text("binding_id").notNull(),
    documentId: text("document_id").notNull(),
    documentRevisionId: text("document_revision_id").notNull(),
    providerRevisionToken: text("provider_revision_token"),
    providerContentHash: text("provider_content_hash"),
    providerMetadata: jsonb("provider_metadata").$type<CanvasObservationMetadata>(),
    cause: text("cause").notNull(),
    providerActorExternalId: text("provider_actor_external_id"),
    mappedUserId: text("mapped_user_id").references(() => users.id, { onDelete: "set null" }),
    observedAt: timestamp("observed_at", { mode: "date", withTimezone: true }).notNull(),
    verifiedCurrentAt: timestamp("verified_current_at", { mode: "date", withTimezone: true }),
    availability: text("availability").$type<DocumentObservationAvailability>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("document_observations_project_id_uidx").on(t.projectId, t.id),
    unique("document_observations_document_id_uidx").on(t.documentId, t.id),
    unique("document_observations_project_document_id_uidx").on(t.projectId, t.documentId, t.id),
    unique("document_observations_project_number_uidx").on(t.projectId, t.number),
    unique("document_observations_binding_id_uidx").on(
      t.projectId,
      t.bindingId,
      t.documentId,
      t.id,
    ),
    index("document_observations_binding_observed_idx").on(t.bindingId, t.observedAt, t.id),
    foreignKey({
      columns: [t.projectId, t.bindingId, t.documentId],
      foreignColumns: [
        documentBindings.projectId,
        documentBindings.id,
        documentBindings.documentId,
      ],
      name: "document_observations_project_binding_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.documentId, t.documentRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "document_observations_revision_fkey",
    }).onDelete("restrict"),
    check("document_observations_number_check", sql`${t.number} >= 1`),
    check(
      "document_observations_availability_check",
      sql`${t.availability} IN ('available', 'unavailable', 'removed')`,
    ),
  ],
);

export const integrationActionReceiptStateEnum = ["ambiguous", "confirmed"] as const;
export type IntegrationActionReceiptState = (typeof integrationActionReceiptStateEnum)[number];
export const integrationActionReceiptActorKindEnum = ["user", "agent", "system"] as const;
export type IntegrationActionReceiptActorKind =
  (typeof integrationActionReceiptActorKindEnum)[number];
/** `external`: `target` is the provider object id. `binding`: `target` is the binding id. */
export const integrationActionReceiptTargetKindEnum = ["external", "binding"] as const;
export type IntegrationActionReceiptTargetKind =
  (typeof integrationActionReceiptTargetKindEnum)[number];
export const integrationActionReceiptOperationEnum = [
  "create",
  "replace",
  "rename",
  "delete",
] as const;
export type IntegrationActionReceiptOperation =
  (typeof integrationActionReceiptOperationEnum)[number];
export const integrationAccessPrincipalKindEnum = ["channel", "user"] as const;
export type IntegrationAccessPrincipalKind = (typeof integrationAccessPrincipalKindEnum)[number];
export const integrationAccessIntentEnum = ["grant", "revoke"] as const;
export type IntegrationAccessIntent = (typeof integrationAccessIntentEnum)[number];

/** Idempotent provider-side action receipt. */
export const integrationActionReceipts = pgTable(
  "integration_action_receipts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    /** Frozen credential used for the call. */
    accountIntegrationId: text("account_integration_id").notNull(),
    /** Frozen project integration used for the call. */
    projectIntegrationId: text("project_integration_id").notNull(),
    providerScopeId: text("provider_scope_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    actorKind: text("actor_kind")
      .$type<IntegrationActionReceiptActorKind>()
      .notNull()
      .default("user"),
    authorizingUserId: text("authorizing_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    authorizingAgentId: integer("authorizing_agent_id").references(() => agents.id, {
      onDelete: "restrict",
    }),
    actingTaskProjectId: text("acting_task_project_id"),
    taskId: text("task_id"),
    taskCycle: integer("task_cycle"),
    agentExecutionGeneration: integer("agent_execution_generation"),
    providerOperation: text("provider_operation").notNull(),
    target: text("target").notNull(),
    targetKind: text("target_kind").$type<IntegrationActionReceiptTargetKind>().notNull(),
    integrationEntityId: text("integration_entity_id"),
    documentBindingId: text("document_binding_id"),
    lifecycleRevision: integer("lifecycle_revision"),
    accessRevision: integer("access_revision"),
    bindingRevision: integer("binding_revision"),
    projectBindingRevision: integer("project_binding_revision"),
    documentBindingRevision: integer("document_binding_revision"),
    baseDocumentRevisionId: text("base_document_revision_id"),
    baseObservationId: text("base_observation_id"),
    mergePlanHash: char("merge_plan_hash", { length: 64 }),
    mergePlan: jsonb("merge_plan").$type<JsonValue>(),
    preparedPayload: jsonb("prepared_payload").$type<JsonValue>(),
    preparedPayloadHash: char("prepared_payload_hash", { length: 64 }).notNull(),
    confirmedProviderIdentity: text("confirmed_provider_identity"),
    resultingObservationId: text("resulting_observation_id"),
    state: text("state").$type<IntegrationActionReceiptState>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    confirmedAt: timestamp("confirmed_at", { mode: "date", withTimezone: true }),
    /** Binding lineage generation of a system access op. */
    accessGeneration: integer("access_generation"),
    principalKind: text("principal_kind").$type<IntegrationAccessPrincipalKind>(),
    principalId: text("principal_id"),
    accessIntent: text("access_intent").$type<IntegrationAccessIntent>(),
    /** Per (binding, generation, principal) sequence, starting at 0. */
    accessOrdinal: integer("access_ordinal"),
    /** `canvas-access:<binding>:<generation>:<principal_kind>:<principal_id>:<ordinal>`. */
    accessKey: text("access_key"),
    /** The terminal access effect is already represented by the physical projection. */
    accessProjected: boolean("access_projected"),
    /** Non-access system op on the provider object. */
    operation: text("operation").$type<IntegrationActionReceiptOperation>(),
    operationGeneration: integer("operation_generation"),
    /** Per (binding, generation, operation) sequence, starting at 0. */
    operationOrdinal: integer("operation_ordinal"),
    /** `canvas-op:<binding>:<generation>:<operation>:<ordinal>`. */
    opKey: text("op_key"),
  },
  (t) => [
    index("integration_action_receipts_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
    index("integration_action_receipts_authorizing_agent_id_idx").on(t.authorizingAgentId),
    index("integration_action_receipts_acting_task_project_id_task_id_idx").on(
      t.actingTaskProjectId,
      t.taskId,
    ),
    index("integration_action_receipts_task_id_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    unique("integration_action_receipts_project_id_uidx").on(t.projectId, t.id),
    uniqueIndex("integration_action_receipts_access_key_uidx")
      .on(t.accessKey)
      .where(sql`${t.accessKey} IS NOT NULL`),
    uniqueIndex("integration_action_receipts_op_key_uidx")
      .on(t.opKey)
      .where(sql`${t.opKey} IS NOT NULL`),
    index("integration_action_receipts_binding_access_idx")
      .on(t.documentBindingId, t.accessGeneration, t.principalKind, t.principalId, t.accessOrdinal)
      .where(sql`${t.accessKey} IS NOT NULL`),
    unique("integration_action_receipts_idempotency_uidx").on(
      t.projectIntegrationId,
      t.idempotencyKey,
    ),
    foreignKey({
      columns: [t.accountId, t.projectId, t.accountIntegrationId, t.projectIntegrationId],
      foreignColumns: [
        projectIntegrations.accountId,
        projectIntegrations.projectId,
        projectIntegrations.accountIntegrationId,
        projectIntegrations.id,
      ],
      name: "integration_action_receipts_project_integration_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.documentBindingId],
      foreignColumns: [documentBindings.projectId, documentBindings.id],
      name: "integration_action_receipts_document_binding_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.accountId, t.actingTaskProjectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "integration_action_receipts_account_acting_project_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.actingTaskProjectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "integration_action_receipts_acting_task_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.resultingObservationId],
      foreignColumns: [documentObservations.projectId, documentObservations.id],
      name: "integration_action_receipts_observation_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.accountId, t.providerScopeId],
      foreignColumns: [providerScopes.accountId, providerScopes.id],
      name: "integration_action_receipts_provider_scope_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.providerScopeId, t.integrationEntityId],
      foreignColumns: [integrationEntities.providerScopeId, integrationEntities.id],
      name: "integration_action_receipts_scope_entity_fkey",
    }).onDelete("restrict"),
    check(
      "integration_action_receipts_entity_scope_check",
      sql`${t.integrationEntityId} IS NULL OR ${t.providerScopeId} IS NOT NULL`,
    ),
    check("integration_action_receipts_state_check", sql`${t.state} IN ('ambiguous', 'confirmed')`),
    check(
      "integration_action_receipts_actor_check",
      sql`(${t.actorKind} = 'user' AND ${t.authorizingUserId} IS NOT NULL AND ${t.authorizingAgentId} IS NULL AND ${t.taskCycle} IS NULL AND ${t.agentExecutionGeneration} IS NULL)
        OR (${t.actorKind} = 'agent' AND ${t.authorizingUserId} IS NULL AND ${t.authorizingAgentId} IS NOT NULL AND ${t.taskId} IS NOT NULL AND ${t.taskCycle} > 0 AND ${t.agentExecutionGeneration} >= 0)
        OR (${t.actorKind} = 'system' AND ${t.authorizingUserId} IS NULL AND ${t.authorizingAgentId} IS NULL AND ${t.taskId} IS NULL AND ${t.actingTaskProjectId} IS NULL AND ${t.taskCycle} IS NULL AND ${t.agentExecutionGeneration} IS NULL AND ${t.documentBindingId} IS NOT NULL)`,
    ),
    check(
      "integration_action_receipts_target_fence_check",
      sql`(${t.integrationEntityId} IS NULL AND ${t.documentBindingId} IS NULL AND ${t.lifecycleRevision} IS NULL AND ${t.accessRevision} IS NULL AND ${t.bindingRevision} IS NULL)
        OR (${t.integrationEntityId} IS NOT NULL AND ${t.documentBindingId} IS NOT NULL AND ${t.lifecycleRevision} >= 0 AND (${t.accessRevision} IS NULL OR ${t.accessRevision} >= 0) AND ${t.bindingRevision} >= 0)
        OR (${t.actorKind} = 'system' AND ${t.documentBindingId} IS NOT NULL AND (${t.lifecycleRevision} IS NULL OR ${t.lifecycleRevision} >= 0) AND (${t.accessRevision} IS NULL OR ${t.accessRevision} >= 0) AND (${t.bindingRevision} IS NULL OR ${t.bindingRevision} >= 0))`,
    ),
    check(
      "integration_action_receipts_target_kind_check",
      sql`${t.targetKind} = 'external' OR (${t.targetKind} = 'binding' AND ${t.target} = ${t.documentBindingId})`,
    ),
    check(
      "integration_action_receipts_access_check",
      sql`(${t.accessGeneration} IS NULL AND ${t.principalKind} IS NULL AND ${t.principalId} IS NULL AND ${t.accessIntent} IS NULL AND ${t.accessOrdinal} IS NULL AND ${t.accessKey} IS NULL)
        OR (${t.actorKind} = 'system' AND ${t.operation} IS NULL AND ${t.accessGeneration} >= 1 AND ${t.principalKind} IN ('channel', 'user') AND length(${t.principalId}) > 0 AND ${t.accessIntent} IN ('grant', 'revoke') AND ${t.accessOrdinal} >= 0
          AND ${t.accessKey} = 'canvas-access:' || ${t.documentBindingId} || ':' || ${t.accessGeneration} || ':' || ${t.principalKind} || ':' || ${t.principalId} || ':' || ${t.accessOrdinal})`,
    ),
    check(
      "integration_action_receipts_operation_check",
      sql`(${t.operation} IS NULL AND ${t.operationGeneration} IS NULL AND ${t.operationOrdinal} IS NULL AND ${t.opKey} IS NULL)
        OR (${t.actorKind} = 'system' AND ${t.operation} IN ('create', 'replace', 'rename', 'delete') AND ${t.operationGeneration} >= 1 AND ${t.operationOrdinal} >= 0
          AND ${t.opKey} = 'canvas-op:' || ${t.documentBindingId} || ':' || ${t.operationGeneration} || ':' || ${t.operation} || ':' || ${t.operationOrdinal})`,
    ),
    check(
      "integration_action_receipts_system_op_check",
      sql`${t.actorKind} <> 'system' OR ${t.accessKey} IS NOT NULL OR ${t.opKey} IS NOT NULL`,
    ),
    check(
      "integration_action_receipts_confirmation_check",
      sql`(${t.state} = 'confirmed') = (${t.confirmedProviderIdentity} IS NOT NULL AND ${t.confirmedAt} IS NOT NULL)`,
    ),
    check(
      "integration_action_receipts_task_project_pair_check",
      sql`(${t.taskId} IS NULL) = (${t.actingTaskProjectId} IS NULL)`,
    ),
  ],
);

export const integrationActionReceiptStepStateEnum = [
  "ready",
  "dispatch_unknown",
  "confirmed",
  "superseded",
] as const;
export type IntegrationActionReceiptStepState =
  (typeof integrationActionReceiptStepStateEnum)[number];

/** One crash-safe provider mutation checkpoint under a logical action receipt. */
export const integrationActionReceiptSteps = pgTable(
  "integration_action_receipt_steps",
  {
    id: text("id").primaryKey(),
    /** Latest attempt admission; the high-water deadline also retains older overlapping attempts. */
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    projectId: text("project_id").notNull(),
    receiptId: text("receipt_id").notNull(),
    sequence: integer("sequence").notNull(),
    logicalRegionKind: text("logical_region_kind").notNull(),
    logicalRegionId: text("logical_region_id").notNull(),
    logicalIntentHash: char("logical_intent_hash", { length: 64 }).notNull(),
    logicalIntent: jsonb("logical_intent").$type<JsonValue>(),
    logicalStepKey: char("logical_step_key", { length: 64 }).notNull(),
    state: text("state").$type<IntegrationActionReceiptStepState>().notNull().default("ready"),
    providerTargetId: text("provider_target_id"),
    providerPayload: jsonb("provider_payload").$type<JsonValue>(),
    providerPayloadHash: char("provider_payload_hash", { length: 64 }),
    dispatchToken: text("dispatch_token"),
    dispatchClaimExpiresAt: timestamp("dispatch_claim_expires_at", {
      mode: "date",
      withTimezone: true,
    }),
    readBackObservationId: text("read_back_observation_id"),
    /** The observation a step was planned and dispatched against; null for system ops. */
    plannedObservationId: text("planned_observation_id"),
    dispatchedAt: timestamp("dispatched_at", { mode: "date", withTimezone: true }),
    confirmedAt: timestamp("confirmed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("integration_action_receipt_steps_receipt_fk_idx").on(t.projectId, t.receiptId),
    unique("integration_action_receipt_steps_sequence_uidx").on(t.receiptId, t.sequence),
    unique("integration_action_receipt_steps_logical_uidx").on(t.receiptId, t.logicalStepKey),
    index("integration_action_receipt_steps_state_idx").on(t.state, t.receiptId),
    foreignKey({
      columns: [t.projectId, t.receiptId],
      foreignColumns: [integrationActionReceipts.projectId, integrationActionReceipts.id],
      name: "integration_action_receipt_steps_receipt_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.projectId, t.readBackObservationId],
      foreignColumns: [documentObservations.projectId, documentObservations.id],
      name: "integration_action_receipt_steps_observation_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.plannedObservationId],
      foreignColumns: [documentObservations.projectId, documentObservations.id],
      name: "integration_action_receipt_steps_planned_observation_fkey",
    }).onDelete("restrict"),
    check(
      "integration_action_receipt_steps_state_check",
      sql`${t.state} IN ('ready', 'dispatch_unknown', 'confirmed', 'superseded')`,
    ),
    check("integration_action_receipt_steps_sequence_check", sql`${t.sequence} > 0`),
    check(
      "integration_action_receipt_steps_dispatch_check",
      sql`(${t.state} = 'ready' AND ${t.providerTargetId} IS NULL AND ${t.providerPayload} IS NULL AND ${t.providerPayloadHash} IS NULL AND ${t.dispatchedAt} IS NULL)
        OR (${t.state} = 'superseded')
        OR (${t.state} IN ('dispatch_unknown', 'confirmed') AND ${t.providerPayload} IS NOT NULL AND ${t.providerPayloadHash} IS NOT NULL AND ${t.dispatchedAt} IS NOT NULL)`,
    ),
  ],
);

export const taskResultStateEnum = ["open", "accepted", "cancelled"] as const;
export type TaskResultState = (typeof taskResultStateEnum)[number];
export const taskResultAcceptanceCauseEnum = [
  "historical_success",
  "provider_merge",
  "automatic_acceptance",
  "member_acceptance",
  "member_completion",
  "member_override",
  "goalie_acceptance",
  "parent_acceptance",
] as const;
export type TaskResultAcceptanceCause = (typeof taskResultAcceptanceCauseEnum)[number];

function resultAttemptProjectIdColumn(): AnyPgColumn<{ tableName: "result_attempts" }> {
  return resultAttempts.projectId;
}

function resultAttemptTaskIdColumn(): AnyPgColumn<{ tableName: "result_attempts" }> {
  return resultAttempts.taskId;
}

function resultAttemptResultIdColumn(): AnyPgColumn<{ tableName: "result_attempts" }> {
  return resultAttempts.resultId;
}

function resultAttemptIdColumn(): AnyPgColumn<{ tableName: "result_attempts" }> {
  return resultAttempts.id;
}

function resultAttemptCycleColumn(): AnyPgColumn<{ tableName: "result_attempts" }> {
  return resultAttempts.cycle;
}

/** Task-local Result identity spanning one authoritative task-state cycle. */
export const taskResults = pgTable(
  "task_results",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    cycle: integer("cycle").notNull(),
    number: integer("number").notNull(),
    currentAttemptId: text("current_attempt_id"),
    state: text("state").$type<TaskResultState>().notNull().default("open"),
    acceptanceActorKind: text("acceptance_actor_kind").$type<"user" | "agent">(),
    acceptanceActorId: text("acceptance_actor_id"),
    acceptanceCause: text("acceptance_cause").$type<TaskResultAcceptanceCause>(),
    acceptedAt: timestamp("accepted_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("task_results_project_id_uidx").on(t.projectId, t.id),
    unique("task_results_project_id_state_uidx").on(t.projectId, t.id, t.state),
    unique("task_results_project_task_id_uidx").on(t.projectId, t.taskId, t.id),
    unique("task_results_project_task_id_cycle_uidx").on(t.projectId, t.taskId, t.id, t.cycle),
    unique("task_results_project_number_uidx").on(t.projectId, t.number),
    uniqueIndex("task_results_open_task_uidx")
      .on(t.taskId)
      .where(sql`${t.state} = 'open'`),
    index("task_results_task_cycle_idx").on(t.taskId, t.cycle),
    foreignKey({
      columns: [t.projectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "task_results_project_task_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.taskId, t.id, t.cycle, t.currentAttemptId],
      foreignColumns: [
        resultAttemptProjectIdColumn(),
        resultAttemptTaskIdColumn(),
        resultAttemptResultIdColumn(),
        resultAttemptCycleColumn(),
        resultAttemptIdColumn(),
      ],
      name: "task_results_current_attempt_fkey",
    }).onDelete("restrict"),
    check("task_results_cycle_check", sql`${t.cycle} >= 1`),
    check("task_results_number_check", sql`${t.number} >= 1`),
    check("task_results_state_check", sql`${t.state} IN ('open', 'accepted', 'cancelled')`),
    check(
      "task_results_acceptance_cause_check",
      sql`${t.acceptanceCause} IS NULL OR ${t.acceptanceCause} IN ('historical_success', 'provider_merge', 'automatic_acceptance', 'member_acceptance', 'member_completion', 'member_override', 'goalie_acceptance', 'parent_acceptance')`,
    ),
    check(
      "task_results_acceptance_check",
      sql`(${t.state} = 'accepted') = (${t.acceptanceCause} IS NOT NULL)
        AND (${t.state} = 'accepted') = (${t.acceptedAt} IS NOT NULL)
        AND (${t.state} = 'accepted' OR (${t.acceptanceActorKind} IS NULL AND ${t.acceptanceActorId} IS NULL))`,
    ),
    check(
      "task_results_acceptance_actor_check",
      sql`(${t.acceptanceActorKind} IS NULL) = (${t.acceptanceActorId} IS NULL)`,
    ),
    check(
      "task_results_acceptance_actor_kind_check",
      sql`${t.acceptanceActorKind} IS NULL OR ${t.acceptanceActorKind} IN ('user', 'agent')`,
    ),
    check(
      "task_results_acceptance_authority_check",
      sql`CASE
        WHEN ${t.state} <> 'accepted'
          THEN ${t.acceptanceActorKind} IS NULL AND ${t.acceptanceActorId} IS NULL
        WHEN ${t.acceptanceCause} IN ('historical_success', 'provider_merge', 'automatic_acceptance')
          THEN ${t.acceptanceActorKind} IS NULL AND ${t.acceptanceActorId} IS NULL
        WHEN ${t.acceptanceCause} IN ('member_acceptance', 'member_completion', 'member_override')
          THEN ${t.acceptanceActorKind} = 'user' AND ${t.acceptanceActorId} IS NOT NULL
        WHEN ${t.acceptanceCause} IN ('goalie_acceptance', 'parent_acceptance')
          THEN ${t.acceptanceActorKind} = 'agent' AND ${t.acceptanceActorId} IS NOT NULL
        ELSE true
      END`,
    ),
  ],
);

export const resultAttemptStateEnum = [
  "submitted",
  "accepted",
  "changes_requested",
  "invalidated",
  "cancelled",
] as const;
export type ResultAttemptState = (typeof resultAttemptStateEnum)[number];

export const resultAttemptValidationStandingEnum = ["unavailable", "running", "failed"] as const;
export type ResultAttemptValidationStanding = (typeof resultAttemptValidationStandingEnum)[number];

/** Immutable submitted content plus mutable review-state projection. */
export const resultAttempts = pgTable(
  "result_attempts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    resultId: text("result_id").notNull(),
    cycle: integer("cycle").notNull(),
    attemptNumber: integer("attempt_number").notNull(),
    coordinatorAgentId: integer("coordinator_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    commandId: text("command_id").notNull(),
    summary: text("summary").notNull(),
    requestHash: char("request_hash", { length: 64 }).notNull(),
    validationRequired: boolean("validation_required").notNull(),
    /** Structured goal review answered by this repaired attempt. */
    answeredReviewId: text("answered_review_id"),
    /** Last consumed goalie notice identity, including its frozen validation hint. */
    goalieReviewConsumedNoticeId: text("goalie_review_consumed_notice_id"),
    state: text("state").$type<ResultAttemptState>().notNull().default("submitted"),
    validationStanding: text("validation_standing").$type<ResultAttemptValidationStanding>(),
    submittedAt: timestamp("submitted_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("result_attempts_coordinator_agent_id_idx").on(t.coordinatorAgentId),
    unique("result_attempts_result_number_uidx").on(t.resultId, t.attemptNumber),
    unique("result_attempts_project_id_uidx").on(t.projectId, t.id),
    unique("result_attempts_result_id_uidx").on(t.resultId, t.id),
    unique("result_attempts_project_task_result_id_uidx").on(
      t.projectId,
      t.taskId,
      t.resultId,
      t.id,
    ),
    unique("result_attempts_project_task_result_cycle_id_uidx").on(
      t.projectId,
      t.taskId,
      t.resultId,
      t.cycle,
      t.id,
    ),
    unique("result_attempts_task_cycle_command_uidx").on(t.taskId, t.cycle, t.commandId),
    index("result_attempts_released_publication_idx")
      .on(t.validationStanding, t.id)
      .where(sql`${t.state} = 'submitted'`),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.cycle],
      foreignColumns: [
        taskResults.projectId,
        taskResults.taskId,
        taskResults.id,
        taskResults.cycle,
      ],
      name: "result_attempts_project_task_result_fkey",
    }).onDelete("restrict"),
    check("result_attempts_cycle_check", sql`${t.cycle} >= 1`),
    check("result_attempts_number_check", sql`${t.attemptNumber} >= 1`),
    check(
      "result_attempts_validation_standing_check",
      sql`${t.validationStanding} IS NULL OR ${t.validationStanding} IN ('unavailable', 'running', 'failed')`,
    ),
    check(
      "result_attempts_state_check",
      sql`${t.state} IN ('submitted', 'accepted', 'changes_requested', 'invalidated', 'cancelled')`,
    ),
    check("result_attempts_summary_check", sql`length(btrim(${t.summary})) > 0`),
  ],
);

export const resultItemTypeEnum = [
  "repository_snapshot",
  "goal_child_snapshot",
  "document_revision",
  "document_proposal",
  "provider_observation",
  "artifact",
  "task",
  "related_result",
  "action_receipt",
] as const;
export type ResultItemType = (typeof resultItemTypeEnum)[number];
export const resultItemRoleEnum = ["primary", "supporting", "context", "receipt"] as const;
export type ResultItemRole = (typeof resultItemRoleEnum)[number];

/** Ordered immutable content item with exactly one relationally typed source. */
export const resultItems = pgTable(
  "result_items",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    position: integer("position").notNull(),
    registeredType: text("registered_type").$type<ResultItemType>().notNull(),
    role: text("role").$type<ResultItemRole>().notNull(),
    title: text("title").notNull(),
    displayMetadata: jsonb("display_metadata").$type<ResultDisplayMetadata>().notNull(),
    snapshotSourceTaskId: text("snapshot_source_task_id"),
    snapshotBranch: text("snapshot_branch"),
    snapshotHeadSha: text("snapshot_head_sha"),
    snapshotProvider: text("snapshot_provider"),
    snapshotPrNumber: integer("snapshot_pr_number"),
    snapshotPrUrl: text("snapshot_pr_url"),
    snapshotMergeCommitSha: text("snapshot_merge_commit_sha"),
    snapshotProviderReceipt: jsonb("snapshot_provider_receipt").$type<ResultProviderReceipt>(),
    documentId: text("document_id"),
    documentRevisionId: text("document_revision_id"),
    /**
     * Frozen diff base of a `document_revision` item, derived at submission.
     * Null when the task created the document. Same document as
     * `document_revision_id`; the server checks that when it derives the base.
     */
    baseDocumentRevisionId: text("base_document_revision_id"),
    documentProposalId: text("document_proposal_id"),
    providerObservationId: text("provider_observation_id"),
    artifactTaskId: text("artifact_task_id"),
    artifactId: text("artifact_id"),
    directTaskId: text("direct_task_id"),
    acceptedResultId: text("accepted_result_id"),
    acceptedResultState: text("accepted_result_state").$type<TaskResultState>(),
    actionReceiptId: text("action_receipt_id"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("result_items_action_receipt_fk_idx")
      .on(t.projectId, t.actionReceiptId)
      .where(sql`${t.actionReceiptId} IS NOT NULL`),
    index("result_items_artifact_task_fk_idx")
      .on(t.projectId, t.artifactTaskId)
      .where(sql`${t.artifactTaskId} IS NOT NULL`),
    index("result_items_direct_task_fk_idx")
      .on(t.projectId, t.directTaskId)
      .where(sql`${t.directTaskId} IS NOT NULL`),
    index("result_items_project_id_snapshot_source_task_id_idx").on(
      t.projectId,
      t.snapshotSourceTaskId,
    ),
    index("result_items_artifact_task_id_artifact_id_idx").on(t.artifactTaskId, t.artifactId),
    index("result_items_snapshot_source_task_id_idx")
      .on(t.snapshotSourceTaskId)
      .where(sql`${t.snapshotSourceTaskId} IS NOT NULL`),
    index("result_items_artifact_task_id_idx")
      .on(t.artifactTaskId)
      .where(sql`${t.artifactTaskId} IS NOT NULL`),
    index("result_items_direct_task_id_idx")
      .on(t.directTaskId)
      .where(sql`${t.directTaskId} IS NOT NULL`),
    index("result_items_accepted_result_id_idx").on(t.acceptedResultId),
    unique("result_items_attempt_position_uidx").on(t.attemptId, t.position),
    unique("result_items_attempt_id_uidx").on(t.attemptId, t.id),
    uniqueIndex("result_items_attempt_document_proposal_uidx")
      .on(t.attemptId, t.documentId)
      .where(sql`${t.documentProposalId} IS NOT NULL`),
    // Document retention pins and search probe `document_id IN (...)`.
    index("result_items_document_id_idx").on(t.documentId),
    foreignKey({
      columns: [t.projectId, t.attemptId],
      foreignColumns: [resultAttempts.projectId, resultAttempts.id],
      name: "result_items_project_attempt_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.projectId, t.snapshotSourceTaskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "result_items_snapshot_task_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.documentRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "result_items_document_revision_fkey",
    }).onDelete("set null"),
    // Single column: a composite SET NULL would clear `document_id` while the
    // item revision is still set when a document delete cascades its revisions.
    foreignKey({
      columns: [t.baseDocumentRevisionId],
      foreignColumns: [documentRevisions.id],
      name: "result_items_base_document_revision_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.documentId, t.documentProposalId],
      foreignColumns: [documentProposals.documentId, documentProposals.id],
      name: "result_items_document_proposal_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.documentId, t.providerObservationId],
      foreignColumns: [documentObservations.documentId, documentObservations.id],
      name: "result_items_provider_observation_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.artifactTaskId, t.artifactId],
      foreignColumns: [artifacts.taskId, artifacts.id],
      name: "result_items_artifact_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.artifactTaskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "result_items_artifact_task_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.directTaskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "result_items_direct_task_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.acceptedResultId, t.acceptedResultState],
      foreignColumns: [taskResults.projectId, taskResults.id, taskResults.state],
      name: "result_items_accepted_result_state_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.actionReceiptId],
      foreignColumns: [integrationActionReceipts.projectId, integrationActionReceipts.id],
      name: "result_items_action_receipt_fkey",
    }).onDelete("restrict"),
    check("result_items_position_check", sql`${t.position} >= 0`),
    check(
      "result_items_type_check",
      sql`${t.registeredType} IN ('repository_snapshot', 'goal_child_snapshot', 'document_revision', 'document_proposal', 'provider_observation', 'artifact', 'task', 'related_result', 'action_receipt')`,
    ),
    check(
      "result_items_role_check",
      sql`${t.role} IN ('primary', 'supporting', 'context', 'receipt')`,
    ),
    check(
      "result_items_exactly_one_source_check",
      sql`(${t.snapshotSourceTaskId} IS NOT NULL)::int
        + (${t.documentRevisionId} IS NOT NULL)::int
        + (${t.documentProposalId} IS NOT NULL)::int
        + (${t.providerObservationId} IS NOT NULL)::int
        + (${t.artifactId} IS NOT NULL)::int
        + (${t.directTaskId} IS NOT NULL)::int
        + (${t.acceptedResultId} IS NOT NULL)::int
        + (${t.actionReceiptId} IS NOT NULL)::int = 1
        OR (${t.registeredType} IN ('document_revision', 'document_proposal', 'provider_observation')
          AND ${t.documentId} IS NULL AND ${t.documentRevisionId} IS NULL
          AND ${t.documentProposalId} IS NULL AND ${t.providerObservationId} IS NULL
          AND ${t.snapshotSourceTaskId} IS NULL AND ${t.artifactId} IS NULL
          AND ${t.directTaskId} IS NULL AND ${t.acceptedResultId} IS NULL
          AND ${t.actionReceiptId} IS NULL)`,
    ),
    check(
      "result_items_source_shape_check",
      sql`(${t.registeredType} IN ('repository_snapshot', 'goal_child_snapshot')
          AND ${t.snapshotSourceTaskId} IS NOT NULL AND ${t.snapshotBranch} IS NOT NULL AND ${t.snapshotHeadSha} IS NOT NULL)
        OR (${t.registeredType} = 'document_revision'
          AND ((${t.documentId} IS NOT NULL AND ${t.documentRevisionId} IS NOT NULL)
            OR (${t.documentId} IS NULL AND ${t.documentRevisionId} IS NULL)))
        OR (${t.registeredType} = 'document_proposal'
          AND ((${t.documentId} IS NOT NULL AND ${t.documentProposalId} IS NOT NULL)
            OR (${t.documentId} IS NULL AND ${t.documentProposalId} IS NULL)))
        OR (${t.registeredType} = 'provider_observation'
          AND ((${t.documentId} IS NOT NULL AND ${t.providerObservationId} IS NOT NULL)
            OR (${t.documentId} IS NULL AND ${t.providerObservationId} IS NULL)))
        OR (${t.registeredType} = 'artifact' AND ${t.artifactTaskId} IS NOT NULL AND ${t.artifactId} IS NOT NULL)
        OR (${t.registeredType} = 'task' AND ${t.directTaskId} IS NOT NULL)
        OR (${t.registeredType} = 'related_result' AND ${t.acceptedResultId} IS NOT NULL AND ${t.acceptedResultState} = 'accepted')
        OR (${t.registeredType} = 'action_receipt' AND ${t.actionReceiptId} IS NOT NULL)`,
    ),
    check(
      "result_items_source_auxiliary_shape_check",
      sql`(${t.registeredType} IN ('repository_snapshot', 'goal_child_snapshot'))
          = (${t.snapshotBranch} IS NOT NULL OR ${t.snapshotHeadSha} IS NOT NULL OR ${t.snapshotProvider} IS NOT NULL
            OR ${t.snapshotPrNumber} IS NOT NULL OR ${t.snapshotPrUrl} IS NOT NULL
            OR ${t.snapshotMergeCommitSha} IS NOT NULL OR ${t.snapshotProviderReceipt} IS NOT NULL)
        AND (${t.registeredType} IN ('document_revision', 'document_proposal', 'provider_observation')
          OR (${t.documentId} IS NULL AND ${t.documentRevisionId} IS NULL
            AND ${t.documentProposalId} IS NULL AND ${t.providerObservationId} IS NULL))
        AND (${t.registeredType} = 'document_revision' OR ${t.documentRevisionId} IS NULL)
        AND (${t.registeredType} = 'document_revision' OR ${t.baseDocumentRevisionId} IS NULL)
        AND (${t.registeredType} = 'document_proposal' OR ${t.documentProposalId} IS NULL)
        AND (${t.registeredType} = 'provider_observation' OR ${t.providerObservationId} IS NULL)
        AND (${t.registeredType} = 'artifact') = (${t.artifactTaskId} IS NOT NULL)`,
    ),
    check(
      "result_items_accepted_result_state_check",
      sql`(${t.acceptedResultId} IS NULL) = (${t.acceptedResultState} IS NULL)`,
    ),
  ],
);

export const resultInputInvalidationIntentSourceEnum = [
  "document_revision",
  "provider_observation",
  "action_receipt",
] as const;
export type ResultInputInvalidationIntentSource =
  (typeof resultInputInvalidationIntentSourceEnum)[number];

/**
 * Durable request to re-check the frozen inputs of every Result attempt that a
 * committed document, observation-pointer or receipt change may have staled.
 *
 * The writer arms it inside its own transaction and locks no task row; the
 * drainer resolves the affected tasks at run time and invalidates each in its
 * own task-first transaction. `task_id` and `excluded_attempt_id` carry no
 * foreign key, so arming never takes a key-share lock on a task.
 */
export const resultInputInvalidationIntents = pgTable(
  "result_input_invalidation_intents",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    documentId: text("document_id").references(() => documents.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    source: text("source").$type<ResultInputInvalidationIntentSource>().notNull(),
    revisionId: text("revision_id"),
    observationId: text("observation_id"),
    bindingId: text("binding_id"),
    receiptId: text("receipt_id"),
    excludedAttemptId: text("excluded_attempt_id"),
    dedupeKey: text("dedupe_key").notNull(),
    attempts: integer("attempts").notNull().default(0),
    availableAt: timestamp("available_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    lastError: text("last_error"),
    /**
     * The highest task id, in id order, the drainer has finished for this
     * intent. The next pass resumes after it.
     */
    taskCursor: text("task_cursor"),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("result_input_invalidation_intents_task_id_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("result_input_invalidation_intents_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
    index("result_input_invalidation_intents_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    unique("result_input_invalidation_intents_dedupe_key_uidx").on(t.dedupeKey),
    index("result_input_invalidation_intents_pending_idx")
      .on(t.availableAt, t.id)
      .where(sql`${t.consumedAt} IS NULL`),
    check(
      "result_input_invalidation_intents_source_check",
      sql`(${t.source} = 'document_revision'
          AND ${t.documentId} IS NOT NULL AND ${t.revisionId} IS NOT NULL)
        OR (${t.source} = 'provider_observation'
          AND ${t.documentId} IS NOT NULL AND ${t.bindingId} IS NOT NULL)
        OR (${t.source} = 'action_receipt'
          AND ${t.taskId} IS NOT NULL AND ${t.receiptId} IS NOT NULL)`,
    ),
  ],
);

/** Insert-only designation of one provider pull request for one exact Result attempt. */
export const resultAttemptPublications = pgTable(
  "result_attempt_publications",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    resultId: text("result_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    primaryItemId: text("primary_item_id").notNull(),
    provider: text("provider").$type<GitProvider>().notNull(),
    providerPullRequestId: text("provider_pull_request_id").notNull(),
    providerPullRequestNumber: integer("provider_pull_request_number").notNull(),
    providerPullRequestUrl: text("provider_pull_request_url").notNull(),
    baseBranch: text("base_branch").notNull(),
    headBranch: text("head_branch").notNull(),
    submittedHeadSha: text("submitted_head_sha").notNull(),
    publicationCommandId: text("publication_command_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("result_attempt_publications_attempt_item_uidx").on(t.attemptId, t.primaryItemId),
    unique("result_attempt_publications_task_command_uidx").on(t.taskId, t.publicationCommandId),
    unique("result_attempt_publications_project_id_uidx").on(t.projectId, t.id),
    unique("result_attempt_publications_project_task_id_uidx").on(t.projectId, t.taskId, t.id),
    unique("result_attempt_publications_review_binding_uidx").on(
      t.projectId,
      t.taskId,
      t.resultId,
      t.attemptId,
      t.primaryItemId,
      t.id,
    ),
    index("result_attempt_publications_provider_pr_idx").on(
      t.projectId,
      t.provider,
      t.providerPullRequestId,
      t.createdAt,
    ),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.attemptId],
      foreignColumns: [
        resultAttempts.projectId,
        resultAttempts.taskId,
        resultAttempts.resultId,
        resultAttempts.id,
      ],
      name: "result_attempt_publications_attempt_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.attemptId, t.primaryItemId],
      foreignColumns: [resultItems.attemptId, resultItems.id],
      name: "result_attempt_publications_primary_item_fkey",
    }).onDelete("restrict"),
    check("result_attempt_publications_provider_check", sql`${t.provider} IN ('github', 'gitlab')`),
    check("result_attempt_publications_pr_number_check", sql`${t.providerPullRequestNumber} > 0`),
    check(
      "result_attempt_publications_head_sha_check",
      sql`${t.submittedHeadSha} ~* '^[0-9a-f]{7,64}$'`,
    ),
    check(
      "result_attempt_publications_text_shape_check",
      sql`length(btrim(${t.providerPullRequestId})) > 0
        AND length(btrim(${t.providerPullRequestUrl})) > 0
        AND length(btrim(${t.baseBranch})) > 0
        AND length(btrim(${t.headBranch})) > 0
        AND length(btrim(${t.publicationCommandId})) > 0`,
    ),
  ],
);

export const resultReviewDecisionEnum = [
  "accept",
  "changes_requested",
  "member_completion",
  "member_override",
  "provider_merge",
  "provider_close",
] as const;
export type ResultReviewDecision = (typeof resultReviewDecisionEnum)[number];

export type ResultReviewAbandonmentCode =
  | "converted_to_changes_requested"
  | "result_cancelled"
  | "result_invalidated"
  | "parent_deleted"
  | "document_application_owner_dead"
  | "linked parent unavailable"
  | "Result document application effect is malformed"
  | "Result document application repository ownership conflicts"
  | "Result document application effect has no settlement command"
  | "server-owned application identity conflicts"
  | "Result document application effect has no acceptance request hash"
  | "Result document application acceptance identity conflicts";

/** Latest runtime-observed canonical head for a direct goal child. */
export const goalChildBranchHeads = pgTable(
  "goal_child_branch_heads",
  {
    taskId: text("task_id").primaryKey(),
    projectId: text("project_id").notNull(),
    coordinatorAgentId: integer("coordinator_agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "restrict" }),
    executionGeneration: integer("execution_generation").notNull(),
    branch: text("branch").notNull(),
    headSha: text("head_sha").notNull(),
    revision: integer("revision").notNull().default(1),
    observedAt: timestamp("observed_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("goal_child_branch_heads_coordinator_agent_id_idx").on(t.coordinatorAgentId),
    unique("goal_child_branch_heads_project_task_uidx").on(t.projectId, t.taskId),
    foreignKey({
      columns: [t.projectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "goal_child_branch_heads_task_fkey",
    }).onDelete("cascade"),
    check("goal_child_branch_heads_generation_check", sql`${t.executionGeneration} >= 0`),
    check("goal_child_branch_heads_revision_check", sql`${t.revision} >= 1`),
    check("goal_child_branch_heads_sha_check", sql`${t.headSha} ~ '^[0-9a-f]{7,64}$'`),
  ],
);

/** Authenticated provider occurrence with event-kind-specific JSON evidence. */
export const providerEventReceipts = pgTable(
  "provider_event_receipts",
  {
    id: text("id").primaryKey(),
    repairRetryAttempts: integer("repair_retry_attempts").notNull().default(0),
    repairRetryFirstFailedAt: timestamp("repair_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    repairRetryNotBefore: timestamp("repair_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    repairRetryGaveUpAt: timestamp("repair_retry_gave_up_at", { mode: "date", withTimezone: true }),
    repairRetryLastError: text("repair_retry_last_error"),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    provider: text("provider").$type<ProviderEventProvider>().notNull(),
    deliveryId: text("delivery_id").notNull(),
    payloadHash: char("payload_hash", { length: 64 }).notNull(),
    eventKind: text("event_kind").$type<ProviderEventKind>().notNull(),
    subjectKind: text("subject_kind").$type<ProviderEventSubjectKind>().notNull(),
    providerSubjectId: text("provider_subject_id").notNull(),
    providerSubjectNumber: integer("provider_subject_number"),
    taskId: text("task_id"),
    resultPublicationId: text("result_publication_id"),
    eventPayload: jsonb("event_payload").$type<ProviderEventPayload>().notNull(),
    ingressLifecycleSubjectKind: text(
      "ingress_lifecycle_subject_kind",
    ).$type<LifecycleSubjectKind>(),
    ingressLifecycleEventId: text("ingress_lifecycle_event_id"),
    resolution: text("resolution").$type<ProviderEventResolution>().notNull().default("pending"),
    receivedAt: timestamp("received_at", { mode: "date", withTimezone: true })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { mode: "date", withTimezone: true }),
    repairDueAt: timestamp("repair_due_at", { mode: "date", withTimezone: true }),
    repairClaimToken: text("repair_claim_token"),
    repairClaimUntil: timestamp("repair_claim_until", { mode: "date", withTimezone: true }),
  },
  (t) => [
    index("provider_event_receipts_ingress_event_fk_idx")
      .on(t.ingressLifecycleSubjectKind, t.taskId, t.ingressLifecycleEventId)
      .where(
        sql`${t.ingressLifecycleSubjectKind} IS NOT NULL AND ${t.taskId} IS NOT NULL AND ${t.ingressLifecycleEventId} IS NOT NULL`,
      ),
    index("provider_event_receipts_repair_due_idx")
      .on(effectiveDueAtSql(t.repairDueAt, t.repairRetryNotBefore), t.id)
      .where(
        sql`${t.repairDueAt} IS NOT NULL AND ${t.repairClaimToken} IS NULL AND ${t.repairRetryGaveUpAt} IS NULL`,
      ),
    index("provider_event_receipts_repair_claim_idx")
      .on(t.repairClaimUntil)
      .where(sql`${t.repairClaimUntil} IS NOT NULL`),
    unique("provider_event_receipts_project_provider_delivery_uidx").on(
      t.projectId,
      t.provider,
      t.deliveryId,
    ),
    unique("provider_event_receipts_project_id_uidx").on(t.projectId, t.id),
    unique("provider_event_receipts_review_binding_uidx").on(
      t.projectId,
      t.taskId,
      t.resultPublicationId,
      t.eventKind,
      t.id,
    ),
    index("provider_event_receipts_task_subject_received_idx").on(
      t.taskId,
      t.provider,
      t.providerSubjectId,
      t.receivedAt,
    ),
    foreignKey({
      columns: [t.projectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "provider_event_receipts_task_fkey",
    }).onDelete("cascade"),
    index("provider_event_receipts_taskless_expiry_idx")
      .on(t.receivedAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultPublicationId],
      foreignColumns: [
        resultAttemptPublications.projectId,
        resultAttemptPublications.taskId,
        resultAttemptPublications.id,
      ],
      name: "provider_event_receipts_publication_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.ingressLifecycleSubjectKind, t.taskId, t.ingressLifecycleEventId],
      foreignColumns: [events.lifecycleSubjectKind, events.lifecycleTaskId, events.id],
      name: "provider_event_receipts_ingress_event_fkey",
    }).onDelete("no action"),
    check(
      "provider_event_receipts_payload_shape_check",
      sql`jsonb_typeof(${t.eventPayload}) = 'object'`,
    ),
    check(
      "provider_event_receipts_binding_shape_check",
      sql`${t.resultPublicationId} IS NULL OR ${t.taskId} IS NOT NULL`,
    ),
    check(
      "provider_event_receipts_ingress_shape_check",
      sql`(${t.ingressLifecycleEventId} IS NULL) = (${t.ingressLifecycleSubjectKind} IS NULL)
        AND (${t.ingressLifecycleSubjectKind} IS NULL OR ${t.ingressLifecycleSubjectKind} = 'task')
        AND (${t.resolution} <> 'matched' OR ${t.ingressLifecycleEventId} IS NOT NULL)`,
    ),
    check(
      "provider_event_receipts_resolution_shape_check",
      sql`(${t.resolution} = 'pending') = (${t.resolvedAt} IS NULL)
        AND (${t.resultPublicationId} IS NOT NULL) = (${t.resolution} = 'matched')`,
    ),
    check(
      "provider_event_receipts_resolution_check",
      sql`${t.resolution} IN ('pending', 'matched', 'unmatched', 'ignored', 'conflicted')`,
    ),
  ],
);

/** Exact member consent; approval does not mutate Result acceptance. */
export const resultAttemptMemberApprovals = pgTable(
  "result_attempt_member_approvals",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    resultId: text("result_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    parentTaskId: text("parent_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    commandId: text("command_id").notNull(),
    requestHash: char("request_hash", { length: 64 }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("result_attempt_member_approvals_parent_task_fk_idx").on(t.parentTaskId),
    uniqueIndex("result_attempt_member_approvals_replay_uidx").on(
      t.taskId,
      t.actorUserId,
      t.commandId,
    ),
    index("result_attempt_member_approvals_attempt_idx").on(t.attemptId),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.attemptId],
      foreignColumns: [
        resultAttempts.projectId,
        resultAttempts.taskId,
        resultAttempts.resultId,
        resultAttempts.id,
      ],
      name: "result_attempt_member_approvals_attempt_fkey",
    }).onDelete("restrict"),
  ],
);

export const childStatusNoticeStatusEnum = [
  "closed",
  "member_approved",
  ...resultAcceptOutcomeStatuses,
] as const;
export type ChildStatusNoticeStatus = (typeof childStatusNoticeStatusEnum)[number];

/** Immutable review decision against one exact Result attempt. */
export const resultReviews = pgTable(
  "result_reviews",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    resultId: text("result_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    itemId: text("item_id"),
    decision: text("decision").$type<ResultReviewDecision>().notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "restrict" }),
    goalieAgentId: integer("goalie_agent_id").references(() => agents.id, {
      onDelete: "restrict",
    }),
    deletedGoalieAgentId: integer("deleted_goalie_agent_id"),
    ingress: text("ingress").$type<CommandIngress>().notNull(),
    actionEventId: text("action_event_id"),
    providerObservationId: text("provider_observation_id"),
    providerEventReceiptId: text("provider_event_receipt_id"),
    providerEventKind: text("provider_event_kind").$type<ProviderEventKind>(),
    resultPublicationId: text("result_publication_id"),
    feedback: text("feedback"),
    owningGoalTaskId: text("owning_goal_task_id"),
    parentAcceptance: jsonb("parent_acceptance").$type<CollabParentAcceptance>(),
    acceptedHeadSha: text("accepted_head_sha"),
    goalMergeSha: text("goal_merge_sha"),
    commandId: text("command_id").notNull(),
    requestHash: char("request_hash", { length: 64 }).notNull(),
    actionRevision: integer("action_revision").notNull(),
    /** Exact immutable provider publication selection admitted with this review. */
    documentPublication: jsonb("document_publication").$type<ResultDocumentPublicationRef>(),
    state: text("state")
      .$type<"pending" | "committed" | "abandoned">()
      .notNull()
      .default("committed"),
    abandonmentCode: text("abandonment_code").$type<ResultReviewAbandonmentCode>(),
    abandonedAt: timestamp("abandoned_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("result_reviews_action_event_fk_idx")
      .on(t.taskId, t.actionEventId)
      .where(sql`${t.actionEventId} IS NOT NULL`),
    index("result_reviews_owning_goal_task_fk_idx")
      .on(t.projectId, t.owningGoalTaskId)
      .where(sql`${t.owningGoalTaskId} IS NOT NULL`),
    index("result_reviews_goalie_agent_id_idx").on(t.goalieAgentId),
    uniqueIndex("result_reviews_task_authority_uidx")
      .on(
        t.taskId,
        sql`(CASE
          WHEN ${t.actorUserId} IS NOT NULL THEN 'user:' || ${t.actorUserId}
          WHEN coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) IS NOT NULL THEN 'agent:' || coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId})::text
          WHEN ${t.decision} = 'provider_merge' THEN 'provider'
          ELSE 'system:' || ${t.ingress}
        END)`,
        t.commandId,
      )
      .where(sql`${t.owningGoalTaskId} IS NULL`),
    uniqueIndex("result_reviews_goal_authority_uidx")
      .on(t.commandId)
      .where(sql`${t.owningGoalTaskId} IS NOT NULL`),
    index("result_reviews_task_id_idx").on(t.taskId),
    index("result_reviews_owning_goal_task_idx").on(t.owningGoalTaskId),
    index("result_reviews_provider_merge_attempt_idx")
      .on(t.attemptId, t.id)
      .where(sql`${t.decision} IN ('provider_merge', 'provider_close')`),
    index("result_reviews_document_publication_attempt_idx")
      .on(t.attemptId)
      .where(sql`${t.documentPublication} IS NOT NULL`),
    uniqueIndex("result_reviews_provider_event_receipt_uidx")
      .on(t.providerEventReceiptId)
      .where(sql`${t.providerEventReceiptId} IS NOT NULL`),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.attemptId],
      foreignColumns: [
        resultAttempts.projectId,
        resultAttempts.taskId,
        resultAttempts.resultId,
        resultAttempts.id,
      ],
      name: "result_reviews_attempt_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.attemptId, t.itemId],
      foreignColumns: [resultItems.attemptId, resultItems.id],
      name: "result_reviews_item_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.taskId, t.actionEventId],
      foreignColumns: [events.lifecycleTaskId, events.id],
      name: "result_reviews_action_event_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.providerObservationId],
      foreignColumns: [documentObservations.id],
      name: "result_reviews_provider_observation_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.attemptId, t.itemId, t.resultPublicationId],
      foreignColumns: [
        resultAttemptPublications.projectId,
        resultAttemptPublications.taskId,
        resultAttemptPublications.resultId,
        resultAttemptPublications.attemptId,
        resultAttemptPublications.primaryItemId,
        resultAttemptPublications.id,
      ],
      name: "result_reviews_publication_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [
        t.projectId,
        t.taskId,
        t.resultPublicationId,
        t.providerEventKind,
        t.providerEventReceiptId,
      ],
      foreignColumns: [
        providerEventReceipts.projectId,
        providerEventReceipts.taskId,
        providerEventReceipts.resultPublicationId,
        providerEventReceipts.eventKind,
        providerEventReceipts.id,
      ],
      name: "result_reviews_provider_event_receipt_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.owningGoalTaskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "result_reviews_owning_goal_task_fkey",
    }).onDelete("restrict"),
    check(
      "result_reviews_decision_check",
      sql`${t.decision} IN ('accept', 'changes_requested', 'member_completion', 'member_override', 'provider_merge', 'provider_close')`,
    ),
    check(
      "result_reviews_abandonment_check",
      sql`(${t.state} = 'abandoned') = (${t.abandonmentCode} IS NOT NULL AND ${t.abandonedAt} IS NOT NULL)`,
    ),
    check("result_reviews_action_revision_check", sql`${t.actionRevision} >= 1`),
    check("result_reviews_state_check", sql`${t.state} IN ('pending', 'committed', 'abandoned')`),
    check(
      "result_reviews_state_shape_check",
      sql`(
        ${t.state} IN ('pending', 'abandoned')
        AND ${t.acceptedHeadSha} IS NULL
        AND ${t.goalMergeSha} IS NULL
      ) OR (
        ${t.state} = 'committed'
        AND (
          ${t.decision} <> 'accept'
          OR ${t.owningGoalTaskId} IS NULL
          OR (${t.acceptedHeadSha} IS NOT NULL AND ${t.goalMergeSha} IS NOT NULL)
        )
      )`,
    ),
    check(
      "result_reviews_exact_actor_check",
      sql`num_nonnulls(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) <= 1 AND ((
        ${t.decision} IN ('provider_merge', 'provider_close')
        AND (
          (
            ${t.actorUserId} IS NULL
            AND coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) IS NULL
            AND (
              (${t.decision} = 'provider_merge' AND ${t.providerEventReceiptId} IS NOT NULL)
              OR (${t.decision} = 'provider_close' AND ${t.providerEventReceiptId} IS NOT NULL)
            )
            AND ${t.ingress} = 'git_webhook'
          ) OR (
            ${t.decision} = 'provider_merge'
            AND
            ${t.providerEventReceiptId} IS NULL
            AND ((${t.actorUserId} IS NOT NULL)::int + (coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) IS NOT NULL)::int = 1)
          )
        )
      ) OR (
        ${t.decision} = 'accept'
        AND ((${t.actorUserId} IS NOT NULL)::int + (coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) IS NOT NULL)::int <= 1)
      ) OR (
        ${t.decision} IN ('member_completion', 'member_override')
        AND ${t.actorUserId} IS NOT NULL
        AND coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) IS NULL
        AND ${t.ingress} = 'browser'
      ) OR (
        ${t.decision} = 'changes_requested'
        AND ${t.ingress} IN ('git_webhook', 'effect_callback')
        AND ${t.actorUserId} IS NULL
        AND coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) IS NULL
      ) OR (
        ${t.decision} NOT IN ('provider_merge', 'provider_close', 'accept', 'member_completion', 'member_override')
        AND ((${t.actorUserId} IS NOT NULL)::int + (coalesce(${t.goalieAgentId}, ${t.deletedGoalieAgentId}) IS NOT NULL)::int = 1)
      ))`,
    ),
    check(
      "result_reviews_provider_receipt_binding_check",
      sql`(${t.providerEventReceiptId} IS NULL) = (${t.providerEventKind} IS NULL)
        AND (${t.providerEventReceiptId} IS NULL) = (${t.resultPublicationId} IS NULL)
        AND (${t.providerEventReceiptId} IS NULL OR (
          ${t.itemId} IS NOT NULL
        ))`,
    ),
    check(
      "result_reviews_provider_event_decision_check",
      sql`${t.providerEventReceiptId} IS NULL OR (
        (${t.decision} = 'provider_merge' AND ${t.providerEventKind} = 'pull_request_merged')
        OR (${t.decision} = 'provider_close' AND ${t.providerEventKind} = 'pull_request_closed')
      )`,
    ),
  ],
);

export const resultMemberMergeCommandStateEnum = [
  "pending",
  "reconciling",
  "committed",
  "abandoned",
  "rejected",
] as const;
export type ResultMemberMergeCommandState = (typeof resultMemberMergeCommandStateEnum)[number];
export const resultMemberMergeProviderMutationStateEnum = [
  "not_started",
  "dispatched",
  "ambiguous",
] as const;
export type ResultMemberMergeProviderMutationState =
  (typeof resultMemberMergeProviderMutationStateEnum)[number];

/** Durable browser command around the non-transactional provider merge. */
export const resultMemberMergeCommands = pgTable(
  "result_member_merge_commands",
  {
    id: text("id").primaryKey(),
    /** Latest attempt admission; the high-water deadline also retains older overlapping attempts. */
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    resultId: text("result_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    resultPublicationId: text("result_publication_id"),
    cycle: integer("cycle").notNull(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, {
        onDelete: "restrict",
      }),
    commandId: text("command_id").notNull(),
    requestHash: char("request_hash", { length: 64 }).notNull(),
    /** Exact immutable provider publication selection frozen at merge reservation. */
    documentPublication: jsonb("document_publication").$type<ResultDocumentPublicationRef>(),
    provider: text("provider").$type<GitProvider>().notNull(),
    prNumber: integer("pr_number").notNull(),
    branch: text("branch").notNull(),
    submittedHeadSha: text("submitted_head_sha").notNull(),
    acceptedHeadSha: text("accepted_head_sha"),
    mergeSha: text("merge_sha"),
    state: text("state").$type<ResultMemberMergeCommandState>().notNull().default("pending"),
    claimedAt: timestamp("claimed_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimExpiresAt: timestamp("claim_expires_at", { mode: "date", withTimezone: true }),
    providerCallDeadlineAt: timestamp("provider_call_deadline_at", {
      mode: "date",
      withTimezone: true,
    }),
    takeoverReadyAt: timestamp("takeover_ready_at", { mode: "date", withTimezone: true }),
    providerMutationState: text("provider_mutation_state")
      .$type<ResultMemberMergeProviderMutationState>()
      .notNull()
      .default("not_started"),
    providerMutationDispatchedAt: timestamp("provider_mutation_dispatched_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerMutationAmbiguousAt: timestamp("provider_mutation_ambiguous_at", {
      mode: "date",
      withTimezone: true,
    }),
    lastErrorCode: text("last_error_code"),
    /** The provider's refusal for a `rejected` command, or the retarget reason for one abandoned as `base_branch_changed`; shown on the Result. */
    lastErrorMessage: text("last_error_message"),
    lastErrorAt: timestamp("last_error_at", { mode: "date", withTimezone: true }),
    /** Merges the forge refused because the target branch moved; bounds automatic resends. */
    mergeRaceRetries: integer("merge_race_retries").notNull().default(0),
    reviewId: text("review_id").references(() => resultReviews.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    committedAt: timestamp("committed_at", { mode: "date", withTimezone: true }),
  },
  (t) => [
    unique("result_member_merge_commands_actor_command_uidx").on(
      t.taskId,
      t.actorUserId,
      t.commandId,
    ),
    // Refusal and proven-unsent abandonment release the attempt, retaining exact replay.
    uniqueIndex("result_member_merge_commands_attempt_live_uidx")
      .on(t.attemptId)
      .where(
        sql`${t.state} <> 'rejected' AND NOT (${t.state} = 'abandoned' AND ${t.providerMutationState} = 'not_started')`,
      ),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.attemptId],
      foreignColumns: [
        resultAttempts.projectId,
        resultAttempts.taskId,
        resultAttempts.resultId,
        resultAttempts.id,
      ],
      name: "result_member_merge_commands_attempt_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultPublicationId],
      foreignColumns: [
        resultAttemptPublications.projectId,
        resultAttemptPublications.taskId,
        resultAttemptPublications.id,
      ],
      name: "result_member_merge_commands_publication_fkey",
    }).onDelete("restrict"),
    check("result_member_merge_commands_cycle_check", sql`${t.cycle} >= 1`),
    check("result_member_merge_commands_pr_check", sql`${t.prNumber} > 0`),
    check(
      "result_member_merge_commands_state_check",
      sql`${t.state} IN ('pending', 'reconciling', 'committed', 'abandoned', 'rejected')`,
    ),
    check(
      "result_member_merge_commands_claim_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimExpiresAt} IS NULL) AND (${t.state} = 'pending' OR (${t.claimToken} IS NULL AND ${t.providerCallDeadlineAt} IS NULL AND ${t.takeoverReadyAt} IS NULL))`,
    ),
    check(
      "result_member_merge_commands_provider_mutation_check",
      sql`(
        (${t.providerMutationState} = 'not_started' AND ${t.providerMutationDispatchedAt} IS NULL AND ${t.providerMutationAmbiguousAt} IS NULL)
        OR (${t.providerMutationState} = 'dispatched' AND ${t.providerMutationDispatchedAt} IS NOT NULL AND ${t.providerMutationAmbiguousAt} IS NULL)
        OR (${t.providerMutationState} = 'ambiguous' AND ${t.providerMutationDispatchedAt} IS NOT NULL AND ${t.providerMutationAmbiguousAt} IS NOT NULL)
      )`,
    ),
    check(
      "result_member_merge_commands_completion_check",
      sql`(${t.state} = 'committed') = (${t.reviewId} IS NOT NULL AND ${t.committedAt} IS NOT NULL AND ${t.acceptedHeadSha} IS NOT NULL AND ${t.mergeSha} IS NOT NULL)`,
    ),
  ],
);

/** One validation report linked to one exact Result attempt. */
export const resultValidationLinks = pgTable(
  "result_validation_links",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    resultId: text("result_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    validationId: text("validation_id").notNull(),
    /** Task that owns the validation row. Goal-child validations belong to the goal task. */
    validationTaskId: text("validation_task_id").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("result_validation_links_validation_uidx").on(t.validationId),
    unique("result_validation_links_attempt_validation_uidx").on(t.attemptId, t.validationId),
    foreignKey({
      columns: [t.projectId, t.taskId, t.resultId, t.attemptId],
      foreignColumns: [
        resultAttempts.projectId,
        resultAttempts.taskId,
        resultAttempts.resultId,
        resultAttempts.id,
      ],
      name: "result_validation_links_attempt_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.validationTaskId, t.validationId],
      foreignColumns: [validations.taskId, validations.id],
      name: "result_validation_links_validation_fkey",
    }).onDelete("restrict"),
  ],
);

export const validationFindingStatusEnum = ["open", "closed"] as const;
export type ValidationFindingStatus = (typeof validationFindingStatusEnum)[number];
export const validationFindingClosedReasonEnum = [
  "resolved",
  "superseded",
  "rejected",
  "budget_exhausted",
  "accepted",
  "cancelled",
] as const;
export type ValidationFindingClosedReason = (typeof validationFindingClosedReasonEnum)[number];
export const validationFindingDecisionEnum = [
  /** The column default `reportFinding` writes: nobody has acted on this yet. */
  "fix",
  /** The coordinator repaired it and asks for re-verification. */
  "fixed",
  "wont_fix",
  /** The owner closed the finding. */
  "reject",
  /** The owner answered an escalation; `authorizedChange` holds the chosen text. */
  "answer",
] as const;
export type ValidationFindingDecision = (typeof validationFindingDecisionEnum)[number];
/**
 * `suggested`: the validator thinks the owner should decide; the coordinator
 * triages it. `pending`: the coordinator escalated it; only the owner resolves it.
 */
export const validationFindingDecisionStatusEnum = [
  "none",
  "suggested",
  "pending",
  "resolved",
] as const;
export type ValidationFindingDecisionStatus = (typeof validationFindingDecisionStatusEnum)[number];

/** Server-normalized validation finding. */
export const validationFindings = pgTable(
  "validation_findings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    validationId: text("validation_id")
      .notNull()
      .references(() => validations.id, { onDelete: "cascade" }),
    attemptId: text("attempt_id"),
    submittedHeadSha: text("submitted_head_sha"),
    position: integer("position").notNull(),
    severity: text("severity").$type<ValidationItem["severity"]>().notNull(),
    title: text("title").notNull(),
    detail: text("detail"),
    path: text("path"),
    artifactIds: jsonb("artifact_ids")
      .$type<string[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    refs: jsonb("refs").$type<ValidationFindingRef[]>(),
    status: text("status").$type<ValidationFindingStatus>(),
    closedReason: text("closed_reason").$type<ValidationFindingClosedReason>(),
    decision: text("decision").$type<ValidationFindingDecision>(),
    decisionStatus: text("decision_status").$type<ValidationFindingDecisionStatus>(),
    proposal: text("proposal"),
    /** The owner's choices on a coordinator escalation, in display order. Root rows only. */
    decisionOptions: jsonb("decision_options").$type<string[]>(),
    authorizedChange: text("authorized_change"),
    supersedesFindingId: text("supersedes_finding_id").references(
      (): AnyPgColumn => validationFindings.id,
      { onDelete: "restrict" },
    ),
    lineageRootFindingId: text("lineage_root_finding_id")
      .notNull()
      .references((): AnyPgColumn => validationFindings.id, { onDelete: "restrict" }),
    reverifyValidationId: text("reverify_validation_id").references(() => validations.id, {
      onDelete: "restrict",
    }),
    /**
     * The replacement goal child currently responsible for this finding.
     * This pointer deliberately uses a single-column SET NULL FK so destination
     * deletion can preserve the finding. Writers must recheck that source and
     * destination belong to the same project under their task locks.
     */
    carriedToTaskId: text("carried_to_task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    closedAt: timestamp("closed_at", { mode: "date", withTimezone: true }),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }),
    commandId: text("command_id"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("validation_findings_validation_position_uidx").on(t.validationId, t.position),
    unique("validation_findings_project_validation_id_uidx").on(t.projectId, t.validationId, t.id),
    unique("validation_findings_project_id_uidx").on(t.projectId, t.id),
    unique("validation_findings_validation_command_uidx").on(t.validationId, t.commandId),
    unique("validation_findings_supersedes_uidx").on(t.supersedesFindingId),
    index("validation_findings_lineage_root_idx").on(t.lineageRootFindingId),
    index("validation_findings_reverify_validation_idx").on(t.reverifyValidationId),
    index("validation_findings_carried_to_task_idx").on(t.carriedToTaskId),
    check(
      "validation_findings_status_check",
      sql`${t.status} IS NULL OR ${t.status} IN ('open', 'closed')`,
    ),
    check(
      "validation_findings_closed_reason_check",
      sql`${t.closedReason} IS NULL OR ${t.closedReason} IN ('resolved', 'superseded', 'rejected', 'budget_exhausted', 'accepted', 'cancelled')`,
    ),
    check(
      "validation_findings_decision_check",
      sql`${t.decision} IS NULL OR ${t.decision} IN ('fix', 'fixed', 'wont_fix', 'reject', 'answer')`,
    ),
    check(
      "validation_findings_decision_status_check",
      sql`${t.decisionStatus} IS NULL OR ${t.decisionStatus} IN ('none', 'suggested', 'pending', 'resolved')`,
    ),
  ],
);

export const taskAttachmentKindEnum = [
  "document",
  "wireframe",
  "wireframeRevision",
  "task",
  "todo",
  "plan",
  "planRevision",
  "result",
  "resultAttempt",
  "resultItem",
  "validation",
  "validationFinding",
  "artifact",
  "observation",
] as const;
export type TaskAttachmentKind = (typeof taskAttachmentKindEnum)[number];
export type TaskAttachmentWireframeRole = "participation" | "citation";

/** A task grant, its exact attachment target, and independent retention provenance. */
export const taskAttachments = pgTable(
  "task_attachments",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    taskProjectId: text("task_project_id").notNull(),
    taskId: text("task_id").notNull(),
    sourceProjectId: text("source_project_id").notNull(),
    kind: text("kind").$type<TaskAttachmentKind>().notNull(),
    setup: boolean("setup").notNull().default(false),
    independent: boolean("independent").notNull().default(false),
    /** An inert persisted legacy row awaiting setup provenance classification. */
    originPending: boolean("origin_pending").notNull().default(false),
    citationUserId: text("citation_user_id").references(() => users.id, { onDelete: "set null" }),
    citationAgentId: integer("citation_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    revokedAt: timestamp("revoked_at", { mode: "date", withTimezone: true }),

    /** Only task-owned targets pin the owning task; documents and wireframes pin identities. */
    retentionSourceTaskId: text("retention_source_task_id"),
    documentId: text("document_id"),
    wireframeId: text("wireframe_id"),
    wireframeRevisionId: text("wireframe_revision_id"),
    todoId: text("todo_id"),
    planCycle: integer("plan_cycle"),
    planId: text("plan_id"),
    resultId: text("result_id"),
    resultAttemptId: text("result_attempt_id"),
    resultItemId: text("result_item_id"),
    validationId: text("validation_id"),
    validationFindingId: text("validation_finding_id"),
    artifactId: text("artifact_id"),
    observationDocumentId: text("observation_document_id"),
    observationId: text("observation_id"),
    wireframeRole: text("wireframe_role").$type<TaskAttachmentWireframeRole>(),

    // Document grants carry consumption state and permission independently of citation provenance.
    role: text("role").$type<TaskDocumentAttachmentRole>(),
    agentAccess: text("agent_access").$type<TaskDocumentAgentAccess>(),
    consumedRevisionId: text("consumed_revision_id"),
    firstConsumedRevisionId: text("first_consumed_revision_id"),
    grantedByUserId: text("granted_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    grantedByAgentId: integer("granted_by_agent_id").references(() => agents.id, {
      onDelete: "restrict",
    }),
    revokedByUserId: text("revoked_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    revokedByAgentId: integer("revoked_by_agent_id").references(() => agents.id, {
      onDelete: "restrict",
    }),
  },
  (t) => [
    index("task_attachments_recipient_idx").on(t.taskProjectId, t.taskId),
    index("task_attachments_task_idx").on(t.taskId),
    index("task_attachments_source_project_idx").on(t.sourceProjectId),
    index("task_attachments_account_recipient_fk_idx").on(t.accountId, t.taskProjectId),
    index("task_attachments_account_source_fk_idx").on(t.accountId, t.sourceProjectId),
    index("task_attachments_source_task_fk_idx").on(t.sourceProjectId, t.retentionSourceTaskId),
    index("task_attachments_active_inbound_idx")
      .on(t.retentionSourceTaskId, t.taskId)
      .where(
        sql`${t.revokedAt} IS NULL AND NOT ${t.originPending} AND ${t.retentionSourceTaskId} IS NOT NULL`,
      ),
    index("task_attachments_citation_user_idx").on(t.citationUserId),
    index("task_attachments_citation_agent_idx").on(t.citationAgentId),
    index("task_attachments_granted_user_idx").on(t.grantedByUserId),
    index("task_attachments_granted_agent_idx").on(t.grantedByAgentId),
    index("task_attachments_revoked_user_idx").on(t.revokedByUserId),
    index("task_attachments_revoked_agent_idx").on(t.revokedByAgentId),
    // Identity lookups for release and pin probes do not carry the source project.
    index("task_attachments_document_idx").on(t.documentId),
    index("task_attachments_wireframe_idx").on(t.wireframeId),
    index("task_attachments_observation_document_idx").on(t.observationDocumentId),
    index("task_attachments_active_document_pin_idx")
      .on(t.documentId)
      .where(sql`${t.kind} = 'document' AND ${t.revokedAt} IS NULL AND NOT ${t.originPending}`),
    index("task_attachments_active_observation_pin_idx")
      .on(t.observationDocumentId)
      .where(sql`${t.kind} = 'observation' AND ${t.revokedAt} IS NULL AND NOT ${t.originPending}`),
    index("task_attachments_document_fk_idx").on(t.sourceProjectId, t.documentId),
    index("task_attachments_revision_fk_idx").on(t.documentId, t.consumedRevisionId),
    index("task_attachments_first_revision_fk_idx").on(t.documentId, t.firstConsumedRevisionId),
    index("task_attachments_wireframe_fk_idx").on(t.sourceProjectId, t.wireframeId),
    index("task_attachments_wireframe_rev_fk_idx").on(t.wireframeId, t.wireframeRevisionId),
    index("task_attachments_todo_fk_idx").on(t.retentionSourceTaskId, t.todoId),
    index("task_attachments_plan_cycle_fk_idx").on(t.retentionSourceTaskId, t.planCycle),
    index("task_attachments_plan_fk_idx").on(t.retentionSourceTaskId, t.planId),
    index("task_attachments_result_fk_idx").on(
      t.sourceProjectId,
      t.retentionSourceTaskId,
      t.resultId,
    ),
    index("task_attachments_attempt_fk_idx").on(
      t.sourceProjectId,
      t.retentionSourceTaskId,
      t.resultId,
      t.resultAttemptId,
    ),
    index("task_attachments_item_fk_idx").on(t.resultAttemptId, t.resultItemId),
    index("task_attachments_validation_fk_idx").on(t.retentionSourceTaskId, t.validationId),
    index("task_attachments_finding_fk_idx").on(
      t.sourceProjectId,
      t.validationId,
      t.validationFindingId,
    ),
    index("task_attachments_artifact_fk_idx").on(
      t.sourceProjectId,
      t.retentionSourceTaskId,
      t.artifactId,
    ),
    index("task_attachments_observation_fk_idx").on(
      t.sourceProjectId,
      t.observationDocumentId,
      t.observationId,
    ),
    uniqueIndex("task_attachments_active_document_uidx")
      .on(t.taskId, t.documentId)
      .where(sql`${t.kind} = 'document' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_wireframe_uidx")
      .on(t.taskId, t.wireframeId, t.wireframeRole)
      .where(sql`${t.kind} = 'wireframe' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_wireframe_revision_uidx")
      .on(t.taskId, t.wireframeRevisionId)
      .where(sql`${t.kind} = 'wireframeRevision' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_task_uidx")
      .on(t.taskId, t.retentionSourceTaskId)
      .where(sql`${t.kind} = 'task' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_todo_uidx")
      .on(t.taskId, t.todoId)
      .where(sql`${t.kind} = 'todo' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_plan_uidx")
      .on(t.taskId, t.retentionSourceTaskId, t.planCycle)
      .where(sql`${t.kind} = 'plan' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_plan_revision_uidx")
      .on(t.taskId, t.planId)
      .where(sql`${t.kind} = 'planRevision' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_result_uidx")
      .on(t.taskId, t.resultId)
      .where(sql`${t.kind} = 'result' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_result_attempt_uidx")
      .on(t.taskId, t.resultAttemptId)
      .where(sql`${t.kind} = 'resultAttempt' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_result_item_uidx")
      .on(t.taskId, t.resultItemId)
      .where(sql`${t.kind} = 'resultItem' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_validation_uidx")
      .on(t.taskId, t.validationId)
      .where(sql`${t.kind} = 'validation' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_validation_finding_uidx")
      .on(t.taskId, t.validationFindingId)
      .where(sql`${t.kind} = 'validationFinding' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_artifact_uidx")
      .on(t.taskId, t.artifactId)
      .where(sql`${t.kind} = 'artifact' AND ${t.revokedAt} IS NULL`),
    uniqueIndex("task_attachments_active_observation_uidx")
      .on(t.taskId, t.observationId)
      .where(sql`${t.kind} = 'observation' AND ${t.revokedAt} IS NULL`),
    foreignKey({
      columns: [t.accountId, t.taskProjectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "task_attachments_account_recipient_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.accountId, t.sourceProjectId],
      foreignColumns: [projects.accountId, projects.id],
      name: "task_attachments_account_source_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.taskProjectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "task_attachments_recipient_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sourceProjectId, t.retentionSourceTaskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "task_attachments_source_task_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sourceProjectId, t.documentId],
      foreignColumns: [documents.projectId, documents.id],
      name: "task_attachments_document_target_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.consumedRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "task_attachments_revision_target_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.documentId, t.firstConsumedRevisionId],
      foreignColumns: [documentRevisions.documentId, documentRevisions.id],
      name: "task_attachments_first_revision_target_fkey",
    }).onDelete("restrict"),
    foreignKey({
      columns: [t.sourceProjectId, t.wireframeId],
      foreignColumns: [wireframes.projectId, wireframes.id],
      name: "task_attachments_wireframe_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.wireframeId, t.wireframeRevisionId],
      foreignColumns: [wireframeRevisions.wireframeId, wireframeRevisions.id],
      name: "task_attachments_wireframe_rev_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.retentionSourceTaskId, t.todoId],
      foreignColumns: [todos.taskId, todos.id],
      name: "task_attachments_todo_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.retentionSourceTaskId, t.planCycle],
      foreignColumns: [taskPlanCycleClaims.taskId, taskPlanCycleClaims.cycle],
      name: "task_attachments_plan_cycle_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.retentionSourceTaskId, t.planId],
      foreignColumns: [plans.taskId, plans.id],
      name: "task_attachments_plan_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sourceProjectId, t.retentionSourceTaskId, t.resultId],
      foreignColumns: [taskResults.projectId, taskResults.taskId, taskResults.id],
      name: "task_attachments_result_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sourceProjectId, t.retentionSourceTaskId, t.resultId, t.resultAttemptId],
      foreignColumns: [
        resultAttempts.projectId,
        resultAttempts.taskId,
        resultAttempts.resultId,
        resultAttempts.id,
      ],
      name: "task_attachments_attempt_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.resultAttemptId, t.resultItemId],
      foreignColumns: [resultItems.attemptId, resultItems.id],
      name: "task_attachments_item_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.retentionSourceTaskId, t.validationId],
      foreignColumns: [validations.taskId, validations.id],
      name: "task_attachments_validation_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sourceProjectId, t.validationId, t.validationFindingId],
      foreignColumns: [
        validationFindings.projectId,
        validationFindings.validationId,
        validationFindings.id,
      ],
      name: "task_attachments_finding_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sourceProjectId, t.retentionSourceTaskId, t.artifactId],
      foreignColumns: [artifacts.projectId, artifacts.taskId, artifacts.id],
      name: "task_attachments_artifact_target_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.sourceProjectId, t.observationDocumentId, t.observationId],
      foreignColumns: [
        documentObservations.projectId,
        documentObservations.documentId,
        documentObservations.id,
      ],
      name: "task_attachments_observation_target_fkey",
    }).onDelete("cascade"),
    check(
      "task_attachments_target_check",
      sql`num_nonnulls(${t.documentId}, ${t.wireframeId}, ${t.wireframeRevisionId}, ${t.todoId}, ${t.planCycle}, ${t.planId}, ${t.resultId}, ${t.resultAttemptId}, ${t.resultItemId}, ${t.validationId}, ${t.validationFindingId}, ${t.artifactId}, ${t.observationDocumentId}, ${t.observationId}) =
        CASE ${t.kind}
          WHEN 'document' THEN CASE WHEN ${t.documentId} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'wireframe' THEN CASE WHEN ${t.wireframeId} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'wireframeRevision' THEN CASE WHEN ${t.wireframeId} IS NOT NULL AND ${t.wireframeRevisionId} IS NOT NULL THEN 2 ELSE -1 END
          WHEN 'task' THEN 0
          WHEN 'todo' THEN CASE WHEN ${t.todoId} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'plan' THEN CASE WHEN ${t.planCycle} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'planRevision' THEN CASE WHEN ${t.planId} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'result' THEN CASE WHEN ${t.resultId} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'resultAttempt' THEN CASE WHEN ${t.resultId} IS NOT NULL AND ${t.resultAttemptId} IS NOT NULL THEN 2 ELSE -1 END
          WHEN 'resultItem' THEN CASE WHEN ${t.resultId} IS NOT NULL AND ${t.resultAttemptId} IS NOT NULL AND ${t.resultItemId} IS NOT NULL THEN 3 ELSE -1 END
          WHEN 'validation' THEN CASE WHEN ${t.validationId} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'validationFinding' THEN CASE WHEN ${t.validationId} IS NOT NULL AND ${t.validationFindingId} IS NOT NULL THEN 2 ELSE -1 END
          WHEN 'artifact' THEN CASE WHEN ${t.artifactId} IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'observation' THEN CASE WHEN ${t.observationDocumentId} IS NOT NULL AND ${t.observationId} IS NOT NULL THEN 2 ELSE -1 END
          ELSE -1
        END`,
    ),
    check(
      "task_attachments_source_task_check",
      sql`(${t.kind} NOT IN ('document', 'wireframe', 'wireframeRevision', 'observation'))
        = (${t.retentionSourceTaskId} IS NOT NULL)`,
    ),
    check(
      "task_attachments_wireframe_role_check",
      sql`CASE ${t.kind}
        WHEN 'wireframe' THEN ${t.wireframeRole} IS NOT NULL
          AND (${t.wireframeRole} = 'citation' OR
            (${t.wireframeRole} = 'participation' AND ${t.sourceProjectId} = ${t.taskProjectId}))
        WHEN 'wireframeRevision' THEN ${t.wireframeRole} IS NOT NULL AND ${t.wireframeRole} = 'citation'
        ELSE ${t.wireframeRole} IS NULL
      END`,
    ),
    check(
      "task_attachments_origin_check",
      sql`(${t.revokedAt} IS NOT NULL OR ${t.setup} OR ${t.independent} OR ${t.originPending})
        AND (NOT ${t.originPending} OR (
          ${t.revokedAt} IS NULL AND NOT ${t.setup} AND NOT ${t.independent}
          AND (${t.kind} = 'document' OR (${t.kind} = 'wireframe' AND ${t.wireframeRole} = 'participation'))
        ))`,
    ),
    check(
      "task_attachments_document_fields_check",
      sql`CASE WHEN ${t.kind} = 'document' THEN
        ${t.role} IS NOT NULL AND ${t.role} IN ('reference', 'dependency')
        AND ${t.agentAccess} IS NOT NULL AND ${t.agentAccess} IN ('read', 'edit')
        AND ${t.consumedRevisionId} IS NOT NULL AND ${t.firstConsumedRevisionId} IS NOT NULL
        AND num_nonnulls(${t.grantedByUserId}, ${t.grantedByAgentId}) = 1
        AND num_nonnulls(${t.revokedByUserId}, ${t.revokedByAgentId}) =
          CASE WHEN ${t.revokedAt} IS NULL THEN 0 ELSE 1 END
        AND ${t.citationUserId} IS NULL AND ${t.citationAgentId} IS NULL
      ELSE num_nonnulls(${t.role}, ${t.agentAccess}, ${t.consumedRevisionId},
        ${t.firstConsumedRevisionId}, ${t.grantedByUserId}, ${t.grantedByAgentId},
        ${t.revokedByUserId}, ${t.revokedByAgentId}) = 0 END`,
    ),
  ],
);

/** Expiring scheduler hints; the cited live external edge must be rechecked before deferral. */
export const taskRetentionBlockedWitnesses = pgTable(
  "task_retention_blocked_witnesses",
  {
    accountId: text("account_id").notNull(),
    taskId: text("task_id").notNull(),
    attachmentId: text("attachment_id").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.taskId] }),
    index("task_retention_blocked_witnesses_expiry_idx").on(t.expiresAt, t.accountId, t.taskId),
  ],
);

export const findingDecisionEnum = [
  "fix",
  "fixed",
  "wont_fix",
  "reject",
  "answer",
  /** An owner comment: history only, it changes no finding state. */
  "comment",
  "needs_decision",
] as const;
export type FindingDecision = (typeof findingDecisionEnum)[number];
export const findingDecisionActorKindEnum = [
  "user",
  "collab_parent",
  "goalie",
  "coordinator",
  "validator",
  "system",
] as const;
export type FindingDecisionActorKind = (typeof findingDecisionActorKindEnum)[number];

/** Append-only actor history for one validation finding. */
export const findingDecisions = pgTable(
  "finding_decisions",
  {
    id: text("id").primaryKey(),
    findingId: text("finding_id").notNull(),
    projectId: text("project_id").notNull(),
    seq: integer("seq").notNull(),
    decision: text("decision").$type<FindingDecision>().notNull(),
    actorKind: text("actor_kind").$type<FindingDecisionActorKind>().notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "set null" }),
    actorAgentId: integer("actor_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    comment: text("comment"),
    authorizedChange: text("authorized_change"),
    commandScopeTaskId: text("command_scope_task_id"),
    commandId: text("command_id"),
    commandRequestHash: char("command_request_hash", { length: 64 }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("finding_decisions_finding_project_fk_idx").on(t.findingId, t.projectId),
    index("finding_decisions_actor_agent_id_idx").on(t.actorAgentId),
    unique("finding_decisions_finding_seq_uidx").on(t.findingId, t.seq),
    uniqueIndex("finding_decisions_command_uidx")
      .on(t.commandScopeTaskId, t.commandId)
      .where(sql`${t.commandId} IS NOT NULL`),
    foreignKey({
      columns: [t.findingId, t.projectId],
      foreignColumns: [validationFindings.id, validationFindings.projectId],
      name: "finding_decisions_finding_project_fkey",
    }).onDelete("cascade"),
    check("finding_decisions_seq_check", sql`${t.seq} >= 1`),
    check(
      "finding_decisions_decision_check",
      sql`${t.decision} IN ('fix', 'fixed', 'wont_fix', 'reject', 'answer', 'comment', 'needs_decision')`,
    ),
    check(
      "finding_decisions_actor_kind_check",
      sql`${t.actorKind} IN ('user', 'goalie', 'collab_parent', 'coordinator', 'validator', 'system')`,
    ),
    check(
      "finding_decisions_command_shape_check",
      sql`num_nonnulls(${t.commandScopeTaskId}, ${t.commandId}, ${t.commandRequestHash}) IN (0, 3)`,
    ),
  ],
);

export interface ValidationSettlementDeliveryFindingPayload {
  id: string;
  ref: string;
  severity: ValidationItem["severity"];
  title: string;
  detail: string | null;
  path: string | null;
  refs: ValidationFindingRef[];
  decisionStatus: ValidationFindingDecisionStatus | null;
  /** Omitted on legacy reports; current reports include repair lifecycle state. */
  status?: ValidationFindingStatus | null;
  closedReason?: ValidationFindingClosedReason | null;
  proposal: string | null;
}

export interface ValidationSettlementDeliveryPassPayload {
  validationId: string;
  validationRef: string;
  /**
   * Terminal status of the pass. Formatters treat an omitted status as a
   * completed pass for compatibility with stored event payloads.
   */
  status?: ValidationStatus;
  unavailableCode?: string | null;
  requestedRoleSlug: string | null;
  requesterKind: ValidationRequesterKind;
  requestedByAgentId: number | null;
  requesterUserId: string | null;
  requesterTaskId: string | null;
  summary: string | null;
  findings: ValidationSettlementDeliveryFindingPayload[];
}

export interface ValidationSettlementDeliveryIntentPayload {
  roundId: string;
  projectId: string;
  taskId: string;
  targetKind: ValidationTargetKind;
  planId: string | null;
  resultId: string | null;
  attemptId: string | null;
  passes: ValidationSettlementDeliveryPassPayload[];
}

export interface OwnerNotificationIntentPayload {
  projectId: string;
  taskId: string;
  findingId: string;
  decisionId: string;
  decision: "needs_decision";
  actorAgentId: number;
}

/** Provider-neutral request to tell a finding's owner about a coordinator decision. */
export const ownerNotificationIntents = pgTable(
  "owner_notification_intents",
  {
    id: text("id").primaryKey(),
    materializeRetryAttempts: integer("materialize_retry_attempts").notNull().default(0),
    materializeRetryFirstFailedAt: timestamp("materialize_retry_first_failed_at", {
      mode: "date",
      withTimezone: true,
    }),
    materializeRetryNotBefore: timestamp("materialize_retry_not_before", {
      mode: "date",
      withTimezone: true,
    }),
    materializeRetryGaveUpAt: timestamp("materialize_retry_gave_up_at", {
      mode: "date",
      withTimezone: true,
    }),
    materializeRetryLastError: text("materialize_retry_last_error"),
    settlementReason: text("settlement_reason"),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    findingId: text("finding_id").notNull(),
    decisionId: text("decision_id")
      .notNull()
      .references(() => findingDecisions.id, { onDelete: "cascade" }),
    payload: jsonb("payload").$type<OwnerNotificationIntentPayload>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    consumedAt: timestamp("consumed_at", { mode: "date", withTimezone: true }),
    materializeAt: timestamp("materialize_at", { mode: "date", withTimezone: true }).defaultNow(),
    materializeClaimToken: text("materialize_claim_token"),
    materializeClaimUntil: timestamp("materialize_claim_until", {
      mode: "date",
      withTimezone: true,
    }),
  },
  (t) => [
    index("owner_notification_intents_finding_project_fk_idx").on(t.findingId, t.projectId),
    index("owner_notification_intents_project_id_task_id_idx").on(t.projectId, t.taskId),
    index("owner_notification_intents_materialize_at_idx")
      .on(effectiveDueAtSql(t.materializeAt, t.materializeRetryNotBefore), t.id)
      .where(
        sql`${t.materializeAt} IS NOT NULL AND ${t.materializeClaimToken} IS NULL AND ${t.materializeRetryGaveUpAt} IS NULL`,
      ),
    index("owner_notification_intents_materialize_claim_idx")
      .on(t.materializeClaimUntil)
      .where(sql`${t.materializeClaimUntil} IS NOT NULL`),

    unique("owner_notification_intents_decision_uidx").on(t.decisionId),
    index("owner_notification_intents_pending_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.consumedAt} IS NULL`),
    foreignKey({
      columns: [t.projectId, t.taskId],
      foreignColumns: [tasks.projectId, tasks.id],
      name: "owner_notification_intents_project_task_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.findingId, t.projectId],
      foreignColumns: [validationFindings.id, validationFindings.projectId],
      name: "owner_notification_intents_finding_project_fkey",
    }).onDelete("cascade"),
  ],
);

/** Durable pre-cleanup exclusion owned by one retention pass. */
export const taskRetentionClaims = pgTable(
  "task_retention_claims",
  {
    taskId: text("task_id")
      .primaryKey()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** Null resolves to taskId for single-task claims. */
    leaseOwnerTaskId: text("lease_owner_task_id").references(() => tasks.id, {
      onDelete: "cascade",
    }),
    token: text("token").notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index("task_retention_claims_lease_owner_idx").on(t.leaseOwnerTaskId)],
);

/**
 * Scheduler-only enrollment fences. No owner FK: deletion must not erase the
 * lock identity while its dependent rows are still cascading.
 */
export const taskRetentionGuards = pgTable(
  "task_retention_guards",
  {
    kind: text("kind").$type<"project" | "task">().notNull(),
    ownerId: text("owner_id").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.kind, t.ownerId] }),
    check("task_retention_guards_kind_check", sql`${t.kind} IN ('project', 'task')`),
  ],
);

/** Reap only deleted owners without scanning live guards or upgrading a writer's guard lock. */
export const taskRetentionRetiredGuards = pgTable(
  "task_retention_retired_guards",
  {
    kind: text("kind").$type<"project" | "task">().notNull(),
    ownerId: text("owner_id").notNull(),
  },
  (t) => [primaryKey({ columns: [t.kind, t.ownerId] })],
);

/** One non-renewable proof per initiating scheduler lease, not per group member. */
export const taskRetentionCleanupWitnesses = pgTable(
  "task_retention_cleanup_witnesses",
  {
    ownerId: text("owner_id").notNull(),
    token: text("token").notNull(),
    dirty: boolean("dirty").notNull().default(false),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.ownerId, t.token] }),
    index("task_retention_cleanup_witnesses_expiry_idx").on(t.expiresAt, t.ownerId, t.token),
  ],
);

/**
 * A short-lived bearer handle that lets one Slack user review one exact Result
 * attempt from a Work Object details panel. Only the SHA-256 of the 32-byte
 * random token is stored; the raw token lives in the embed URL. It grants no
 * session. Every use rechecks the binding, the identity mapping and account
 * membership (`integrations/slack/review-capability.ts`). Every FK cascades, so
 * the row adds no RESTRICT edge to deletion.
 */
export const slackReviewCapabilities = pgTable(
  "slack_review_capabilities",
  {
    id: text("id").primaryKey(),
    projectionId: uuid("projection_id").references(() => slackResultCardProjections.id, {
      onDelete: "cascade",
    }),
    tokenHash: text("token_hash").notNull(),
    accountId: text("account_id").notNull(),
    accountIntegrationId: text("account_integration_id").notNull(),
    projectIntegrationId: text("project_integration_id").notNull(),
    externalWorkspaceId: text("external_workspace_id").notNull(),
    externalUserId: text("external_user_id").notNull(),
    userId: text("user_id").notNull(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id").notNull(),
    resultId: text("result_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("slack_review_capabilities_projection_id_idx").on(t.projectionId),
    uniqueIndex("slack_review_capabilities_token_hash_uidx").on(t.tokenHash),
    index("slack_review_capabilities_expires_idx").on(t.expiresAt),
    index("slack_review_capabilities_attempt_idx").on(t.attemptId),
    foreignKey({
      columns: [t.accountId, t.accountIntegrationId],
      foreignColumns: [accountIntegrations.accountId, accountIntegrations.id],
      name: "slack_review_capabilities_installation_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.projectId, t.projectIntegrationId],
      foreignColumns: [projectIntegrations.projectId, projectIntegrations.id],
      name: "slack_review_capabilities_binding_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.accountId, t.userId],
      foreignColumns: [members.organizationId, members.userId],
      name: "slack_review_capabilities_member_fkey",
    }).onDelete("cascade"),
    foreignKey({
      columns: [t.projectId, t.attemptId],
      foreignColumns: [resultAttempts.projectId, resultAttempts.id],
      name: "slack_review_capabilities_attempt_fkey",
    }).onDelete("cascade"),
    check(
      "slack_review_capabilities_ttl_check",
      sql`${t.expiresAt} <= ${t.createdAt} + interval '10 minutes'`,
    ),
  ],
);

/** Slack installation credentials and workspace state, one row per Slack account integration. */
export const slackInstallationSecrets = pgTable(
  "slack_installation_secrets",
  {
    accountIntegrationId: text("account_integration_id").primaryKey(),
    accountId: text("account_id").notNull(),
    provider: integrationProviderEnum("provider").notNull().default("slack"),
    externalWorkspaceId: text("external_workspace_id").notNull(),
    externalWorkspaceName: text("external_workspace_name"),
    botToken: text("bot_token_ciphertext").notNull(),
    botTokenFingerprint: text("bot_token_fingerprint").notNull(),
    signingSecret: text("signing_secret_ciphertext").notNull(),
    botUserId: text("bot_user_id").notNull(),
    appId: text("app_id"),
    botId: text("bot_id"),
    selfServeClaimEnabled: boolean("self_serve_claim_enabled").notNull(),
    defaultProjectId: text("default_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    rateLimitedAt: timestamp("rate_limited_at", { mode: "date", withTimezone: true }),
    rateLimitedMinute: integer("rate_limited_minute"),
    lastInboundEventAt: timestamp("last_inbound_event_at", { mode: "date", withTimezone: true }),
    lastInboundEventType: text("last_inbound_event_type"),
    lastInboundEventChannelId: text("last_inbound_event_channel_id"),
    healthCheckedAt: timestamp("health_checked_at", { mode: "date", withTimezone: true }),
    healthError: text("health_error"),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index("slack_installation_secrets_bot_token_fingerprint_idx").on(t.botTokenFingerprint),
    uniqueIndex("slack_installation_secrets_account_workspace_uidx").on(
      t.accountId,
      t.externalWorkspaceId,
    ),
    foreignKey({
      columns: [t.accountId, t.provider, t.accountIntegrationId],
      foreignColumns: [
        accountIntegrations.accountId,
        accountIntegrations.provider,
        accountIntegrations.id,
      ],
      name: "slack_installation_secrets_integration_fkey",
    }).onDelete("cascade"),
    check("slack_installation_secrets_provider_check", sql`${t.provider} = 'slack'`),
  ],
);

/** Slack-only project binding settings copied one-to-one during expansion. */
export const slackProjectBindingSettings = pgTable(
  "slack_project_binding_settings",
  {
    projectIntegrationId: text("project_integration_id").primaryKey(),
    projectId: text("project_id").notNull(),
    taskNotificationsEnabled: boolean("task_notifications_enabled").notNull(),
    rosterScanState: text("roster_scan_state").$type<RosterScanState>().notNull(),
    rosterScanStartedAt: timestamp("roster_scan_started_at", { mode: "date", withTimezone: true }),
    rosterScanCompletedAt: timestamp("roster_scan_completed_at", {
      mode: "date",
      withTimezone: true,
    }),
    rosterScanError: text("roster_scan_error"),
    rosterScanTruncated: boolean("roster_scan_truncated").notNull(),
    rosterWarningsOverflow: integer("roster_warnings_overflow").notNull(),
    rosterWarnings: jsonb("roster_warnings").$type<SlackRosterWarning[]>().notNull(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    foreignKey({
      columns: [t.projectId, t.projectIntegrationId],
      foreignColumns: [projectIntegrations.projectId, projectIntegrations.id],
      name: "slack_project_binding_settings_integration_fkey",
    }).onDelete("cascade"),
    check(
      "slack_project_binding_settings_roster_state_check",
      sql`${t.rosterScanState} IN ('pending', 'running', 'done', 'error')`,
    ),
    check(
      "slack_project_binding_settings_roster_overflow_check",
      sql`${t.rosterWarningsOverflow} >= 0`,
    ),
  ],
);

/** Drizzle schema object for migrations & queries. */
/** Complete custom MCP sets awaiting runtime acknowledgement. */
export const mcpConfigDeliveries = pgTable(
  "mcp_config_deliveries",
  {
    agentId: integer("agent_id")
      .primaryKey()
      .references(() => agents.id, { onDelete: "cascade" }),
    runtimeId: text("runtime_id").notNull(),
    executionGeneration: integer("execution_generation").notNull(),
    spawnIncarnationId: text("spawn_incarnation_id").notNull(),
    revision: bigint("revision", { mode: "number" }).notNull(),
    commandId: text("command_id").notNull(),
    servers: jsonb("servers")
      .$type<
        Extract<
          import("@/server/runtime/protocol").RuntimeCommandBody,
          { type: "UpdateMcpServers" }
        >["servers"]
      >()
      .notNull(),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
  },
  (t) => [
    index("mcp_config_deliveries_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.agentId)
      .where(sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL`),
    index("mcp_config_deliveries_claim_idx")
      .on(t.claimUntil, t.agentId)
      .where(sql`${t.claimUntil} IS NOT NULL`),
  ],
);

/** Immutable credential expiry witness for a dispatched spawn command. */
export const spawnCredentialWitnesses = pgTable(
  "spawn_credential_witnesses",
  {
    commandId: text("command_id").primaryKey(),
    rootCommandId: text("root_command_id").notNull(),
    effectId: text("effect_id")
      .notNull()
      .references(() => taskEffects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runtimeId: text("runtime_id").notNull(),
    generation: integer("generation").notNull(),
    incarnation: text("incarnation").notNull(),
    repoExpiries: jsonb("repo_expiries").$type<SpawnRepoExpiry[]>().notNull(),
    reissued: boolean("reissued").notNull().default(false),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    kind: text("kind").$type<"start" | "wake">().notNull(),
  },
  (t) => [
    index("spawn_credential_witnesses_effect_id_idx").on(t.effectId),
    index("spawn_credential_witnesses_task_id_idx").on(t.taskId),
    uniqueIndex("spawn_credential_witnesses_owner_uidx").on(t.agentId, t.generation, t.incarnation),
  ],
);

/** Durable Claude capture identity and replacement dispatch owner. */
export const forkSpawnAttempts = pgTable(
  "fork_spawn_attempts",
  {
    attemptId: text("attempt_id").primaryKey(),
    demandAt: timestamp("demand_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    demandOrderId: text("demand_order_id"),
    batchId: text("batch_id"),
    rootAttemptId: text("root_attempt_id").notNull(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    runtimeId: text("runtime_id").notNull(),
    generation: integer("generation").notNull(),
    incarnation: text("incarnation").notNull(),
    repoExpiries: jsonb("repo_expiries").$type<SpawnRepoExpiry[]>().notNull(),
    reissued: boolean("reissued").notNull().default(false),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    sourceSessionId: text("source_session_id").notNull(),
    sourceAgentId: integer("source_agent_id").notNull(),
    captureId: text("capture_id"),
    captureError: text("capture_error"),
    runtimeCommandId: text("runtime_command_id").notNull(),
    state: text("state")
      .$type<
        | "waiting_slot"
        | "dispatching"
        | "captured"
        | "failed"
        | "reissue_pending"
        | "superseded"
        | "cancelled"
      >()
      .notNull(),
    dueAt: timestamp("due_at", { mode: "date", withTimezone: true }),
    claimToken: text("claim_token"),
    claimUntil: timestamp("claim_until", { mode: "date", withTimezone: true }),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryFirstFailedAt: timestamp("retry_first_failed_at", { mode: "date", withTimezone: true }),
    retryNotBefore: timestamp("retry_not_before", { mode: "date", withTimezone: true }),
    retryGaveUpAt: timestamp("retry_gave_up_at", { mode: "date", withTimezone: true }),
    retryLastError: text("retry_last_error"),
  },
  (t) => [
    index("fork_spawn_attempts_dispatching_runtime_idx")
      .on(t.runtimeId, t.agentId)
      .where(sql`${t.state} = 'dispatching'`),
    index("fork_spawn_attempts_waiting_runtime_idx")
      .on(t.runtimeId, t.createdAt, t.attemptId)
      .where(sql`${t.state} = 'waiting_slot'`),
    index("fork_spawn_attempts_runtime_demand_idx")
      .on(t.runtimeId, t.demandAt, sql`coalesce(${t.demandOrderId}, ${t.attemptId})`)
      .where(sql`${t.state} IN ('waiting_slot', 'reissue_pending')`),
    index("fork_spawn_attempts_task_id_idx").on(t.taskId),
    uniqueIndex("fork_spawn_attempts_owner_uidx").on(t.agentId, t.generation, t.incarnation),
    index("fork_spawn_attempts_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.attemptId)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("fork_spawn_attempts_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    check(
      "fork_spawn_attempts_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
  ],
);

export const replicaPublicationRecoveries = pgTable(
  "replica_publication_recoveries",
  {
    id: text("id").primaryKey(),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    deadline: timestamp("deadline", { mode: "date", withTimezone: true }).notNull(),
  },
  (t) => [
    index("replica_publication_recoveries_expiry_idx").on(t.createdAt, t.id),
    index("replica_publication_recoveries_deadline_idx").on(t.deadline),
  ],
);

/** Provider-neutral inbound routing and immutable task-setup revisions. */
export const loopActionEnum = pgEnum("loop_action", ["create", "follow_up"]);
export const integrationEventClassEnum = pgEnum("integration_event_class", [
  "fresh",
  "input_mutation",
  "capability_press",
  "state_fact",
  "provider_state_fact",
]);
export type IntegrationEventClass = (typeof integrationEventClassEnum.enumValues)[number];
export const integrationDeliveryStatusEnum = pgEnum("integration_delivery_status", [
  "pending",
  "held",
  "awaiting_decision",
  "awaiting_identity",
  "settled",
]);
/** Every delivery status except `settled`; routing sweeps and their partial index share it. */
export const OPEN_INTEGRATION_DELIVERY_STATUSES = [
  "pending",
  "held",
  "awaiting_decision",
  "awaiting_identity",
] as const;
/** Literal list so the planner can prove the exhausted-delivery index predicates. */
export function openIntegrationDeliveryStatusSql(column: AnyPgColumn): SQL<boolean> {
  return sql<boolean>`${column} IN (${sql.raw(
    OPEN_INTEGRATION_DELIVERY_STATUSES.map((status) => `'${status}'`).join(", "),
  )})`;
}
export const integrationDecisionEnum = pgEnum("integration_decision", [
  "created",
  "followup",
  "deduped",
  "ignored",
  "refused",
  "action",
  "awaiting_decision",
  "awaiting_identity",
]);
export type IntegrationDecision = (typeof integrationDecisionEnum.enumValues)[number];
export const integrationSubjectHandoffEnum = pgEnum("integration_subject_handoff", [
  "none",
  "awaiting_original",
  "awaiting_decision",
  "awaiting_identity",
  "awaiting_first_start",
  "routed",
]);
export const integrationAttachmentStatusEnum = pgEnum("integration_attachment_status", [
  "pending",
  "stored",
  "failed",
]);
export const taskSubscriptionPurposeEnum = pgEnum("task_subscription_purpose", [
  "continuation",
  "dedupe",
]);
export const taskSubscriptionStatusEnum = pgEnum("task_subscription_status", [
  "open",
  "reopenable",
  "pending_root",
  "closed",
]);
export const taskChannelStatusEnum = pgEnum("task_channel_status", ["pending", "active", "closed"]);
export const taskChannelPrivacyEnum = pgEnum("task_channel_privacy", ["public", "private"]);

function routingTimestamp(name: string) {
  return timestamp(name, { mode: "date", withTimezone: true });
}

function integrationDueWorkColumns() {
  return {
    dueAt: routingTimestamp("due_at"),
    claimToken: text("claim_token"),
    claimUntil: routingTimestamp("claim_until"),
    retryAttempts: integer("retry_attempts").notNull().default(0),
    retryNotBefore: routingTimestamp("retry_not_before"),
    retryLastError: text("retry_last_error"),
    retryFirstFailedAt: routingTimestamp("retry_first_failed_at"),
    retryGaveUpAt: routingTimestamp("retry_gave_up_at"),
  };
}

/** Durable authoritative CI observation, scoped to one immutable repository head. */
export const forgeCiHeadStates = pgTable(
  "forge_ci_head_states",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"github" | "gitlab">().notNull(),
    host: text("host").notNull(),
    forgeRepoId: text("forge_repo_id").notNull(),
    headSha: text("head_sha").notNull(),
    authority: jsonb("authority")
      .$type<import("@/server/integrations/forge/contracts").ForgeFrozenAuthority>()
      .notNull(),
    candidateAuthorities: jsonb("candidate_authorities")
      .$type<import("@/server/integrations/forge/contracts").ForgeFrozenAuthority[]>()
      .notNull()
      .default([]),
    projectIds: text("project_ids").array().notNull(),
    prWitnesses: jsonb("pr_witnesses")
      .$type<
        {
          prNumber: number;
          pipelineSha: string | null;
          coveredMrId?: string;
          /** Exact pinned demand on a shared GitLab SHA. Only valid at this revision. */
          scope?: {
            revision: number;
            requestId: string;
            state: "covered" | "outstanding" | "displaced";
          };
          /** Exact GitLab MR-only pipeline and proven clocks on live artifacts. */
          provenMrPipelineIds?: string[];
          terminalHints?: { id: string | null; mr?: number; mrPipelineRequestId?: string }[];
          pipelineId?: string | null;
          status?: "empty" | "passed" | "failed" | "cancelled" | "unknown" | "pending";
          episodeStart?: number;
          fingerprint?: string;
        }[]
      >()
      .notNull()
      .default([]),
    observedBranches: jsonb("observed_branches").$type<string[]>().notNull().default([]),
    pendingAttempts: jsonb("pending_attempts")
      .$type<{ attemptId: string; taskId: string; projectId: string }[]>()
      .notNull()
      .default([]),
    demandRevision: integer("demand_revision").notNull().default(1),
    observationRevision: integer("observation_revision").notNull().default(0),
    terminalDemand: boolean("terminal_demand").notNull().default(false),
    /** Pipeline-level terminal demand stays immediate until a current read covers it. */
    settledDemand: boolean("settled_demand").notNull().default(false),
    inventoryStatus: text("inventory_status").$type<
      "pending" | "unknown" | "empty" | "passed" | "failed" | "cancelled"
    >(),
    coveredDemandRevision: integer("covered_demand_revision"),
    generation: integer("generation").notNull().default(0),
    lastOutcome: text("last_outcome").$type<"passed" | "failed" | "cancelled">(),
    lastFingerprint: text("last_fingerprint"),
    /** The delivery admitted for the current failed generation; open until the coordinator's input commits. */
    outcomeDeliveryId: uuid("outcome_delivery_id").references(
      (): AnyPgColumn => integrationInboxDeliveries.id,
      { onDelete: "set null" },
    ),
    /** When a run last confirmed this head eligible and found no runtime; holds and wakes a runtime only while recent. */
    eligibleCheckedAt: routingTimestamp("eligible_checked_at"),
    /** Key of the unsettled read (pending fingerprint, `lagging`, `empty_terminal`) the stall clock measures. */
    pendingFingerprint: text("pending_fingerprint"),
    /** When the current unsettled key was first read; safety reads back off from it and stop after 24h. */
    pendingSince: routingTimestamp("pending_since"),
    /**
     * Set when a run found no runtime its account could place (none connected or asleep).
     * With `due_at` NULL the head is parked: no timer runs it; the CI job's wake sweep
     * re-arms it once the account is placeable. Demand clears the marker only while the
     * account is placeable.
     *
     * Before rolling back to a release without the sweep, stop the CI workers and run:
     *   UPDATE forge_ci_head_states
     *   SET due_at = greatest(date_trunc('milliseconds', now()),
     *       coalesce(retry_not_before, date_trunc('milliseconds', now()))),
     *     runtime_unplaceable_since = NULL
     *   WHERE runtime_unplaceable_since IS NOT NULL AND due_at IS NULL
     *     AND claim_token IS NULL AND retry_gave_up_at IS NULL
     */
    runtimeUnplaceableSince: routingTimestamp("runtime_unplaceable_since"),
    ...integrationDueWorkColumns(),
    createdAt: routingTimestamp("created_at").notNull().defaultNow(),
    updatedAt: routingTimestamp("updated_at").notNull().defaultNow(),
  },
  (t) => [
    index("forge_ci_head_states_expiry_idx").on(t.createdAt, t.id),
    uniqueIndex("forge_ci_head_states_identity_idx").on(
      t.accountId,
      t.provider,
      t.host,
      t.forgeRepoId,
      t.headSha,
    ),
    index("forge_ci_head_states_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("forge_ci_head_states_claim_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    // The wake sweep looks parked heads up per placeable account.
    index("forge_ci_head_states_parked_idx")
      .on(t.accountId, t.id)
      .where(
        sql`${t.runtimeUnplaceableSince} IS NOT NULL AND ${t.dueAt} IS NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    // Delivery settlement and deletion look heads up by their open outcome delivery.
    index("forge_ci_head_states_outcome_delivery_idx")
      .on(t.outcomeDeliveryId)
      .where(sql`${t.outcomeDeliveryId} IS NOT NULL`),
  ],
);

export const projectLoops = pgTable(
  "project_loops",
  {
    id: uuid("id").defaultRandom().notNull(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    name: text("name").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    priority: integer("priority").notNull().default(0),
    action: loopActionEnum("action").notNull(),
    systemKey: text("system_key"),
    seedVersion: integer("seed_version"),
    seedDefinitionHash: text("seed_definition_hash"),
    seedEnabledOverride: boolean("seed_enabled_override"),
    deletable: boolean("deletable").notNull().default(true),
    deletedAt: routingTimestamp("deleted_at"),
    currentRevisionId: uuid("current_revision_id"),
    createdBy: text("created_by").notNull(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "project_loops_account_id_accounts_id_fkey",
      columns: [t.accountId],
      foreignColumns: [accounts.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loops_project_id_projects_id_fkey",
      columns: [t.projectId],
      foreignColumns: [projects.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loops_PUAw68Z14svf_fkey",
      columns: [t.currentRevisionId],
      foreignColumns: [projectLoopRevisions.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loops_created_by_users_id_fkey",
      columns: [t.createdBy],
      foreignColumns: [users.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    primaryKey({ name: "project_loops_pkey", columns: [t.id] }),
    unique("project_loops_project_id_id_unique").on(t.projectId, t.id),
    uniqueIndex("project_loops_system_key_uidx")
      .on(t.projectId, t.systemKey)
      .where(sql`${t.systemKey} IS NOT NULL AND ${t.deletedAt} IS NULL`),
    index("project_loops_priority_idx").on(t.projectId, t.priority, t.id),
  ],
);

export const projectLoopRevisions = pgTable(
  "project_loop_revisions",
  {
    id: uuid("id").defaultRandom().notNull(),
    loopId: uuid("loop_id").notNull(),
    projectId: text("project_id").notNull(),
    revisionNumber: integer("revision_number").notNull(),
    action: loopActionEnum("action").notNull(),
    workflowId: text("workflow_id"),
    runtimeId: text("runtime_id").references((): AnyPgColumn => runtimes.id, {
      onDelete: "set null",
    }),
    runAsUserId: text("run_as_user_id"),
    workflowKind: text("workflow_kind").$type<"regular" | "collab">(),
    /** Where created tasks run: a fixed runtime, or the initiator's own runtime. */
    runtimeRouting: text("runtime_routing")
      .$type<LoopRuntimeRouting>()
      .notNull()
      .default("runtime"),
    labelId: text("label_id"),
    config: jsonb("config").$type<LoopRevisionConfig>().notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t): PgTableExtraConfigValue[] => [
    foreignKey({
      name: "project_loop_revisions_roN4I65haNO0_fkey",
      columns: [t.loopId],
      foreignColumns: [projectLoops.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loop_revisions_project_id_projects_id_fkey",
      columns: [t.projectId],
      foreignColumns: [projects.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loop_revisions_workflow_id_workflows_id_fkey",
      columns: [t.workflowId],
      foreignColumns: [workflows.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loop_revisions_run_as_user_id_users_id_fkey",
      columns: [t.runAsUserId],
      foreignColumns: [users.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loop_revisions_label_id_task_labels_id_fkey",
      columns: [t.labelId],
      foreignColumns: [taskLabels.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    foreignKey({
      name: "project_loop_revisions_created_by_users_id_fkey",
      columns: [t.createdBy],
      foreignColumns: [users.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    primaryKey({ name: "project_loop_revisions_pkey", columns: [t.id] }),
    uniqueIndex("project_loop_revisions_number_uidx").on(t.loopId, t.revisionNumber),
    index("project_loop_revisions_project_idx").on(t.projectId),
    index("project_loop_revisions_workflow_idx").on(t.workflowId),
    check(
      "project_loop_revisions_create_setup_check",
      sql`${t.action} = 'follow_up' OR (${t.workflowId} IS NOT NULL AND ${t.runAsUserId} IS NOT NULL AND ${t.workflowKind} IS NOT NULL)`,
    ),
    check(
      "project_loop_revisions_runtime_routing_check",
      sql`${t.runtimeRouting} IN ('runtime', 'initiator')`,
    ),
    check(
      "project_loop_revisions_workflow_kind_check",
      sql`${t.workflowKind} IS NULL OR ${t.workflowKind} IN ('regular', 'collab')`,
    ),
    check(
      "project_loop_revisions_config_action_check",
      sql`${t.config}->>'action' = ${t.action}::text`,
    ),
    check("project_loop_revisions_number_check", sql`${t.revisionNumber} > 0`),
  ],
);

export const projectSubscriptions = pgTable(
  "project_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    loopId: uuid("loop_id").notNull(),
    provider: text("provider").notNull(),
    authorityKind: text("authority_kind").notNull(),
    authorityConfig: jsonb("authority_config").$type<JsonObject>().notNull(),
    connectionKey: text("connection_key").notNull(),
    eventTypes: text("event_types").array().notNull(),
    subtype: text("subtype"),
    filter: jsonb("filter").$type<JsonValue>().notNull().default({}),
    routingKey: text("routing_key"),
    conditions: jsonb("conditions").$type<IntegrationCondition[]>().notNull().default([]),
    payloadSchemas: jsonb("payload_schemas").$type<Record<string, PayloadSchema>>().notNull(),
    samplePayload: jsonb("sample_payload").$type<JsonValue>(),
    enabled: boolean("enabled").notNull().default(true),
    scheduleCron: text("schedule_cron"),
    scheduleTz: text("schedule_tz"),
    misfirePolicy: text("misfire_policy"),
    overlapPolicy: text("overlap_policy"),
    nextFireAt: routingTimestamp("next_fire_at"),
    scheduleGeneration: integer("schedule_generation"),
    endpointId: text("endpoint_id"),
    secretCiphertext: text("secret_ciphertext"),
    secretRevision: integer("secret_revision").notNull().default(1),
  },
  (t) => [
    foreignKey({
      name: "project_subscriptions_loop_id_project_loops_id_fkey",
      columns: [t.loopId],
      foreignColumns: [projectLoops.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    index("project_subscriptions_schedule_due_idx")
      .on(t.nextFireAt)
      .where(
        sql`${t.provider} = 'schedule' AND ${t.enabled} = true AND ${t.nextFireAt} IS NOT NULL`,
      ),
    uniqueIndex("project_subscriptions_loop_uidx").on(t.loopId),
    uniqueIndex("project_subscriptions_endpoint_uidx")
      .on(t.endpointId)
      .where(sql`${t.endpointId} IS NOT NULL`),
    check("project_subscriptions_event_types_check", sql`cardinality(${t.eventTypes}) > 0`),
    index("project_subscriptions_event_types_idx").using("gin", t.eventTypes),
    index("project_subscriptions_routing_idx").on(
      t.accountId,
      t.provider,
      t.connectionKey,
      t.routingKey,
    ),
  ],
);

export const projectRoutingKeys = pgTable(
  "project_routing_keys",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    routingKey: text("routing_key").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.provider, t.connectionKey, t.routingKey] }),
    index("project_routing_keys_project_idx").on(t.projectId),
  ],
);

/** Successful seed publication and outstanding input changes are separate commit fences. */
export const integrationLoopSeedStates = pgTable(
  "integration_loop_seed_states",
  {
    projectId: text("project_id").notNull(),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    schemaVersion: integer("schema_version").notNull().default(0),
    catalogVersion: integer("catalog_version").notNull().default(0),
    retryAfter: routingTimestamp("retry_after"),
  },
  (t) => [
    foreignKey({
      name: "integration_loop_seed_states_project_id_projects_id_fkey",
      columns: [t.projectId],
      foreignColumns: [projects.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    primaryKey({
      name: "integration_loop_seed_states_pkey",
      columns: [t.projectId, t.provider, t.connectionKey],
    }),
  ],
);

/** Append-only input demands: acknowledging visible ids cannot lose a later commit. */
export const integrationLoopSeedDemands = pgTable(
  "integration_loop_seed_demands",
  {
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    id: uuid("id").defaultRandom().notNull(),
    projectId: text("project_id").notNull(),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    transactionId: bigint("transaction_id", { mode: "bigint" })
      .notNull()
      .default(sql`txid_current()`),
  },
  (t) => [
    index("integration_loop_seed_demands_expiry_idx").on(t.createdAt, t.id),
    foreignKey({
      name: "integration_loop_seed_demands_project_id_projects_id_fkey",
      columns: [t.projectId],
      foreignColumns: [projects.id],
    })
      .onDelete("cascade")
      .onUpdate("no action"),
    primaryKey({ name: "integration_loop_seed_demands_pkey", columns: [t.id] }),
    uniqueIndex("integration_loop_seed_demands_target_tx_uidx").on(
      t.projectId,
      t.provider,
      t.connectionKey,
      t.transactionId,
    ),
  ],
);

export const integrationConnectionDefaults = pgTable(
  "integration_connection_defaults",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    defaultProjectId: text("default_project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.provider, t.connectionKey] })],
);

export const integrationReceipts = pgTable(
  "integration_receipts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    occurrenceId: text("occurrence_id").notNull(),
    payloadHash: char("payload_hash", { length: 64 }).notNull(),
    eventClass: text("event_class").$type<IntegrationEventClass>(),
    ownerTaskId: text("owner_task_id").references((): AnyPgColumn => tasks.id, {
      onDelete: "cascade",
    }),
    subjectKey: text("subject_key"),
    actionKey: text("action_key"),
    actionResult: jsonb("action_result").$type<JsonValue>(),
    decision: integrationDecisionEnum("decision"),
    reason: text("reason"),
    taskId: text("task_id"),
    tombstone: boolean("tombstone").notNull().default(false),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("integration_receipts_owner_task_idx")
      .on(t.ownerTaskId)
      .where(sql`${t.ownerTaskId} IS NOT NULL`),
    index("integration_receipts_taskless_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.ownerTaskId} IS NULL`),
    uniqueIndex("integration_receipts_occurrence_uidx").on(
      t.accountId,
      t.provider,
      t.connectionKey,
      t.occurrenceId,
    ),
    uniqueIndex("integration_receipts_action_uidx")
      .on(t.actionKey)
      .where(sql`${t.actionKey} IS NOT NULL`),
  ],
);

export const integrationInbox = pgTable(
  "integration_inbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    occurrenceId: text("occurrence_id").notNull(),
    payloadHash: char("payload_hash", { length: 64 }).notNull(),
    taskId: text("task_id").references((): AnyPgColumn => tasks.id, { onDelete: "cascade" }),
    eventClass: integrationEventClassEnum("event_class").notNull(),
    eventType: text("event_type").notNull(),
    eventSubtype: text("event_subtype"),
    subjectKey: text("subject_key"),
    conversationKey: text("conversation_key"),
    parentSubjectKey: text("parent_subject_key"),
    subjectRevision: text("subject_revision"),
    isDelete: boolean("is_delete").notNull().default(false),
    reopenAuthority: boolean("reopen_authority").notNull().default(true),
    routingKeys: jsonb("routing_keys").$type<IntegrationScopedKey[]>().notNull().default([]),
    actor: jsonb("actor").$type<IntegrationActor>().notNull(),
    envelope: jsonb("envelope").$type<NormalizedEnvelope>().notNull(),
    payload: jsonb("payload").$type<JsonValue>().notNull(),
    capabilityTarget: jsonb("capability_target").$type<IntegrationCapabilityTarget>(),
    explicitTarget: jsonb("explicit_target").$type<{ taskId: string }>(),
    attachments: jsonb("attachments").$type<IntegrationAttachmentDescriptor[]>(),
    accessTarget: jsonb("access_target").$type<IntegrationAccessTarget>().notNull(),
    targetSubscriptionId: uuid("target_subscription_id").references(() => projectSubscriptions.id, {
      onDelete: "set null",
    }),
    receivedAt: routingTimestamp("received_at").notNull(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    uniqueIndex("integration_inbox_occurrence_uidx").on(
      t.accountId,
      t.provider,
      t.connectionKey,
      t.occurrenceId,
    ),
    index("integration_inbox_subject_idx").on(
      t.accountId,
      t.provider,
      t.connectionKey,
      t.subjectKey,
    ),
    index("integration_inbox_task_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("integration_inbox_taskless_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
  ],
);

export const integrationInboxDeliveries = pgTable(
  "integration_inbox_deliveries",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    inboxId: uuid("inbox_id")
      .notNull()
      .references(() => integrationInbox.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    createProjectId: text("create_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    destinationProjectId: text("destination_project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    status: integrationDeliveryStatusEnum("status").notNull().default("pending"),
    holdUntil: routingTimestamp("hold_until"),
    routingTrace: jsonb("routing_trace")
      .$type<IntegrationRoutingTraceEntry[]>()
      .notNull()
      .default([]),
    receiptId: uuid("receipt_id").references(() => integrationReceipts.id, {
      onDelete: "set null",
    }),
    decision: integrationDecisionEnum("decision"),
    reason: text("reason"),
    taskId: text("task_id").references((): AnyPgColumn => tasks.id, { onDelete: "cascade" }),
    failureOwnerTaskId: text("failure_owner_task_id").references((): AnyPgColumn => tasks.id, {
      onDelete: "set null",
    }),
    candidates: loopHistoryJsonb("candidates")("candidates")
      .$type<CandidateSnapshot[]>()
      .notNull()
      .default([]),
    selectedSubscriptionId: uuid("selected_subscription_id").references(
      () => projectSubscriptions.id,
      { onDelete: "set null" },
    ),
    selectedLoopId: uuid("selected_loop_id"),
    selectedRevisionId: uuid("selected_revision_id"),
    subscriptionSnapshot: jsonb("subscription_snapshot").$type<LoopTriggerSnapshot>(),
    renderedIntent: jsonb("rendered_intent").$type<RenderedIntent>(),
    subjectKey: text("subject_key"),
    canonicalDeliveryId: uuid("canonical_delivery_id").references(
      (): AnyPgColumn => integrationInboxDeliveries.id,
      { onDelete: "set null" },
    ),
    inputRearmedAt: routingTimestamp("input_rearmed_at"),
    appliedRevision: text("applied_revision"),
    pendingInputId: text("pending_input_id"),
    decisionKey: text("decision_key"),
    /**
     * The decision-group key a fresh occurrence would join, stamped at admission. A join
     * waits while an earlier-admitted delivery with this key is still in intake, so one
     * conversation's messages join (and drain) in arrival order. `decisionKey` stays the
     * membership marker: it is only written by the join itself.
     */
    decisionIntakeKey: text("decision_intake_key"),
    decisionGroupId: uuid("decision_group_id").references(
      (): AnyPgColumn => integrationInboxDeliveries.id,
      { onDelete: "set null" },
    ),
    decisionSequence: integer("decision_sequence"),
    decisionRuntimeSettledAt: routingTimestamp("decision_runtime_settled_at"),
    decisionReserved: boolean("decision_reserved").notNull().default(false),
    decisionState:
      loopHistoryJsonb("decisionState")("decision_state").$type<
        import("./json-types").IntegrationDecisionGroup
      >(),
    decisionPolicy: jsonb("decision_policy").$type<import("./json-types").DecisionGroupPolicy>(),
    decisionDueAt: routingTimestamp("decision_due_at"),
    decisionClaimToken: text("decision_claim_token"),
    decisionClaimUntil: routingTimestamp("decision_claim_until"),
    decisionRetryAttempts: integer("decision_retry_attempts").notNull().default(0),
    decisionRetryNotBefore: routingTimestamp("decision_retry_not_before"),
    decisionRetryLastError: text("decision_retry_last_error"),
    decisionRetryFirstFailedAt: routingTimestamp("decision_retry_first_failed_at"),
    decisionRetryGaveUpAt: routingTimestamp("decision_retry_gave_up_at"),
    activationGate: jsonb("activation_gate").$type<IntegrationActivationGate>(),
    eventsLoopId: uuid("events_loop_id"),
    decisionGeneration: integer("decision_generation").notNull().default(0),
    /** The task this delivery's repeat was charged to; a re-arm to it is not charged again. */
    repeatCountedTaskId: text("repeat_counted_task_id").references((): AnyPgColumn => tasks.id, {
      onDelete: "set null",
    }),
    decisionActivatedAt: routingTimestamp("decision_activated_at"),
    decisionActivation:
      loopHistoryJsonb("decisionActivation")(
        "decision_activation",
      ).$type<IntegrationDecisionActivation>(),
    wakeBotEntityId: text("wake_bot_entity_id"),
    wakeBotSponsorUserId: text("wake_bot_sponsor_user_id"),
    decisionExpiresAt: routingTimestamp("decision_expires_at"),
    /** Materialized status predicate keeps enum expansion and its unique index transaction-safe. */
    identityHoldActive: boolean("identity_hold_active").notNull().default(false),
    identityKey: text("identity_key"),
    identityGroupId: uuid("identity_group_id").references(
      (): AnyPgColumn => integrationInboxDeliveries.id,
      { onDelete: "set null" },
    ),
    identityGeneration: integer("identity_generation").notNull().default(0),
    identityExpiresAt: routingTimestamp("identity_expires_at"),
    preparedOccurrence: jsonb("prepared_occurrence").$type<IntegrationPreparedOccurrence>(),
    admittedAt: routingTimestamp("admitted_at").notNull().default(MILLISECOND_NOW),
    settledAt: routingTimestamp("settled_at"),
    ...integrationDueWorkColumns(),
  },
  (t) => [
    // Generated constraint names that existing databases carry.
    foreignKey({
      name: "integration_inbox_deliveries_ffOvASKaXQZR_fkey",
      columns: [t.selectedLoopId],
      foreignColumns: [projectLoops.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "integration_inbox_deliveries_ZDUrAZqjN9Co_fkey",
      columns: [t.selectedRevisionId],
      foreignColumns: [projectLoopRevisions.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "integration_inbox_deliveries_G3TNSj90IHoT_fkey",
      columns: [t.eventsLoopId],
      foreignColumns: [projectLoops.id],
    }).onDelete("set null"),
    foreignKey({
      columns: [t.wakeBotEntityId],
      foreignColumns: [accountIntegrationEntities.id],
      name: "integration_deliveries_wake_bot_entity_fkey",
    }).onDelete("set null"),
    foreignKey({
      columns: [t.wakeBotSponsorUserId],
      foreignColumns: [users.id],
      name: "integration_deliveries_wake_bot_sponsor_fkey",
    }).onDelete("set null"),
    index("integration_inbox_deliveries_failure_owner_task_idx")
      .on(t.failureOwnerTaskId)
      .where(sql`${t.failureOwnerTaskId} IS NOT NULL`),
    index("integration_inbox_deliveries_repeat_counted_task_idx")
      .on(t.repeatCountedTaskId)
      .where(sql`${t.repeatCountedTaskId} IS NOT NULL`),
    uniqueIndex("integration_inbox_deliveries_inbox_uidx").on(t.inboxId),
    index("integration_inbox_deliveries_receipt_idx")
      .on(t.receiptId)
      .where(sql`${t.receiptId} IS NOT NULL`),
    index("integration_inbox_deliveries_decision_group_idx")
      .on(t.decisionGroupId)
      .where(sql`${t.decisionGroupId} IS NOT NULL`),
    index("integration_inbox_deliveries_decision_exhausted_idx")
      .on(t.id)
      .where(
        sql`${t.decisionRetryGaveUpAt} IS NOT NULL AND ${t.decisionClaimToken} IS NULL AND ${t.decisionGroupId} IS NULL`,
      ),
    uniqueIndex("integration_inbox_deliveries_decision_uidx")
      .on(t.decisionKey)
      .where(
        sql`(${t.status} = 'awaiting_decision' OR ${t.decisionReserved}) AND ${t.decisionGroupId} IS NULL AND ${t.decisionKey} IS NOT NULL`,
      ),
    index("integration_inbox_deliveries_decision_intake_idx")
      .on(t.decisionIntakeKey, t.admittedAt, t.id)
      .where(
        sql`${t.decisionIntakeKey} IS NOT NULL AND ${t.decisionSequence} IS NULL AND ${t.status} <> 'settled'`,
      ),
    uniqueIndex("integration_inbox_deliveries_identity_uidx")
      .on(t.identityKey)
      .where(
        sql`${t.identityHoldActive} AND ${t.identityGroupId} IS NULL AND ${t.identityKey} IS NOT NULL`,
      ),
    uniqueIndex("integration_inbox_deliveries_decision_sequence_uidx")
      .on(sql`coalesce(${t.decisionGroupId}, ${t.id})`, t.decisionGeneration, t.decisionSequence)
      .where(sql`${t.decisionSequence} IS NOT NULL`),
    index("integration_inbox_deliveries_decision_live_idx")
      .on(sql`coalesce(${t.decisionGroupId}, ${t.id})`, t.decisionSequence)
      .where(sql`${t.decisionSequence} IS NOT NULL AND ${t.status} <> 'settled'`),
    index("integration_inbox_deliveries_decision_due_idx")
      .on(effectiveDueAtSql(t.decisionDueAt, t.decisionRetryNotBefore), t.id)
      .where(
        sql`${t.decisionDueAt} IS NOT NULL AND ${t.decisionClaimToken} IS NULL AND ${t.decisionRetryGaveUpAt} IS NULL`,
      ),
    index("integration_inbox_deliveries_decision_claim_idx")
      .on(t.decisionClaimUntil)
      .where(sql`${t.decisionClaimUntil} IS NOT NULL`),
    check(
      "integration_inbox_deliveries_decision_lease_check",
      sql`(${t.decisionClaimToken} IS NULL) = (${t.decisionClaimUntil} IS NULL)`,
    ),
    check(
      "integration_inbox_deliveries_decision_sequence_check",
      sql`${t.decisionSequence} IS NULL OR ${t.decisionSequence} > 0`,
    ),
    check(
      "integration_inbox_deliveries_decision_reservation_check",
      sql`NOT ${t.decisionReserved} OR (${t.decisionGroupId} IS NULL AND ${t.decisionKey} IS NOT NULL AND ${t.decisionState} IS NOT NULL)`,
    ),
    check(
      "integration_inbox_deliveries_decision_frontiers_check",
      sql`${t.decisionState} IS NULL OR (
      (${t.decisionState}->>'nextSequence')::integer > 0
      AND (${t.decisionState}->>'drainedThrough')::integer >= 0
      AND (${t.decisionState}->>'drainedThrough')::integer < (${t.decisionState}->>'nextSequence')::integer
      AND (${t.decisionState}->>'runtimeThrough')::integer >= 0
      AND (${t.decisionState}->>'runtimeThrough')::integer <= (${t.decisionState}->>'drainedThrough')::integer
      AND (${t.decisionState}->>'fallbackThrough')::integer >= 0
      AND (${t.decisionState}->>'fallbackThrough')::integer < (${t.decisionState}->>'nextSequence')::integer
    )`,
    ),
    check(
      "integration_inbox_deliveries_decision_selected_check",
      sql`${t.decisionState}->>'phase' NOT IN ('selected', 'activating') OR (
      ${t.decisionReserved} AND ${t.decisionState}->'outcome' <> 'null'::jsonb AND ${t.decisionState}->'actor' <> 'null'::jsonb
    )`,
    ),
    index("integration_inbox_deliveries_identity_group_idx").on(t.identityGroupId),
    check(
      "integration_inbox_deliveries_identity_active_check",
      sql`${t.identityHoldActive} = (${t.status}::text = 'awaiting_identity')`,
    ),
    check(
      "integration_inbox_deliveries_identity_fields_check",
      sql`NOT ${t.identityHoldActive} OR (${t.identityKey} IS NOT NULL AND ${t.identityExpiresAt} IS NOT NULL)`,
    ),
    index("integration_inbox_deliveries_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("integration_inbox_deliveries_lease_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    index("integration_inbox_deliveries_settled_idx")
      .on(t.settledAt)
      .where(sql`${t.status} = 'settled'`),
    index("integration_inbox_deliveries_exhausted_idx").on(t.id)
      .where(sql`${openIntegrationDeliveryStatusSql(t.status)}
        AND ${t.retryGaveUpAt} IS NOT NULL AND ${t.decisionSequence} IS NULL
        AND ${t.claimToken} IS NULL`),
    index("integration_inbox_deliveries_exhausted_lease_idx").on(t.claimUntil, t.id)
      .where(sql`${openIntegrationDeliveryStatusSql(t.status)}
        AND ${t.retryGaveUpAt} IS NOT NULL AND ${t.decisionSequence} IS NULL
        AND ${t.claimUntil} IS NOT NULL`),
    index("integration_inbox_deliveries_loop_idx").on(t.selectedLoopId, t.admittedAt),
    index("integration_inbox_deliveries_candidates_idx").using(
      "gin",
      t.candidates.op("jsonb_path_ops"),
    ),
    index("integration_inbox_deliveries_task_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("integration_inbox_deliveries_canonical_idx").on(t.canonicalDeliveryId),
    check(
      "integration_inbox_deliveries_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    check("integration_inbox_deliveries_retry_check", sql`${t.retryAttempts} >= 0`),
  ],
);

/** A bot's spent wake budget survives retention of the originating delivery. */
export const taskBotWakes = pgTable(
  "task_bot_wakes",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    entityId: text("entity_id")
      .notNull()
      .references(() => accountIntegrationEntities.id, { onDelete: "cascade" }),
    deliveryId: uuid("delivery_id").references(() => integrationInboxDeliveries.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.taskId, t.entityId] }),
    index("task_bot_wakes_entity_idx").on(t.entityId),
    index("task_bot_wakes_delivery_idx").on(t.deliveryId),
  ],
);

export const integrationSubjects = pgTable(
  "integration_subjects",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    subjectKey: text("subject_key").notNull(),
    canonicalDeliveryId: uuid("canonical_delivery_id").references(
      () => integrationInboxDeliveries.id,
      { onDelete: "set null" },
    ),
    reopenAuthority: boolean("reopen_authority").notNull().default(true),
    winningRevision: text("winning_revision"),
    winningContent: jsonb("winning_content").$type<JsonObject>(),
    tombstone: boolean("tombstone").notNull().default(false),
    handoff: integrationSubjectHandoffEnum("handoff").notNull().default("none"),
    taskId: text("task_id").references((): AnyPgColumn => tasks.id, { onDelete: "cascade" }),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    pendingInputId: text("pending_input_id"),
    mailboxEntryId: uuid("mailbox_entry_id"),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.provider, t.connectionKey, t.subjectKey] }),
    index("integration_subjects_task_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("integration_subjects_taskless_expiry_idx")
      .on(t.createdAt, t.accountId, t.provider, t.connectionKey, t.subjectKey)
      .where(sql`${t.taskId} IS NULL`),
    index("integration_subjects_canonical_idx").on(t.canonicalDeliveryId),
  ],
);

export const integrationDeliveryAttachments = pgTable(
  "integration_delivery_attachments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    deliveryId: uuid("delivery_id")
      .notNull()
      .references(() => integrationInboxDeliveries.id, { onDelete: "cascade" }),
    index: integer("index").notNull(),
    descriptor: jsonb("descriptor").$type<IntegrationAttachmentDescriptor>().notNull(),
    status: integrationAttachmentStatusEnum("status").notNull().default("pending"),
    storageKey: text("storage_key"),
    attachmentId: text("attachment_id"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
  },
  (t) => [
    uniqueIndex("integration_delivery_attachments_index_uidx").on(t.deliveryId, t.index),
    index("integration_delivery_attachments_storage_key_idx")
      .on(t.storageKey)
      .where(sql`${t.storageKey} IS NOT NULL`),
  ],
);

/** Coalesced authority invalidation leaf. No FK: producers must not lock task parents. */
export const integrationChannelRebinds = pgTable(
  "integration_channel_rebinds",
  {
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    bindingId: text("binding_id").primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    bindingRevision: integer("binding_revision").notNull(),
    accessRevision: integer("access_revision").notNull(),
    disableBindingRevFloor: integer("disable_binding_rev_floor"),
    disableAccessRevFloor: integer("disable_access_rev_floor"),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("integration_channel_rebinds_expiry_idx").on(t.createdAt, t.bindingId),
    index("integration_channel_rebinds_worklist_idx").on(t.updatedAt, t.bindingId),
  ],
);

/** Leaf-only projector demand. No FK: requesting refresh must not lock a task parent. */
export const integrationStatusRefreshes = pgTable(
  "integration_status_refreshes",
  {
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    taskId: text("task_id").primaryKey(),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("integration_status_refreshes_expiry_idx").on(t.createdAt, t.taskId),
    index("integration_status_refreshes_worklist_idx").on(t.updatedAt, t.taskId),
  ],
);

export const taskChannels = pgTable(
  "task_channels",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** Frozen revision that supplied this channel; native channels can omit it. */
    loopRevisionId: uuid("loop_revision_id"),
    provider: text("provider").notNull(),
    kind: text("kind").notNull(),
    logicalKey: text("logical_key").notNull(),
    manual: boolean("manual").notNull().default(false),
    attachedByUserId: text("attached_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    coordinates: jsonb("coordinates").$type<JsonObject>().notNull(),
    result: boolean("result").notNull().default(true),
    recipientAgentId: integer("recipient_agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    side: boolean("side").notNull().default(false),
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "set null" }),
    privacy: taskChannelPrivacyEnum("privacy").notNull().default("public"),
    accessRevision: integer("access_revision"),
    bindingRevision: integer("binding_revision"),
    status: taskChannelStatusEnum("status").notNull().default("active"),
    rootGeneration: integer("root_generation").notNull().default(0),
    contextConsumedSeq: bigint("context_consumed_seq", { mode: "number" }).notNull().default(0),
    contextOmittedCount: integer("context_omitted_count").notNull().default(0),
    lifecycleSeq: integer("lifecycle_seq").notNull().default(0),
    statusSnapshot: jsonb("status_snapshot").$type<import("./json-types").ChannelStatusSnapshot>(),
    statusPresentation:
      jsonb("status_presentation").$type<import("./json-types").ChannelStatusPresentation>(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    closedAt: routingTimestamp("closed_at"),
    closedReason: text("closed_reason"),
  },
  (t) => [
    // Generated constraint names that existing databases carry.
    foreignKey({
      name: "task_channels_0kLrF7nQ5TMX_fkey",
      columns: [t.loopRevisionId],
      foreignColumns: [projectLoopRevisions.id],
    }).onDelete("restrict"),
    index("task_channels_task_fk_idx").on(t.taskId),
    index("task_channels_recipient_agent_id_idx").on(t.recipientAgentId),
    uniqueIndex("task_channels_logical_key_uidx")
      .on(t.taskId, t.logicalKey)
      .where(notDetachedTombstone(t)),
    check("task_channels_side_recipient_check", sql`${t.side} OR ${t.recipientAgentId} IS NULL`),
    check("task_channels_root_generation_check", sql`${t.rootGeneration} >= 0`),
    check("task_channels_lifecycle_seq_check", sql`${t.lifecycleSeq} >= 0`),
  ],
);

export const taskSubscriptions = pgTable(
  "task_subscriptions",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectSubscriptionId: uuid("project_subscription_id").references(
      () => projectSubscriptions.id,
      { onDelete: "set null" },
    ),
    loopId: uuid("loop_id"),
    triggerProvider: text("trigger_provider"),
    triggerConnectionKey: text("trigger_connection_key"),
    triggerEventTypes: text("trigger_event_types").array(),
    loopRevisionId: uuid("loop_revision_id").notNull(),
    purpose: taskSubscriptionPurposeEnum("purpose").notNull(),
    followupRow: text("followup_row").$type<"repeats" | "replies">().notNull(),
    keyScope: text("key_scope").notNull(),
    key: text("key").notNull(),
    channelId: uuid("channel_id").references(() => taskChannels.id, { onDelete: "set null" }),
    status: taskSubscriptionStatusEnum("status").notNull().default("open"),
    closedAt: routingTimestamp("closed_at"),
    closedEventId: text("closed_event_id"),
    closureReason: text("closure_reason"),
    expiresAt: routingTimestamp("expires_at"),
    hardExpiresAt: routingTimestamp("hard_expires_at"),
    orderingGroupId: uuid("ordering_group_id"),
    generation: integer("generation").notNull().default(0),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    acceptance: jsonb("acceptance").$type<IntegrationClaimAcceptance>().notNull(),
  },
  (t) => [
    // Generated constraint names that existing databases carry.
    foreignKey({
      name: "task_subscriptions_X84qGPHZ1Tl9_fkey",
      columns: [t.loopRevisionId],
      foreignColumns: [projectLoopRevisions.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "task_subscriptions_loop_id_project_loops_id_fkey",
      columns: [t.loopId],
      foreignColumns: [projectLoops.id],
    })
      .onDelete("restrict")
      .onUpdate("no action"),
    index("task_subscriptions_channel_id_idx").on(t.channelId),
    uniqueIndex("task_subscriptions_dedupe_uidx")
      .on(t.keyScope, t.key)
      .where(sql`${t.purpose} = 'dedupe' AND ${t.status} = 'open'`),
    uniqueIndex("task_subscriptions_continuation_uidx")
      .on(t.keyScope, t.key)
      .where(
        sql`${t.purpose} = 'continuation' AND ${t.status} IN ('open', 'reopenable', 'pending_root')`,
      ),
    index("task_subscriptions_task_idx").on(t.taskId),
    index("task_subscriptions_ordering_group_idx")
      .on(t.orderingGroupId)
      .where(sql`${t.orderingGroupId} IS NOT NULL`),
    index("task_subscriptions_closed_idx")
      .on(t.closedAt)
      .where(sql`${t.closedAt} IS NOT NULL`),
    index("task_subscriptions_loop_idx").on(t.loopId),
    index("task_subscriptions_trigger_events_idx").using("gin", t.triggerEventTypes),
    index("task_subscriptions_holder_revision_idx")
      .on(t.accountId, t.triggerProvider, t.triggerConnectionKey, t.loopRevisionId)
      .where(
        sql`${t.status} IN ('open', 'reopenable') AND (${t.keyScope} LIKE 'loop:%' OR ${t.keyScope} LIKE 'dedupe:loop:%')`,
      ),
    check("task_subscriptions_followup_row_check", sql`${t.followupRow} IN ('repeats', 'replies')`),
  ],
);

/** Passive source discussion: never a pending agent input or scheduler demand. */
export const integrationChannelContext = pgTable(
  "integration_channel_context",
  {
    seq: bigserial("seq", { mode: "number" }).primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    taskChannelId: uuid("task_channel_id")
      .notNull()
      .references(() => taskChannels.id, { onDelete: "cascade" }),
    sourceInboxId: uuid("source_inbox_id").references(() => integrationInbox.id, {
      onDelete: "set null",
    }),
    occurrenceKey: text("occurrence_key").notNull(),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    subjectKey: text("subject_key"),
    subjectRevision: text("subject_revision"),
    actor: jsonb("actor").$type<IntegrationChannelContextActor>().notNull(),
    text: text("text").notNull(),
    textTruncated: boolean("text_truncated").notNull().default(false),
    originalBytes: integer("original_bytes").notNull(),
    eventType: text("event_type").notNull(),
    receivedAt: routingTimestamp("received_at").notNull(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("integration_channel_context_source_inbox_fk_idx")
      .on(t.sourceInboxId)
      .where(sql`${t.sourceInboxId} IS NOT NULL`),
    uniqueIndex("integration_channel_context_occurrence_uidx").on(t.taskChannelId, t.occurrenceKey),
    uniqueIndex("integration_channel_context_subject_uidx")
      .on(t.taskChannelId, t.provider, t.connectionKey, t.subjectKey)
      .where(sql`${t.subjectKey} IS NOT NULL`),
    index("integration_channel_context_channel_seq_idx").on(t.taskChannelId, t.seq),
    index("integration_channel_context_task_idx").on(t.taskId),
    index("integration_channel_context_subject_idx").on(
      t.accountId,
      t.provider,
      t.connectionKey,
      t.subjectKey,
    ),
    check(
      "integration_channel_context_text_bytes_check",
      sql`octet_length(${t.text}) <= 4096 AND ${t.originalBytes} >= octet_length(${t.text})`,
    ),
  ],
);

/** Canonical same-head checkout for one resolver-selected subject. */
export interface ForgeTargetAdoption {
  taskId: string;
  originalId: string;
  remoteId: string;
  projectId: string;
  pushId: string;
  branch: string;
  head: string;
  artifactId: string;
  number: number;
  epoch: number;
  launchEpoch: number;
  eventId: string;
}

/** Private admission evidence; never part of a transcript or client presentation. */
export interface ForgeMailObligation {
  originalId: string;
  revisionId: string;
  subscriptionId: string | null;
  subjectRevision: string | null;
  reopen: boolean;
  acceptedAt: string;
  acceptedCycle: number;
  originalUserId: string;
  targetProof?: ForgeTargetAdoption & { slotId: string };
  cycle: number;
  expiresAt?: string;
  claim?: {
    id: string;
    generation: number;
    keyScope: string;
    key: string;
    channelId: string | null;
  };
  stagedActor?: IntegrationActor;
  stagedSource?: import("@/server/db/json-types").IntegrationAccessTarget;
}

export const taskInputMailbox = pgTable(
  "task_input_mailbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    /** No FK: drained audit rows survive delivery payload retention. */
    deliveryId: uuid("delivery_id").notNull(),
    sequence: bigserial("sequence", { mode: "number" }).notNull(),
    /** Locked source identities survive routing-key changes until mailbox handoff. */
    sourceChannelIds: jsonb("source_channel_ids").$type<string[]>().notNull().default([]),
    payload: text("payload").notNull(),
    sender: jsonb("sender")
      .$type<import("@/server/engine/system-input-payload").SystemInputSender>()
      .notNull(),
    presentation: jsonb("presentation").$type<{
      obligation?: ForgeMailObligation;
      body: string;
      integration: IntegrationInputPresentationJson;
    }>(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    drainedAt: routingTimestamp("drained_at"),
    ...integrationDueWorkColumns(),
  },
  (t) => [
    uniqueIndex("task_input_mailbox_delivery_uidx").on(t.taskId, t.deliveryId),
    index("task_input_mailbox_task_sequence_idx")
      .on(t.taskId, t.sequence)
      .where(sql`${t.drainedAt} IS NULL`),
    index("task_input_mailbox_exhausted_idx")
      .on(t.sequence)
      .where(sql`${t.drainedAt} IS NULL AND ${t.retryGaveUpAt} IS NOT NULL`),
    index("task_input_mailbox_due_idx")
      .on(effectiveDueAtSql(t.dueAt, t.retryNotBefore), t.id)
      .where(
        sql`${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL AND ${t.retryGaveUpAt} IS NULL`,
      ),
    index("task_input_mailbox_lease_idx")
      .on(t.claimUntil)
      .where(sql`${t.claimUntil} IS NOT NULL`),
    index("task_input_mailbox_delivery_idx")
      .on(t.deliveryId)
      .where(sql`${t.drainedAt} IS NULL`),
    check(
      "task_input_mailbox_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimUntil} IS NULL)`,
    ),
    check("task_input_mailbox_retry_check", sql`${t.retryAttempts} >= 0`),
  ],
);

export const projectWebhookDestinations = pgTable(
  "project_webhook_destinations",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    revision: integer("revision").notNull().default(1),
    authHeaderName: text("auth_header_name"),
    authHeaderValueEncrypted: text("auth_header_value_encrypted"),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
    deletedAt: routingTimestamp("deleted_at"),
  },
  (t) => [
    uniqueIndex("project_webhook_destinations_name_uidx")
      .on(t.projectId, t.name)
      .where(sql`${t.deletedAt} IS NULL`),
    check("project_webhook_destinations_revision_check", sql`${t.revision} > 0`),
    check(
      "project_webhook_destinations_auth_pair_check",
      sql`(${t.authHeaderName} IS NULL) = (${t.authHeaderValueEncrypted} IS NULL)`,
    ),
  ],
);

/** Immutable notice content, recipient and source/access provenance; revocation is separate state. */
export const integrationUserNotices = pgTable(
  "integration_user_notices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    connectionKey: text("connection_key").notNull(),
    principalUserId: text("principal_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    recipientProviderUserId: text("recipient_provider_user_id").notNull(),
    sourceTaskId: text("source_task_id").references(() => tasks.id, { onDelete: "cascade" }),
    sourceChannelId: uuid("source_channel_id").references(() => taskChannels.id, {
      onDelete: "cascade",
    }),
    sourceProjectId: text("source_project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    accessTarget: jsonb("access_target").$type<IntegrationAccessTarget>().notNull(),
    body: text("body").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    expiresAt: routingTimestamp("expires_at"),
    revokedAt: routingTimestamp("revoked_at"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("integration_user_notices_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.sourceTaskId} IS NULL`),
    index("integration_user_notices_source_task_id_idx").on(t.sourceTaskId),
    index("integration_user_notices_source_channel_id_idx").on(t.sourceChannelId),
    uniqueIndex("integration_user_notices_identity_uidx").on(t.accountId, t.idempotencyKey),
    check(
      "integration_user_notices_source_check",
      sql`(${t.sourceTaskId} IS NULL AND ${t.sourceChannelId} IS NULL AND ${t.sourceProjectId} IS NULL) OR (${t.sourceTaskId} IS NOT NULL AND ${t.sourceProjectId} IS NOT NULL)`,
    ),
  ],
);

export const integrationDisclosureGrants = pgTable(
  "integration_disclosure_grants",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceChannelId: uuid("source_channel_id")
      .notNull()
      .references(() => taskChannels.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    purpose: text("purpose").$type<"result" | "summary">().notNull(),
    target: jsonb("target").$type<DisclosureEntity>().notNull(),
    coveredEntities: jsonb("covered_entities").$type<DisclosureEntity[]>().notNull(),
    scope: jsonb("scope").$type<DisclosureScope>().notNull().default({ kind: "exact_revision" }),
    consentSnapshot: jsonb("consent_snapshot").$type<DisclosureConsentSnapshot>(),
    destinationChannelIds: jsonb("destination_channel_ids").$type<string[]>().notNull(),
    postedMessages: jsonb("posted_messages").$type<DisclosureMessageRef[]>().notNull().default([]),
    richUnfurls: jsonb("rich_unfurls").$type<DisclosureUnfurlRef[]>().notNull().default([]),
    idempotencyKey: text("idempotency_key").notNull(),
    revokedAt: routingTimestamp("revoked_at"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("integration_disclosure_grants_source_channel_id_idx").on(t.sourceChannelId),
    uniqueIndex("integration_disclosure_grants_identity_uidx").on(t.taskId, t.idempotencyKey),
    index("integration_disclosure_grants_task_idx").on(t.taskId),
    check("integration_disclosure_grants_generation_check", sql`${t.generation} >= 1`),
    check("integration_disclosure_grants_scope_check", sql`${t.scope}->>'kind' = 'exact_revision'`),
    check(
      "integration_disclosure_grants_purpose_check",
      sql`${t.purpose} IN ('result', 'summary')`,
    ),
  ],
);

/** Immutable drafts and consumed acceptance provenance; no remote-operation state. */
export const slackCanvasPublishRequests = pgTable(
  "slack_canvas_publish_requests",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id").notNull(),
    projectId: text("project_id").notNull(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    resultId: text("result_id").notNull(),
    attemptId: text("attempt_id").notNull(),
    actorUserId: text("actor_user_id").notNull(),
    requestNonce: text("request_nonce").notNull(),
    selectedDestinationTaskChannelId: uuid("selected_destination_task_channel_id").notNull(),
    snapshot: jsonb("snapshot").$type<SlackCanvasPublicationSnapshot>().notNull(),
    fingerprint: char("fingerprint", { length: 64 }).notNull(),
    confirmationCopyVersion: text("confirmation_copy_version").notNull(),
    expiresAt: routingTimestamp("expires_at").notNull(),
    consumedCommandId: text("consumed_command_id"),
    consumedActorUserId: text("consumed_actor_user_id"),
    consumedAt: routingTimestamp("consumed_at"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    uniqueIndex("slack_canvas_publish_requests_opening_uidx").on(
      t.accountId,
      t.actorUserId,
      t.requestNonce,
      t.selectedDestinationTaskChannelId,
    ),
    index("slack_canvas_publish_requests_task_idx").on(t.taskId, t.attemptId),
    index("slack_canvas_publish_requests_owner_idx").on(t.accountId, t.actorUserId),
    check(
      "slack_canvas_publish_requests_consumed_check",
      sql`(${t.consumedAt} IS NULL AND ${t.consumedCommandId} IS NULL AND ${t.consumedActorUserId} IS NULL) OR (${t.consumedAt} IS NOT NULL AND ${t.consumedCommandId} IS NOT NULL AND ${t.consumedActorUserId} IS NOT NULL AND ${t.consumedActorUserId} = ${t.actorUserId})`,
    ),
  ],
);

/** Retained exact-document cleanup provenance, including detached/Library lineages. No cascading FKs. */
export const slackCanvasPublicationDocuments = pgTable(
  "slack_canvas_publication_documents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    requestId: uuid("request_id").notNull(),
    accountId: text("account_id").notNull(),
    hostTaskId: text("host_task_id").notNull(),
    actorUserId: text("actor_user_id").notNull(),
    documentId: text("document_id").notNull(),
    documentProjectId: text("document_project_id").notNull(),
    documentOwnerTaskId: text("document_owner_task_id"),
    lineageId: text("lineage_id").notNull(),
    providerScopeId: text("provider_scope_id").notNull(),
    installation: jsonb("installation").$type<SlackCanvasInstallationAuthority>().notNull(),
    destination: jsonb("destination").$type<SlackCanvasChannelAuthority>().notNull(),
    principal: jsonb("principal").$type<SlackCanvasPublicationPrincipal>().notNull(),
    linkReceipt: jsonb("link_receipt").$type<SlackCanvasPublicationLinkReceipt>(),
    /** Durable document materialization; navigation/transport retention cannot revoke access. */
    materializedAt: routingTimestamp("materialized_at"),
    refusalCode: text("refusal_code").$type<SlackCanvasPublicationRefusalCode>(),
    appliedRevisionId: text("applied_revision_id"),
    bindingId: text("binding_id"),
    bindingGeneration: integer("binding_generation"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("slack_canvas_publication_documents_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.materializedAt} IS NULL`),
    check(
      "slack_canvas_publication_documents_refusal_code_check",
      sql`${t.refusalCode} IS NULL OR ${t.refusalCode} IN ('conflicting_canvas_installations', 'incompatible_canvas_binding')`,
    ),
    uniqueIndex("slack_canvas_publication_documents_request_document_uidx").on(
      t.requestId,
      t.documentId,
    ),
    index("slack_canvas_publication_documents_document_idx").on(
      t.documentProjectId,
      t.documentId,
      t.lineageId,
    ),
    index("slack_canvas_publication_documents_owner_idx").on(t.accountId, t.actorUserId),
    index("slack_canvas_publication_documents_host_idx").on(t.hostTaskId),
  ],
);

export const integrationProviderHealth = pgTable(
  "integration_provider_health",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").notNull(),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    episodeStartedAt: routingTimestamp("episode_started_at"),
    lastFailureAt: routingTimestamp("last_failure_at"),
    lastSuccessAt: routingTimestamp("last_success_at"),
  },
  (t) => [
    primaryKey({ columns: [t.accountId, t.provider] }),
    check("integration_provider_health_failures_check", sql`${t.consecutiveFailures} >= 0`),
  ],
);

export const integrationOutbox = pgTable(
  "integration_outbox",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    /** Latest attempt admission; the high-water deadline also retains older overlapping attempts. */
    providerDispatchStartedAt: timestamp("provider_dispatch_started_at", {
      mode: "date",
      withTimezone: true,
    }),
    providerDispatchLeaseUntil: timestamp("provider_dispatch_lease_until", {
      mode: "date",
      withTimezone: true,
    }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    subjectKind: text("subject_kind")
      .$type<
        | "task_channel"
        | "pre_task"
        | "connection_identity"
        | "connection_user"
        | "task_user"
        | "provider_projection"
      >()
      .notNull()
      .default("task_channel"),
    recipientProviderUserId: text("recipient_provider_user_id"),
    principalUserId: text("principal_user_id").references(() => users.id, { onDelete: "cascade" }),
    identityHoldId: uuid("identity_hold_id").references(() => integrationInboxDeliveries.id, {
      onDelete: "cascade",
    }),
    userNoticeId: uuid("user_notice_id").references(() => integrationUserNotices.id, {
      onDelete: "cascade",
    }),
    disclosureGrantId: uuid("disclosure_grant_id").references(
      () => integrationDisclosureGrants.id,
      { onDelete: "cascade" },
    ),
    disclosureGeneration: integer("disclosure_generation"),
    originChannel: text("origin_channel"),
    providerCheckpoint: jsonb("provider_checkpoint").$type<JsonValue>(),
    taskCycle: integer("task_cycle"),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    deliveryId: uuid("delivery_id").references(() => integrationInboxDeliveries.id, {
      onDelete: "cascade",
    }),
    channelId: uuid("channel_id").references(() => taskChannels.id, { onDelete: "cascade" }),
    destination: jsonb("destination").$type<OutboxDestinationSnapshot>().notNull(),
    accessRevision: integer("access_revision"),
    bindingRevision: integer("binding_revision"),
    op: text("op").$type<OutboxOpType>().notNull(),
    payload: jsonb("payload").$type<OutboxOpPayload>().notNull(),
    actor: jsonb("actor").$type<OutboxActor>(),
    /** Quota notice identity may gain a reset without changing its delivery key. */
    quotaCapKey: text("quota_cap_key"),
    idempotencyKey: text("idempotency_key").notNull(),
    marker: text("marker"),
    rootClaimId: uuid("root_claim_id").references(() => taskSubscriptions.id, {
      onDelete: "set null",
    }),
    status: text("status").$type<OutboxStatus>().notNull().default("pending"),
    lifecycleSeq: integer("lifecycle_seq"),
    laneRole: text("lane_role").$type<OutboxLaneRole>(),
    rootGeneration: integer("root_generation"),
    resolution: text("resolution").$type<"dismissed" | "resent">(),
    resolvedAt: routingTimestamp("resolved_at"),
    resendCount: integer("resend_count").notNull().default(0),
    dueAt: routingTimestamp("due_at"),
    claimToken: text("claim_token"),
    claimExpiresAt: routingTimestamp("claim_expires_at"),
    retryFirstFailedAt: routingTimestamp("retry_first_failed_at"),
    reconcileFirstFailedAt: routingTimestamp("reconcile_first_failed_at"),
    attempts: integer("attempts").notNull().default(0),
    retryAfter: routingTimestamp("retry_after"),
    lastErrorCode: text("last_error_code"),
    reconcileDueAt: routingTimestamp("reconcile_due_at"),
    reconcileClaimToken: text("reconcile_claim_token"),
    reconcileClaimExpiresAt: routingTimestamp("reconcile_claim_expires_at"),
    reconcileAttempts: integer("reconcile_attempts").notNull().default(0),
    reconcileRetryAfter: routingTimestamp("reconcile_retry_after"),
    reconcileLastErrorCode: text("reconcile_last_error_code"),
    dependsOnOpId: uuid("depends_on_op_id").references((): AnyPgColumn => integrationOutbox.id),
    providerMessageId: text("provider_message_id"),
    receipt: jsonb("receipt").$type<OutboxReceipt>(),
    sentAt: routingTimestamp("sent_at"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("integration_outbox_compaction_idx")
      .on(t.updatedAt, t.id)
      .where(
        sql`${t.taskId} IS NOT NULL AND (${t.status} IN ('sent', 'superseded') OR ${t.resolvedAt} IS NOT NULL)`,
      ),
    index("integration_outbox_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.taskId} IS NULL`),
    index("integration_outbox_user_notice_id_idx").on(t.userNoticeId),
    index("integration_outbox_disclosure_grant_id_idx").on(t.disclosureGrantId),
    index("integration_outbox_root_claim_id_idx").on(t.rootClaimId),
    uniqueIndex("integration_outbox_quota_cap_uidx")
      .on(t.accountId, t.quotaCapKey)
      .where(sql`${t.quotaCapKey} IS NOT NULL`),
    uniqueIndex("integration_outbox_idempotency_uidx").on(t.accountId, t.idempotencyKey),
    uniqueIndex("integration_outbox_root_generation_uidx")
      .on(t.channelId, t.rootGeneration)
      .where(sql`${t.op} = 'create_root'`),
    uniqueIndex("integration_outbox_pending_converge_uidx")
      .on(t.channelId)
      .where(sql`${t.laneRole} = 'converge' AND ${t.status} = 'pending'`),
    index("integration_outbox_lifecycle_idx")
      .on(t.channelId, t.lifecycleSeq)
      .where(sql`${t.lifecycleSeq} IS NOT NULL`),
    index("integration_outbox_forge_pending_effective_due_idx").on(
      effectiveDueAtSql(t.dueAt, t.retryAfter),
    ).where(sql`${t.destination}->>'provider' IN ('github', 'gitlab') AND ${t.status} = 'pending'
        AND ${t.dueAt} IS NOT NULL AND ${t.claimToken} IS NULL`),
    index("integration_outbox_forge_reconcile_effective_due_idx").on(
      effectiveDueAtSql(t.reconcileDueAt, t.reconcileRetryAfter),
    )
      .where(sql`${t.destination}->>'provider' IN ('github', 'gitlab') AND ${t.status} = 'unconfirmed'
        AND ${t.resolution} IS DISTINCT FROM 'dismissed'
        AND ${t.reconcileDueAt} IS NOT NULL AND ${t.reconcileClaimToken} IS NULL`),
    index("integration_outbox_due_idx")
      .on(sql`greatest(${t.dueAt}, ${t.retryAfter})`, t.id)
      .where(sql`${t.dueAt} IS NOT NULL AND ${t.status} = 'pending' AND ${t.claimToken} IS NULL`),
    index("integration_outbox_reconcile_due_idx")
      .on(sql`greatest(${t.reconcileDueAt}, ${t.reconcileRetryAfter})`, t.id)
      .where(
        sql`${t.reconcileDueAt} IS NOT NULL AND ${t.reconcileClaimToken} IS NULL AND ${t.status} = 'unconfirmed' AND ${t.resolution} IS DISTINCT FROM 'dismissed'`,
      ),
    index("integration_outbox_claim_expiry_idx")
      .on(t.claimExpiresAt, t.id)
      .where(sql`${t.claimExpiresAt} IS NOT NULL AND ${t.status} IN ('pending', 'sending')`),
    index("integration_outbox_reconcile_claim_expiry_idx")
      .on(t.reconcileClaimExpiresAt, t.id)
      .where(
        sql`${t.reconcileClaimExpiresAt} IS NOT NULL AND ${t.status} = 'unconfirmed' AND ${t.resolution} IS DISTINCT FROM 'dismissed'`,
      ),
    index("integration_outbox_task_created_idx").on(t.taskId, t.createdAt),
    index("integration_outbox_destination_latest_idx").on(
      t.projectId,
      sql`(${t.destination}->>'logicalKey')`,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    index("integration_outbox_channel_idx").on(t.channelId),
    index("integration_outbox_delivery_idx")
      .on(t.deliveryId)
      .where(sql`${t.deliveryId} IS NOT NULL`),
    index("integration_outbox_identity_hold_idx")
      .on(t.identityHoldId)
      .where(sql`${t.identityHoldId} IS NOT NULL`),
    index("integration_outbox_dependency_idx").on(t.dependsOnOpId),
    index("integration_outbox_unresolved_idx")
      .on(t.projectId, t.createdAt)
      .where(sql`${t.status} IN ('failed', 'unconfirmed') AND ${t.resolution} IS NULL`),
    index("integration_outbox_provider_message_idx").on(t.accountId, t.providerMessageId),
    index("integration_outbox_marker_idx").on(t.accountId, t.marker),
    check(
      "integration_outbox_subject_check",
      sql`(${t.subjectKind} = 'task_channel' AND ${t.taskId} IS NOT NULL AND ${t.deliveryId} IS NULL AND ${t.identityHoldId} IS NULL AND ${t.userNoticeId} IS NULL AND ${t.principalUserId} IS NULL AND ${t.projectId} IS NOT NULL)
        OR (${t.subjectKind} = 'pre_task' AND ${t.taskId} IS NULL AND ${t.deliveryId} IS NOT NULL AND ${t.identityHoldId} IS NULL AND ${t.userNoticeId} IS NULL AND ${t.principalUserId} IS NULL AND ${t.projectId} IS NOT NULL)
        OR (${t.subjectKind} IN ('connection_user','connection_identity') AND ${t.taskId} IS NULL AND ${t.deliveryId} IS NULL AND ((${t.identityHoldId} IS NOT NULL AND ${t.userNoticeId} IS NULL) OR (${t.identityHoldId} IS NULL AND ${t.userNoticeId} IS NOT NULL)) AND ${t.projectId} IS NULL AND ${t.principalUserId} IS NULL)
        OR (${t.subjectKind} = 'provider_projection' AND ${t.taskId} IS NOT NULL AND ${t.projectId} IS NOT NULL AND ${t.deliveryId} IS NULL AND ${t.identityHoldId} IS NULL AND ${t.userNoticeId} IS NULL AND ${t.principalUserId} IS NULL AND ${t.disclosureGrantId} IS NULL)
        OR (${t.subjectKind} = 'task_user' AND ${t.taskId} IS NOT NULL AND ${t.projectId} IS NOT NULL AND ${t.deliveryId} IS NULL AND ${t.channelId} IS NULL AND ${t.identityHoldId} IS NULL AND ${t.userNoticeId} IS NULL AND ${t.principalUserId} IS NOT NULL)`,
    ),
    check(
      "integration_outbox_channel_subject_check",
      sql`(${t.subjectKind} = 'task_channel' AND ${t.channelId} IS NOT NULL)
        OR (${t.subjectKind} IN ('pre_task', 'connection_identity', 'connection_user', 'task_user', 'provider_projection') AND ${t.channelId} IS NULL)`,
    ),
    check(
      "integration_outbox_identity_prompt_check",
      sql`(${t.subjectKind} IN ('connection_user','connection_identity') AND ${t.recipientProviderUserId} IS NOT NULL AND ((${t.op} = 'identity_prompt' AND ${t.identityHoldId} IS NOT NULL) OR (${t.op} = 'user_notice' AND ${t.userNoticeId} IS NOT NULL AND ${t.originChannel} IS NULL)))
        OR (${t.subjectKind} = 'task_user' AND ${t.op} = 'open_private_channel' AND ${t.recipientProviderUserId} IS NOT NULL AND ${t.originChannel} IS NULL)
        OR (${t.subjectKind} NOT IN ('connection_identity','connection_user','task_user') AND ${t.op} NOT IN ('identity_prompt','user_notice','open_private_channel') AND ${t.recipientProviderUserId} IS NULL AND ${t.originChannel} IS NULL)`,
    ),
    check(
      "integration_outbox_disclosure_check",
      sql`(${t.disclosureGrantId} IS NULL AND ${t.disclosureGeneration} IS NULL) OR (${t.disclosureGrantId} IS NOT NULL AND ${t.disclosureGeneration} IS NOT NULL AND ${t.disclosureGeneration} >= 1 AND ${t.subjectKind} = 'task_channel')`,
    ),
    check(
      "integration_outbox_claim_pair_check",
      sql`(${t.claimToken} IS NULL) = (${t.claimExpiresAt} IS NULL)`,
    ),
    check(
      "integration_outbox_reconcile_claim_pair_check",
      sql`(${t.reconcileClaimToken} IS NULL) = (${t.reconcileClaimExpiresAt} IS NULL)`,
    ),
    check(
      "integration_outbox_attempts_check",
      sql`${t.attempts} >= 0 AND ${t.reconcileAttempts} >= 0 AND ${t.resendCount} >= 0`,
    ),
    check(
      "integration_outbox_root_generation_check",
      sql`${t.rootGeneration} IS NULL OR ${t.rootGeneration} >= 0`,
    ),
    check(
      "integration_outbox_root_subject_check",
      sql`${t.op} <> 'create_root' OR (${t.channelId} IS NOT NULL AND ${t.rootGeneration} IS NOT NULL AND ${t.marker} IS NOT NULL)`,
    ),
    check(
      "integration_outbox_status_check",
      sql`${t.status} IN ('pending', 'sending', 'sent', 'unconfirmed', 'failed', 'superseded')`,
    ),
    check(
      "integration_outbox_op_check",
      sql`${t.op} IN ('create_root', 'post', 'update', 'delete', 'reaction', 'status', 'upload', 'result_card', 'callback', 'identity_prompt', 'user_notice', 'open_private_channel', 'unfurl', 'closure_notice')`,
    ),
    check(
      "integration_outbox_lane_role_check",
      sql`${t.laneRole} IS NULL OR ${t.laneRole} IN ('transition', 'terminal', 'converge')`,
    ),
    check(
      "integration_outbox_lane_check",
      sql`COALESCE((${t.laneRole} IS NULL AND ${t.lifecycleSeq} IS NULL AND ${t.op} <> 'closure_notice') OR (${t.laneRole} IN ('transition', 'terminal') AND ${t.lifecycleSeq} > 0 AND ${t.channelId} IS NOT NULL AND (${t.op} IN ('status', 'result_card') OR (${t.laneRole} = 'terminal' AND ${t.op} = 'closure_notice'))) OR (${t.laneRole} = 'converge' AND ${t.lifecycleSeq} IS NULL AND ${t.channelId} IS NOT NULL AND ${t.op} = 'status'), false)`,
    ),
    check(
      "integration_outbox_resolution_check",
      sql`${t.resolution} IS NULL OR ${t.resolution} IN ('dismissed', 'resent')`,
    ),
  ],
);

/** Lifetime prompt reservation survives outbox and hold retention. */
export const forgeIdentityPrompts = pgTable(
  "forge_identity_prompts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    host: text("host").notNull(),
    repoId: text("repo_id").notNull(),
    targetKind: text("target_kind").$type<"issue" | "pr">().notNull(),
    number: bigint("number", { mode: "number" }).notNull(),
    providerUserId: text("provider_user_id").notNull(),
    outboxOpId: uuid("outbox_op_id").references(() => integrationOutbox.id, {
      onDelete: "set null",
    }),
    coordinates: jsonb("coordinates").$type<JsonObject>().notNull(),
    state: text("state").$type<"reserved" | "sent" | "unconfirmed">().notNull().default("reserved"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("forge_identity_prompts_expiry_idx").on(t.createdAt, t.id),
    index("forge_identity_prompts_outbox_op_id_idx").on(t.outboxOpId),
    uniqueIndex("forge_identity_prompts_sender_uidx").on(
      t.accountId,
      t.host,
      t.repoId,
      t.targetKind,
      t.number,
      t.providerUserId,
    ),
  ],
);

/** Immutable posting identity, keyed by the exact connection/credential revision and App. */
export const forgePostingIdentities = pgTable("forge_posting_identities", {
  key: text("key").primaryKey(),
  accountId: text("account_id")
    .notNull()
    .references(() => accounts.id, { onDelete: "cascade" }),
  authorId: text("author_id").notNull(),
  login: text("login").notNull(),
  createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
});

/** Marker/actor receipts and the durable status coordinate outlive individual outbox rows. */
export const forgeChannelComments = pgTable(
  "forge_channel_comments",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => taskChannels.id, { onDelete: "cascade" }),
    role: text("role").$type<"message" | "status">().notNull(),
    outboxOpId: uuid("outbox_op_id").references(() => integrationOutbox.id, {
      onDelete: "set null",
    }),
    marker: text("marker").notNull(),
    authorId: text("author_id").notNull(),
    commentId: text("comment_id"),
    url: text("url"),
    reconcileAfter: routingTimestamp("reconcile_after").notNull(),
  },
  (t) => [
    uniqueIndex("forge_channel_comments_receipt_uidx").on(t.channelId, t.commentId),
    uniqueIndex("forge_channel_comments_status_uidx")
      .on(t.channelId)
      .where(sql`${t.role} = 'status'`),
    uniqueIndex("forge_channel_comments_operation_uidx").on(t.outboxOpId),
  ],
);

/** Slack-owned rich projections; transport authority and delivery live in integration_outbox. */
export const slackResultCardProjections = pgTable(
  "slack_result_card_projections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => resultAttempts.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => taskChannels.id, { onDelete: "cascade" }),
    purpose: text("purpose").$type<"automatic" | "disclosure">().notNull().default("automatic"),
    /** The source control and its destination projections retain the same immutable grant. */
    disclosureGrantId: uuid("disclosure_grant_id").references(
      () => integrationDisclosureGrants.id,
      { onDelete: "restrict" },
    ),
    disclosureGeneration: integer("disclosure_generation"),
    generation: integer("generation").notNull().default(1),
    queuedGeneration: integer("queued_generation").notNull().default(0),
    refreshRequested: boolean("refresh_requested").notNull().default(false),
    desiredRender: jsonb("desired_render").$type<RenderedSlackResultCard>(),
    desiredDeleted: boolean("desired_deleted").notNull().default(false),
    createOpId: uuid("create_op_id").references(() => integrationOutbox.id, {
      onDelete: "set null",
    }),
    lastOpId: uuid("last_op_id").references(() => integrationOutbox.id, { onDelete: "set null" }),
    messageTs: text("message_ts"),
    /** Warning codes from the newest-generation card write Slack accepted; null before any. */
    providerWarnings: jsonb("provider_warnings").$type<SlackWriteWarningCode[]>(),
    providerObservedAt: routingTimestamp("provider_observed_at"),
    providerObservedGeneration: integer("provider_observed_generation"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("slack_result_card_projections_task_id_idx").on(t.taskId),
    index("slack_result_card_projections_channel_id_idx").on(t.channelId),
    index("slack_result_card_projections_disclosure_grant_id_idx").on(t.disclosureGrantId),
    index("slack_result_card_projections_create_op_id_idx").on(t.createOpId),
    index("slack_result_card_projections_last_op_id_idx").on(t.lastOpId),
    index("slack_result_card_projection_refresh_idx")
      .on(t.updatedAt, t.id)
      .where(sql`${t.refreshRequested}`),
    uniqueIndex("slack_result_card_projection_identity_uidx").on(
      t.attemptId,
      t.channelId,
      t.purpose,
    ),
    check(
      "slack_result_card_projection_disclosure_check",
      sql`(${t.disclosureGrantId} IS NULL) = (${t.disclosureGeneration} IS NULL) AND (${t.disclosureGeneration} IS NULL OR ${t.disclosureGeneration} >= 1) AND (${t.purpose} <> 'disclosure' OR ${t.disclosureGrantId} IS NOT NULL)`,
    ),
    check(
      "slack_result_card_projection_generation_check",
      sql`${t.generation} >= 1 AND ${t.queuedGeneration} >= 0 AND ${t.queuedGeneration} <= ${t.generation}`,
    ),
  ],
);

/** Handoff cards are Slack projections; transport leases and receipts belong to integration_outbox. */
export const slackHandoffCards = pgTable(
  "slack_handoff_cards",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    handoffId: text("handoff_id")
      .notNull()
      .references(() => taskHandoffs.id, { onDelete: "cascade" }),
    channelId: uuid("channel_id")
      .notNull()
      .references(() => taskChannels.id, { onDelete: "cascade" }),
    purpose: text("purpose").$type<"progress" | "terminal">().notNull(),
    generation: integer("generation").notNull().default(0),
    messageTs: text("message_ts"),
    lastAttemptId: text("last_attempt_id"),
    repairDueAt: routingTimestamp("repair_due_at").default(MILLISECOND_NOW),
    repairUntil: routingTimestamp("repair_until").notNull(),
  },
  (t) => [
    index("slack_handoff_cards_channel_id_idx").on(t.channelId),
    uniqueIndex("slack_handoff_cards_identity_uidx").on(t.handoffId, t.channelId, t.purpose),
    index("slack_handoff_cards_due_idx")
      .on(t.repairDueAt, t.id)
      .where(sql`${t.repairDueAt} IS NOT NULL`),
    check("slack_handoff_cards_purpose_check", sql`${t.purpose} IN ('progress', 'terminal')`),
  ],
);
export const slackHandoffCardRenders = pgTable(
  "slack_handoff_card_renders",
  {
    opId: uuid("op_id")
      .primaryKey()
      .references(() => integrationOutbox.id, { onDelete: "cascade" }),
    cardId: uuid("card_id")
      .notNull()
      .references(() => slackHandoffCards.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    content: jsonb("content").$type<RenderedSlackHandoffCard>().notNull(),
  },
  (t) => [uniqueIndex("slack_handoff_card_renders_generation_uidx").on(t.cardId, t.generation)],
);

/** Each transport operation keeps the exact generation and Work Object it renders. */
export const slackResultCardRenders = pgTable(
  "slack_result_card_renders",
  {
    opId: uuid("op_id")
      .primaryKey()
      .references(() => integrationOutbox.id, { onDelete: "cascade" }),
    projectionId: uuid("projection_id")
      .notNull()
      .references(() => slackResultCardProjections.id, { onDelete: "cascade" }),
    generation: integer("generation").notNull(),
    content: jsonb("content").$type<RenderedSlackResultCard>(),
    /** Warning codes Slack returned for this render's own write. */
    providerWarnings: jsonb("provider_warnings").$type<SlackWriteWarningCode[]>(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    uniqueIndex("slack_result_card_render_generation_uidx").on(t.projectionId, t.generation),
    check("slack_result_card_render_generation_check", sql`${t.generation} >= 1`),
  ],
);

export const slackChannelOffers = pgTable(
  "slack_channel_offers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    sourceChannelId: uuid("source_channel_id")
      .notNull()
      .references(() => taskChannels.id, { onDelete: "cascade" }),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    kind: text("kind").$type<"breakout" | "summary">().notNull(),
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "cascade" }),
    draft: text("draft").notNull(),
    activityKey: text("activity_key"),
    attribution: text("attribution"),
    destinationChannelIds: jsonb("destination_channel_ids").$type<string[]>().notNull().default([]),
    generation: integer("generation").notNull().default(1),
    state: text("state")
      .$type<"open" | "posted" | "cancelled" | "revoked">()
      .notNull()
      .default("open"),
    outboxId: uuid("outbox_id").references(() => integrationOutbox.id, { onDelete: "set null" }),
    grantId: uuid("grant_id").references(() => integrationDisclosureGrants.id, {
      onDelete: "set null",
    }),
    idempotencyKey: text("idempotency_key").notNull(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("slack_channel_offers_source_channel_id_idx").on(t.sourceChannelId),
    index("slack_channel_offers_agent_id_idx").on(t.agentId),
    index("slack_channel_offers_outbox_id_idx").on(t.outboxId),
    index("slack_channel_offers_grant_id_idx").on(t.grantId),
    uniqueIndex("slack_channel_offers_identity_uidx").on(t.taskId, t.idempotencyKey),
    check("slack_channel_offers_generation_check", sql`${t.generation} >= 1`),
  ],
);

/** Control/render projections only; source messages remain on core deliveries and subjects. */
export const slackDmChooserProjections = pgTable(
  "slack_dm_chooser_projections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    rootDeliveryId: uuid("root_delivery_id")
      .notNull()
      .references(() => integrationInboxDeliveries.id, { onDelete: "cascade" }),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    installationId: text("installation_id")
      .notNull()
      .references(() => accountIntegrations.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    channelId: text("channel_id").notNull(),
    providerUserId: text("provider_user_id").notNull(),
    generation: integer("generation").notNull(),
    overflowed: boolean("overflowed").notNull().default(false),
    createOpId: uuid("create_op_id").references(() => integrationOutbox.id, {
      onDelete: "set null",
    }),
    lastOpId: uuid("last_op_id").references(() => integrationOutbox.id, { onDelete: "set null" }),
    quoteCreateOpId: uuid("quote_create_op_id").references(() => integrationOutbox.id, {
      onDelete: "set null",
    }),
    quoteLastOpId: uuid("quote_last_op_id").references(() => integrationOutbox.id, {
      onDelete: "set null",
    }),
    createMarker: text("create_marker"),
    createTs: text("create_ts"),
    quoteCreateMarker: text("quote_create_marker"),
    quoteCreateTs: text("quote_create_ts"),
    quoteChannelId: text("quote_channel_id"),
    quoteThreadTs: text("quote_thread_ts"),
    quoteRevision: integer("quote_revision").notNull().default(0),
    quoteDeadline: routingTimestamp("quote_deadline"),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("slack_dm_chooser_projections_create_op_id_idx").on(t.createOpId),
    index("slack_dm_chooser_projections_last_op_id_idx").on(t.lastOpId),
    index("slack_dm_chooser_projections_quote_create_op_id_idx").on(t.quoteCreateOpId),
    index("slack_dm_chooser_projections_quote_last_op_id_idx").on(t.quoteLastOpId),
    uniqueIndex("slack_dm_chooser_generation_uidx").on(t.rootDeliveryId, t.generation),
    check(
      "slack_dm_chooser_generation_check",
      sql`${t.generation} >= 1 AND ${t.quoteRevision} >= 0`,
    ),
  ],
);

export const slackDmChooserChoices = pgTable(
  "slack_dm_chooser_choices",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    projectionId: uuid("projection_id")
      .notNull()
      .references(() => slackDmChooserProjections.id, { onDelete: "cascade" }),
    choiceKey: text("choice_key").notNull(),
    label: text("label").notNull(),
    position: integer("position").notNull(),
    outcome: loopHistoryJsonb("outcome")("outcome")
      .$type<import("./json-types").DecisionGroupOutcome>()
      .notNull(),
  },
  (t) => [uniqueIndex("slack_dm_chooser_choice_uidx").on(t.projectionId, t.choiceKey)],
);

export const slackDmTitleProjections = pgTable("slack_dm_title_projections", {
  taskId: text("task_id")
    .primaryKey()
    .references(() => tasks.id, { onDelete: "cascade" }),
  installationId: text("installation_id")
    .notNull()
    .references(() => accountIntegrations.id, { onDelete: "cascade" }),
  providerUserId: text("provider_user_id").notNull(),
  placeholder: text("placeholder").notNull(),
  settledAt: routingTimestamp("settled_at"),
  promoted: boolean("promoted").notNull().default(false),
});

export const slackSummaryDrafts = pgTable(
  "slack_summary_drafts",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    offerId: uuid("offer_id")
      .notNull()
      .references(() => slackChannelOffers.id, { onDelete: "cascade" }),
    body: text("body").notNull(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [uniqueIndex("slack_summary_drafts_offer_uidx").on(t.offerId)],
);

export const slackBreakoutIntents = pgTable(
  "slack_breakout_intents",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    offerId: uuid("offer_id")
      .notNull()
      .references(() => slackChannelOffers.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    providerUserId: text("provider_user_id").notNull(),
    generation: integer("generation").notNull(),
    state: text("state")
      .$type<"pending" | "attached" | "superseded" | "revoked">()
      .notNull()
      .default("pending"),
    dmChannelId: text("dm_channel_id"),
    channelId: uuid("channel_id").references(() => taskChannels.id, { onDelete: "set null" }),
    outboxId: uuid("outbox_id").references(() => integrationOutbox.id, { onDelete: "set null" }),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("slack_breakout_intents_channel_id_idx").on(t.channelId),
    index("slack_breakout_intents_outbox_id_idx").on(t.outboxId),
    uniqueIndex("slack_breakout_intents_offer_owner_uidx").on(t.offerId, t.ownerUserId),
    uniqueIndex("slack_breakout_intents_active_owner_uidx")
      .on(t.taskId, t.ownerUserId)
      .where(sql`${t.state} = 'attached'`),
    uniqueIndex("slack_breakout_intents_owner_generation_uidx").on(
      t.taskId,
      t.ownerUserId,
      t.generation,
    ),
    check("slack_breakout_intents_generation_check", sql`${t.generation} >= 1`),
  ],
);

/** One desired decoration of a human-authored Slack message, never a bot-message delete target. */
export const slackUnfurlProjections = pgTable(
  "slack_unfurl_projections",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    accountIntegrationId: text("account_integration_id")
      .notNull()
      .references(() => accountIntegrations.id, { onDelete: "cascade" }),
    bindingId: text("binding_id").notNull(),
    sharerUserId: text("sharer_user_id").notNull(),
    sharerProviderUserId: text("sharer_provider_user_id").notNull(),
    channel: text("channel").notNull(),
    messageTs: text("message_ts").notNull(),
    url: text("url").notNull(),
    urlHash: text("url_hash").notNull(),
    destination: jsonb("destination").$type<OutboxDestinationSnapshot>().notNull(),
    entity: jsonb("entity").$type<DisclosureEntity>().notNull(),
    sourceChannelId: uuid("source_channel_id"),
    sourceFingerprint: text("source_fingerprint"),
    lifecycleRevision: integer("lifecycle_revision").notNull(),
    accessRevision: integer("access_revision").notNull(),
    bindingRevision: integer("binding_revision").notNull(),
    desired: text("desired").$type<"rich" | "restricted">().notNull(),
    generation: integer("generation").notNull().default(1),
    settledGeneration: integer("settled_generation").notNull().default(0),
    grantId: uuid("grant_id").references(() => integrationDisclosureGrants.id, {
      onDelete: "restrict",
    }),
    grantGeneration: integer("grant_generation"),
    grantChannelId: uuid("grant_channel_id"),
    cleanup: boolean("cleanup").notNull().default(false),
    restricted: jsonb("restricted").$type<{ blocks: JsonValue[] }>().notNull(),
    rich: jsonb("rich").$type<{ blocks: JsonValue[] }>(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    updatedAt: routingTimestamp("updated_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("slack_unfurl_projections_task_id_idx").on(t.taskId),
    uniqueIndex("slack_unfurl_projections_message_url_uidx").on(
      t.accountIntegrationId,
      t.channel,
      t.messageTs,
      t.urlHash,
    ),
    index("slack_unfurl_projections_grant_idx").on(t.grantId),
    index("slack_unfurl_projections_retention_idx").on(t.updatedAt),
    check(
      "slack_unfurl_projections_generation_check",
      sql`${t.generation} >= 1 AND ${t.settledGeneration} >= 0 AND ${t.settledGeneration} <= ${t.generation}`,
    ),
    check(
      "slack_unfurl_projections_tier_check",
      sql`${t.desired} IN ('rich','restricted') AND (${t.desired} <> 'rich' OR ${t.rich} IS NOT NULL)`,
    ),
    check(
      "slack_unfurl_projections_grant_check",
      sql`(${t.grantId} IS NULL AND ${t.grantGeneration} IS NULL AND ${t.grantChannelId} IS NULL) OR (${t.grantId} IS NOT NULL AND ${t.grantGeneration} >= 1 AND ${t.grantChannelId} IS NOT NULL)`,
    ),
  ],
);

export const presentedArtifactFailures = pgTable(
  "presented_artifact_failures",
  {
    presentId: text("present_id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    error: text("error").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    index("presented_artifact_failures_task_id_idx").on(t.taskId),
    index("presented_artifact_failures_agent_id_idx").on(t.agentId),
    index("presented_artifact_failures_expiry").on(t.createdAt),
  ],
);

export const diffSnapshots = pgTable(
  "diff_snapshots",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    agentId: integer("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    scope: text("scope").$type<"task" | "uncommitted" | "commit">().notNull(),
    commitSha: text("commit_sha"),
    base: text("base"),
    head: text("head"),
    baseRef: text("base_ref"),
    uncommittedIncluded: boolean("uncommitted_included").notNull(),
    spawnIncarnationId: text("spawn_incarnation_id").notNull(),
    seq: bigint("seq", { mode: "number" }).notNull(),
    blobId: uuid("blob_id")
      .notNull()
      .references(() => fileBlobs.id, { onDelete: "restrict" }),
    contentHash: text("content_hash").notNull(),
    manifest: jsonb("manifest").$type<SnapshotArchive>().notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true, mode: "date" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    supersededAt: timestamp("superseded_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    index("diff_snapshots_task_id_idx").on(t.taskId),
    index("diff_snapshots_agent_id_idx").on(t.agentId),
    index("diff_snapshots_blob_idx").on(t.blobId),
    uniqueIndex("diff_snapshots_live_key")
      .on(t.taskId, t.scope, t.agentId)
      .where(sql`${t.scope} <> 'commit' AND ${t.supersededAt} IS NULL`),
    uniqueIndex("diff_snapshots_commit_key")
      .on(t.taskId, t.commitSha)
      .where(sql`${t.scope} = 'commit' AND ${t.supersededAt} IS NULL`),
    index("diff_snapshots_expiry").on(t.supersededAt),
    check("diff_snapshots_scope_check", sql`${t.scope} IN ('task','uncommitted','commit')`),
    check(
      "diff_snapshots_commit_check",
      sql`(${t.scope} = 'commit') = (${t.commitSha} IS NOT NULL)`,
    ),
    check("diff_snapshots_seq_check", sql`${t.seq} >= 0`),
  ],
);

export const integrationDeliveryFailures = pgTable(
  "integration_delivery_failures",
  {
    outboxId: uuid("outbox_id")
      .primaryKey()
      .references(() => integrationOutbox.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    taskCycle: integer("task_cycle"),
    class: text("class").$type<"explicit_post" | "origin_result" | "system">().notNull(),
    errorCode: text("error_code").notNull(),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
    processedAt: routingTimestamp("processed_at"),
  },
  (t) => [
    index("integration_delivery_failures_task_id_idx").on(t.taskId),
    index("integration_delivery_failures_pending_idx")
      .on(t.createdAt)
      .where(sql`${t.processedAt} IS NULL`),
  ],
);

/** Immutable provider-write correlation, independent of posting identity. */
export const forgeSelfOperations = pgTable(
  "forge_self_operations",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    provider: text("provider").$type<"github" | "gitlab">().notNull(),
    host: text("host").notNull(),
    repoId: text("repo_id").notNull(),
    kind: text("kind").$type<"push" | "pr_open" | "pr_merge" | "pr_adopt" | "pr_close">().notNull(),
    target: text("target").notNull(),
    sha: text("sha"),
    pushRequestId: text("push_request_id").references(() => gitPushRequests.id, {
      onDelete: "cascade",
    }),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    ownerKey: text("owner_key"),
    prEvidence: jsonb("pr_evidence").$type<PullRequestOperationEvidence>(),
    dispatchedAt: routingTimestamp("dispatched_at").notNull().default(MILLISECOND_NOW),
    createdAt: routingTimestamp("created_at").notNull().default(MILLISECOND_NOW),
  },
  (t) => [
    index("forge_self_operations_expiry_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.pushRequestId} IS NULL AND ${t.taskId} IS NULL`),
    uniqueIndex("forge_self_operations_task_owner_idx")
      .on(t.taskId, t.kind, t.ownerKey)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("forge_self_operations_task_repo_idx")
      .on(t.provider, t.host, t.repoId, t.kind, t.target)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("forge_self_operations_push_request_id_idx").on(t.pushRequestId),
    index("forge_self_operations_match_idx").on(
      t.accountId,
      t.provider,
      t.host,
      t.repoId,
      t.kind,
      t.target,
    ),
  ],
);

/** Durable failure episodes; resets retain the row as an admission-fencing tombstone. */
export const externalFailureCauses = pgTable(
  "external_failure_causes",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").references(() => accounts.id, { onDelete: "cascade" }),
    system: text("system").notNull(),
    scopeKey: text("scope_key").notNull(),
    workKind: text("work_kind").notNull(),
    credentialKey: text("credential_key").notNull(),
    projectId: text("project_id").references(() => projects.id, { onDelete: "set null" }),
    integrationId: text("integration_id").references(() => accountIntegrations.id, {
      onDelete: "set null",
    }),
    disposition: text("disposition").$type<"access" | "transient">(),
    errorClass: text("error_class"),
    httpStatus: integer("http_status"),
    message: text("message"),
    hint: text("hint"),
    firstFailedAt: timestamp("first_failed_at", { withTimezone: true, mode: "date" }),
    lastFailedAt: timestamp("last_failed_at", { withTimezone: true, mode: "date" }),
    failureCount: integer("failure_count").notNull().default(0),
    failureRevision: bigint("failure_revision", { mode: "number" }).notNull().default(0),
    blockedAt: timestamp("blocked_at", { withTimezone: true, mode: "date" }),
    resetAt: timestamp("reset_at", { withTimezone: true, mode: "date" }),
    episode: integer("episode").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("external_failure_causes_key_uidx").on(
      sql`coalesce(${t.accountId}::text, '')`,
      t.system,
      t.scopeKey,
      t.workKind,
      t.credentialKey,
    ),
    index("external_failure_causes_blocked_idx")
      .on(t.accountId, t.blockedAt)
      .where(sql`${t.blockedAt} IS NOT NULL`),
    index("external_failure_causes_project_idx")
      .on(t.projectId)
      .where(sql`${t.projectId} IS NOT NULL`),
    index("external_failure_causes_integration_idx")
      .on(t.integrationId)
      .where(sql`${t.integrationId} IS NOT NULL`),
    index("external_failure_causes_active_effect_prefix_idx")
      .on(t.accountId, sql`left(${t.workKind}, strpos(${t.workKind}, ':'))`)
      .where(
        sql`strpos(${t.workKind}, ':') > 0
          AND (${t.firstFailedAt} IS NOT NULL OR ${t.blockedAt} IS NOT NULL OR ${t.failureCount} > 0)`,
      ),
    index("external_failure_causes_credential_idx").on(t.credentialKey),
    check(
      "external_failure_causes_account_check",
      sql`(${t.system} IN ('storage','email','web_push') AND ${t.accountId} IS NULL) OR (${t.system} <> 'storage' AND ${t.accountId} IS NOT NULL)`,
    ),
  ],
);

export const externalFailureBlockedWork = pgTable(
  "external_failure_blocked_work",
  {
    causeId: text("cause_id")
      .notNull()
      .references(() => externalFailureCauses.id, { onDelete: "cascade" }),
    workKind: text("work_kind").notNull(),
    workId: text("work_id").notNull(),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, { onDelete: "cascade" }),
    unblockPendingAt: timestamp("unblock_pending_at", { withTimezone: true, mode: "date" }),
    unblockEpisode: integer("unblock_episode"),
    blockedAt: timestamp("blocked_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => [
    index("external_failure_blocked_work_expiry_idx")
      .on(t.blockedAt, t.causeId, t.workKind, t.workId)
      .where(sql`${t.taskId} IS NULL`),
    primaryKey({ columns: [t.causeId, t.workKind, t.workId] }),
    index("external_failure_blocked_work_pending_idx")
      .on(t.unblockPendingAt)
      .where(sql`${t.unblockPendingAt} IS NOT NULL`),
    index("external_failure_blocked_work_owner_idx").on(t.workKind, t.workId),
    index("external_failure_blocked_work_task_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    index("external_failure_blocked_work_project_idx").on(t.projectId),
  ],
);

export const externalFailureCredentialEpochs = pgTable(
  "external_failure_credential_epochs",
  {
    accountId: text("account_id")
      .notNull()
      .references(() => accounts.id, { onDelete: "cascade" }),
    credentialKey: text("credential_key").notNull(),
    epoch: bigint("epoch", { mode: "number" }).notNull().default(0),
    rotatedAt: timestamp("rotated_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [primaryKey({ columns: [t.accountId, t.credentialKey] })],
);

export const fullSchema = {
  externalFailureCauses,
  externalFailureBlockedWork,
  externalFailureCredentialEpochs,
  presentedArtifactFailures,
  diffSnapshots,
  forgeSelfOperations,
  integrationProviderHealth,
  integrationDeliveryFailures,
  slackCanvasPublishRequests,
  slackCanvasPublicationDocuments,
  slackDmChooserProjections,
  slackDmChooserChoices,
  slackDmTitleProjections,
  forgeIdentityPrompts,
  forgePostingIdentities,
  forgeChannelComments,
  slackUnfurlProjections,
  slackChannelOffers,
  slackSummaryDrafts,
  slackBreakoutIntents,
  integrationUserNotices,
  integrationDisclosureGrants,
  slackResultCardProjections,
  slackResultCardRenders,
  slackHandoffCards,
  slackHandoffCardRenders,
  integrationOutbox,
  projectWebhookDestinations,
  projectLoops,
  projectLoopRevisions,
  projectSubscriptions,
  projectRoutingKeys,
  integrationConnectionDefaults,
  integrationReceipts,
  integrationSubjects,
  integrationDeliveryAttachments,
  forgeCiHeadStates,
  integrationInbox,
  integrationInboxDeliveries,
  taskSubscriptions,
  taskChannels,
  integrationStatusRefreshes,
  integrationChannelRebinds,
  taskInputMailbox,
  replicaPublicationRecoveries,
  fileBlobs,
  sessionExports,
  storageMaintenance,
  telemetryHeartbeat,
  spawnCredentialWitnesses,
  forkSpawnAttempts,
  mcpConfigDeliveries,
  accountKeys,
  secrets,
  projectQuotaPolicyWork,
  users,
  instanceSettings,
  sessions,
  credentialAccounts,
  verifications,
  accounts,
  members,
  uiMembershipInvalidations,
  invitations,
  projects,
  projectGitRemotes,
  remoteBranchRules,
  remoteHookReconciles,
  accountIntegrations,
  gitlabInstanceIdReservations,
  accountIntegrationProjects,
  webhookDeliveries,
  webhookInstallationTargets,
  integrationChangeEvents,
  githubAppInstallStates,
  accountIntegrationEntities,
  projectWakeBots,
  taskBotWakes,
  integrationOauthTokens,
  projectCommandGuardrails,
  projectLinks,
  mcpOauthPending,
  roles,
  workflows,
  workflowRoles,
  tasks,
  taskStates,
  taskDormantEpisodeOwners,
  taskAgentResumeOwners,
  taskAgentPauseScopes,
  taskPauseForkCancellations,
  taskFollowupCycleOwners,
  taskEffectOrigins,
  taskEffects,
  webhookEffectStages,
  schedulerWakeups,
  schedulerServiceWakeups,
  taskPlanCycleClaims,
  projectTaskCardCounters,
  projectSerials,
  taskCardChanges,
  plans,
  validationRounds,
  validations,
  runtimes,
  runtimeAuthorityGates,
  runtimeLaunchKeys,
  runtimeToolchains,
  kbsAccountCreations,
  runtimeStateStreamCursors,
  runtimeSignalReceipts,
  runtimeSignalReceiptRetention,
  agents,
  pollGuardrailEpisodes,
  memoryKinds,
  memories,
  agentRules,
  projectModels,
  memoryConnections,
  memoryChunks,
  memoryChunkNeighbors,
  memoryGraphWork,
  memoryGraphDirty,
  memoryChangelog,
  todos,
  taskHandoffs,
  taskChildAdmissions,
  artifacts,
  documentKinds,
  documents,
  documentChangelog,
  documentRevisions,
  wireframes,
  wireframeRevisions,
  documentProposals,
  goalDocumentHeads,
  taskAttachments,
  taskRetentionBlockedWitnesses,
  events,
  pendingAgentInputs,
  pendingInputCancellations,
  userApiTokens,
  projectIntegrations,
  integrationEntities,
  documentBindings,
  documentObservations,
  integrationActionReceipts,
  integrationActionReceiptSteps,
  taskResults,
  resultAttempts,
  resultItems,
  resultInputInvalidationIntents,
  resultAttemptPublications,
  providerEventReceipts,
  resultReviews,
  resultAttemptMemberApprovals,
  resultValidationLinks,
  validationFindings,
  findingDecisions,
  ownerNotificationIntents,
  taskRetentionClaims,
  taskRetentionGuards,
  taskRetentionRetiredGuards,
  taskRetentionCleanupWitnesses,
  slackInstallationSecrets,
  slackProjectBindingSettings,
  projectMembers,
  externalIdentities,
  externalIdentityClaims,
  userPushSubscriptions,
  userNotifications,
  uploads,
  userProjectRuntimePrefs,
  userTaskUpNext,
  userTaskSeen,
  taskParticipants,
  taskLabels,
  userSidebarFolds,
  noticeDismissals,
};

/**
 * What every `drizzle()` call is constructed with. Drizzle 1.x replaced the
 * `schema` option with `relations`, so this is how the tables reach a database
 * instance — passing `{ schema: fullSchema }` no longer typechecks.
 *
 * No relations are declared: nothing here uses the relational query builder's
 * `with`, and every join in this codebase is written explicitly. Declaring them
 * is additive whenever that changes.
 */
export const appRelations = defineRelations(fullSchema);

/** Subset passed to Better Auth Drizzle adapter (`model` key → table). */
export const authAdapterSchema = {
  user: users,
  session: sessions,
  account: credentialAccounts,
  verification: verifications,
  organization: accounts,
  member: members,
  invitation: invitations,
};

export const onboardingProgress = pgTable(
  "onboarding_progress",
  {
    id: integer("id").primaryKey().default(1),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    accountId: text("account_id").references(() => accounts.id, { onDelete: "set null" }),
    runtimeId: text("runtime_id").references(() => runtimes.id, { onDelete: "set null" }),
    step: text("step")
      .$type<"organization" | "runtime" | "connect" | "git" | "project">()
      .notNull()
      .default("organization"),
    sources: jsonb("sources")
      .$type<OnboardingSources>()
      .notNull()
      .default(sql`'{"github":false,"gitlab":false,"pat":false}'::jsonb`),
    draft: jsonb("draft")
      .$type<OnboardingDraft>()
      .notNull()
      .default(
        sql`'{"substep":"repository","source":"pat","integrationId":"","connectRepository":true,"slug":"","repoUrl":"","defaultBranch":"main","gitProvider":"github"}'::jsonb`,
      ),
    lastGithubOutcome: jsonb("last_github_outcome").$type<GithubOutcome>(),
    revision: integer("revision").notNull().default(0),
    completedAt: timestamp("completed_at", { mode: "date", withTimezone: true }),
    createdAt: timestamp("created_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date", withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("onboarding_singleton", sql`${t.id} = 1`),
    check(
      "onboarding_step",
      sql`${t.step} in ('organization','runtime','connect','git','project')`,
    ),
  ],
);

/** Terminal task outcomes projected to notices and retained domain history. */
export type TaskTerminalStatus = "completed" | "cancelled" | "failed";
