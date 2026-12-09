-- Provider sync backfill: moves the Slack Canvas mirror state out of
-- projects.flags (canvasMirrors, canvasMirrorRefresh, canvasDeletionInProgress)
-- into provider_scopes, document_bindings, document_binding_work,
-- slack_canvas_binding_state and integration_action_receipts.
--
-- Deploy assumption: no overlap. The old app stops before the migrate job runs
-- and the new app starts after it completes, so no old worker writes the flag
-- keys after this migration strips them, and no old writer meets the new rows.
--
-- Scope identity: a Slack account integration with a slack_installation_secrets
-- row maps to (slack, external_workspace_id), shared by every installation of
-- that workspace in the account. A Slack account integration without a secrets
-- row, and every other provider, maps to (provider, account integration id).
-- Scope ids are 'provider_scope_' || md5(account_id:provider:external_scope_id).
-- Nothing here relies on slack_installation_secrets_account_workspace_uidx.
--
-- The migration never calls Slack. Leases are dropped. A pending Canvas create
-- without a Canvas id becomes one dispatch_unknown create step; other pending
-- operations are recomputed by the next pass and map to nothing. A legacy
-- granted principal becomes a confirmed system access receipt at ordinal 0.
CREATE TEMP TABLE "backfill_integration_scope" AS
SELECT
  ai."id" AS "account_integration_id",
  ai."account_id",
  ai."provider",
  scope."external_scope_id",
  CASE WHEN secret."account_integration_id" IS NULL THEN ai."display_name" ELSE secret."external_workspace_name" END AS "display_name",
  'provider_scope_' || md5(ai."account_id" || ':' || ai."provider"::text || ':' || scope."external_scope_id") AS "scope_id",
  ai."created_at"
FROM "account_integrations" ai
LEFT JOIN "slack_installation_secrets" secret
  ON ai."provider" = 'slack' AND secret."account_integration_id" = ai."id"
CROSS JOIN LATERAL (
  SELECT COALESCE(secret."external_workspace_id", ai."id") AS "external_scope_id"
) scope;
--> statement-breakpoint
CREATE TEMP TABLE "backfill_canvas_mirror" AS
SELECT
  p."id" AS "project_id",
  p."account_id",
  entry.key AS "document_id",
  entry.value AS "state",
  GREATEST(
    CASE WHEN jsonb_typeof(entry.value -> 'generation') = 'number'
      THEN (entry.value ->> 'generation')::numeric::integer END,
    1
  ) AS "generation",
  entry.value ->> 'status' AS "status",
  NULLIF(entry.value ->> 'integrationId', '') AS "integration_id",
  NULLIF(entry.value ->> 'canvasId', '') AS "canvas_id",
  NULLIF(entry.value ->> 'refId', '') AS "ref_id",
  CASE
    WHEN entry.value -> 'accessPrincipal' ->> 'kind' IN ('channel', 'user')
      AND length(entry.value -> 'accessPrincipal' ->> 'id') > 0
      THEN entry.value -> 'accessPrincipal' ->> 'kind'
    WHEN length(entry.value ->> 'channelId') > 0 THEN 'channel'
  END AS "desired_principal_kind",
  CASE
    WHEN entry.value -> 'accessPrincipal' ->> 'kind' IN ('channel', 'user')
      AND length(entry.value -> 'accessPrincipal' ->> 'id') > 0
      THEN entry.value -> 'accessPrincipal' ->> 'id'
    WHEN length(entry.value ->> 'channelId') > 0 THEN entry.value ->> 'channelId'
  END AS "desired_principal_id",
  CASE
    WHEN entry.value -> 'grantedPrincipal' ->> 'kind' IN ('channel', 'user')
      AND length(entry.value -> 'grantedPrincipal' ->> 'id') > 0
      THEN entry.value -> 'grantedPrincipal' ->> 'kind'
    WHEN length(entry.value ->> 'grantedChannelId') > 0 THEN 'channel'
  END AS "granted_principal_kind",
  CASE
    WHEN entry.value -> 'grantedPrincipal' ->> 'kind' IN ('channel', 'user')
      AND length(entry.value -> 'grantedPrincipal' ->> 'id') > 0
      THEN entry.value -> 'grantedPrincipal' ->> 'id'
    WHEN length(entry.value ->> 'grantedChannelId') > 0 THEN entry.value ->> 'grantedChannelId'
  END AS "granted_principal_id",
  CASE WHEN jsonb_typeof(entry.value -> 'mirroredVersion') = 'number'
    THEN (entry.value ->> 'mirroredVersion')::numeric::integer END AS "mirrored_version",
  entry.value ->> 'title' AS "title",
  COALESCE(entry.value -> 'linkPending' = 'true'::jsonb, false) AS "link_pending",
  CASE WHEN jsonb_typeof(entry.value -> 'nextProbeAt') = 'string'
    THEN (entry.value ->> 'nextProbeAt')::timestamptz END AS "next_probe_at",
  NULLIF(entry.value ->> 'reason', '') AS "reason",
  GREATEST(
    CASE WHEN jsonb_typeof(entry.value -> 'unreconciledAttempts') = 'number'
      THEN (entry.value ->> 'unreconciledAttempts')::numeric::integer END,
    0
  ) AS "unreconciled_attempts",
  CASE WHEN jsonb_typeof(entry.value -> 'contentAttempts' -> 'key') = 'string'
    AND jsonb_typeof(entry.value -> 'contentAttempts' -> 'count') = 'number'
    THEN entry.value -> 'contentAttempts' ->> 'key' END AS "content_attempts_key",
  CASE WHEN jsonb_typeof(entry.value -> 'contentAttempts' -> 'key') = 'string'
    AND jsonb_typeof(entry.value -> 'contentAttempts' -> 'count') = 'number'
    THEN GREATEST((entry.value -> 'contentAttempts' ->> 'count')::numeric::integer, 0) END AS "content_attempts_count",
  CASE WHEN entry.value -> 'editableConversion' ->> 'phase' IN ('import_required', 'grant_pending', 'grant_unknown', 'editable')
    THEN entry.value -> 'editableConversion' ->> 'phase' END AS "conversion_phase",
  NULLIF(entry.value -> 'editableConversion' ->> 'observationId', '') AS "conversion_observation_id",
  entry.value -> 'pending' AS "pending",
  COALESCE(
    NULLIF(entry.value -> 'editableConversion' ->> 'providerBindingId', ''),
    'canvas_binding_' || entry.key || '_' || GREATEST(
      CASE WHEN jsonb_typeof(entry.value -> 'generation') = 'number'
        THEN (entry.value ->> 'generation')::numeric::integer END,
      1
    )::text
  ) AS "binding_id",
  NULL::text AS "project_integration_id",
  NULL::text AS "account_integration_id",
  NULL::text AS "scope_id",
  NULL::text AS "entity_id",
  NULL::text AS "binding_state",
  false AS "document_exists",
  NULL::text AS "desired_revision_id",
  NULL::text AS "applied_revision_id",
  false AS "reused"
FROM "projects" p
CROSS JOIN LATERAL jsonb_each(
  CASE WHEN jsonb_typeof(p."flags" -> 'canvasMirrors') = 'object' THEN p."flags" -> 'canvasMirrors' ELSE '{}'::jsonb END
) entry
WHERE jsonb_typeof(entry.value) = 'object'
  AND entry.value ->> 'status' IN ('active', 'provisioning', 'capability_unavailable', 'cleanup_unavailable', 'overflow', 'ambiguous_create', 'quarantined', 'abandoned');
--> statement-breakpoint
UPDATE "backfill_canvas_mirror" mirror
SET
  "project_integration_id" = pi."id",
  "account_integration_id" = pi."account_integration_id",
  "scope_id" = scope."scope_id"
FROM "project_integrations" pi
JOIN "backfill_integration_scope" scope ON scope."account_integration_id" = pi."account_integration_id"
WHERE pi."id" = mirror."integration_id"
  AND pi."project_id" = mirror."project_id"
  AND pi."account_id" = mirror."account_id";
--> statement-breakpoint
UPDATE "backfill_canvas_mirror" mirror
SET
  "document_exists" = true,
  "desired_revision_id" = CASE WHEN d."state" = 'live' THEN d."current_revision_id" END
FROM "documents" d
WHERE d."id" = mirror."document_id"
  AND d."project_id" = mirror."project_id";
--> statement-breakpoint
UPDATE "backfill_canvas_mirror" mirror
SET
  "applied_revision_id" = revision."id"
FROM "document_revisions" revision
WHERE mirror."document_exists"
  AND revision."document_id" = mirror."document_id"
  AND revision."version" = mirror."mirrored_version";
--> statement-breakpoint
CREATE TEMP TABLE "backfill_canvas_refresh" AS
SELECT
  p."id" AS "project_id",
  p."account_id",
  entry.key AS "document_id",
  CASE WHEN jsonb_typeof(entry.value -> 'dirtySince') = 'string'
    THEN (entry.value ->> 'dirtySince')::timestamptz END AS "dirty_since",
  CASE WHEN jsonb_typeof(entry.value -> 'writtenAt') = 'string'
    THEN (entry.value ->> 'writtenAt')::timestamptz END AS "written_at",
  CASE WHEN jsonb_typeof(entry.value -> 'targetVersion') = 'number'
    THEN GREATEST((entry.value ->> 'targetVersion')::numeric::integer, 0) END AS "target_version",
  COALESCE(entry.value -> 'abandon' = 'true'::jsonb, false) AS "abandon",
  CASE WHEN jsonb_typeof(entry.value -> 'nextAttemptAt') = 'string'
    THEN (entry.value ->> 'nextAttemptAt')::timestamptz END AS "next_attempt_at",
  GREATEST(
    CASE WHEN jsonb_typeof(entry.value -> 'failureCount') = 'number'
      THEN (entry.value ->> 'failureCount')::numeric::integer END,
    0
  ) AS "failure_count"
FROM "projects" p
CROSS JOIN LATERAL jsonb_each(
  CASE WHEN jsonb_typeof(p."flags" -> 'canvasMirrorRefresh') = 'object' THEN p."flags" -> 'canvasMirrorRefresh' ELSE '{}'::jsonb END
) entry
WHERE jsonb_typeof(entry.value) = 'object';
--> statement-breakpoint
-- A refresh signal without a mirror entry provisions a mirror only when the
-- sweeper's context would load today: live task document, no deletion fence,
-- enabled Slack project and account integrations with installation secrets
-- and project binding settings, and the selected-project grant when required.
-- Every other refresh-only entry maps to nothing.
INSERT INTO "backfill_canvas_mirror" (
  "project_id", "account_id", "document_id", "state", "generation", "status",
  "integration_id", "canvas_id", "ref_id", "desired_principal_kind", "desired_principal_id",
  "granted_principal_kind", "granted_principal_id", "mirrored_version", "title",
  "link_pending", "next_probe_at", "reason", "unreconciled_attempts",
  "content_attempts_key", "content_attempts_count", "conversion_phase",
  "conversion_observation_id", "pending", "binding_id", "project_integration_id",
  "account_integration_id", "scope_id", "entity_id", "binding_state", "document_exists",
  "desired_revision_id", "applied_revision_id", "reused"
)
SELECT
  refresh."project_id", refresh."account_id", refresh."document_id", '{}'::jsonb, 1, 'provisioning',
  pi."id", NULL, NULL, NULL, NULL,
  NULL, NULL, NULL, NULL,
  false, NULL, NULL, 0,
  NULL, NULL, NULL,
  NULL, NULL, 'canvas_binding_' || refresh."document_id" || '_1', pi."id",
  pi."account_integration_id", scope."scope_id", NULL, NULL, true,
  d."current_revision_id", NULL, false
FROM "backfill_canvas_refresh" refresh
JOIN "projects" p ON p."id" = refresh."project_id"
JOIN "documents" d
  ON d."id" = refresh."document_id" AND d."project_id" = refresh."project_id"
  AND d."state" = 'live' AND d."task_id" IS NOT NULL
JOIN "tasks" t ON t."id" = d."task_id" AND t."project_id" = d."project_id"
JOIN "project_integrations" pi
  ON pi."id" = t."integration_id" AND pi."project_id" = t."project_id"
  AND pi."disabled_at" IS NULL AND pi."account_integration_id" IS NOT NULL
JOIN "account_integrations" ai
  ON ai."id" = pi."account_integration_id" AND ai."account_id" = pi."account_id"
  AND ai."provider" = 'slack' AND ai."disabled_at" IS NULL
JOIN "slack_installation_secrets" secret ON secret."account_integration_id" = ai."id"
JOIN "slack_project_binding_settings" settings ON settings."project_integration_id" = pi."id"
JOIN "backfill_integration_scope" scope ON scope."account_integration_id" = ai."id"
WHERE COALESCE(p."flags" -> 'canvasDeletionInProgress' = 'true'::jsonb, false) = false
  AND (
    ai."access_mode" <> 'selected_projects'
    OR EXISTS (
      SELECT 1 FROM "account_integration_projects" grant_row
      WHERE grant_row."account_integration_id" = ai."id" AND grant_row."project_id" = p."id"
    )
  )
  AND NOT EXISTS (
    SELECT 1 FROM "backfill_canvas_mirror" mirror
    WHERE mirror."project_id" = refresh."project_id" AND mirror."document_id" = refresh."document_id"
  )
  AND NOT EXISTS (
    SELECT 1 FROM "document_bindings" b
    WHERE b."id" = 'canvas_binding_' || refresh."document_id" || '_1'
       OR (b."document_id" = refresh."document_id" AND b."state" <> 'removed')
  );
--> statement-breakpoint
INSERT INTO "provider_scopes" ("id", "account_id", "provider", "external_scope_id", "display_name", "created_at")
SELECT DISTINCT ON (scope."scope_id")
  scope."scope_id", scope."account_id", scope."provider", scope."external_scope_id", scope."display_name", now()
FROM "backfill_integration_scope" scope
WHERE EXISTS (SELECT 1 FROM "integration_entities" e WHERE e."account_integration_id" = scope."account_integration_id")
   OR EXISTS (SELECT 1 FROM "document_bindings" b WHERE b."account_integration_id" = scope."account_integration_id")
   OR EXISTS (SELECT 1 FROM "integration_action_receipts" r WHERE r."account_integration_id" = scope."account_integration_id")
   OR EXISTS (SELECT 1 FROM "backfill_canvas_mirror" m WHERE m."account_integration_id" = scope."account_integration_id")
ORDER BY scope."scope_id", scope."created_at", scope."account_integration_id"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE "integration_entities" e
SET "provider_scope_id" = scope."scope_id"
FROM "backfill_integration_scope" scope
WHERE scope."account_integration_id" = e."account_integration_id"
  AND e."provider_scope_id" IS NULL;
--> statement-breakpoint
UPDATE "document_bindings" b
SET "provider_scope_id" = e."provider_scope_id"
FROM "integration_entities" e
WHERE e."id" = b."integration_entity_id"
  AND b."provider_scope_id" IS NULL;
--> statement-breakpoint
UPDATE "integration_action_receipts" r
SET "provider_scope_id" = e."provider_scope_id"
FROM "integration_entities" e
WHERE e."id" = r."integration_entity_id"
  AND r."provider_scope_id" IS NULL;
--> statement-breakpoint
UPDATE "integration_action_receipts" r
SET "provider_scope_id" = scope."scope_id"
FROM "backfill_integration_scope" scope
WHERE scope."account_integration_id" = r."account_integration_id"
  AND r."integration_entity_id" IS NULL
  AND r."provider_scope_id" IS NULL;
--> statement-breakpoint
-- A reused binding keeps its frozen credential, project integration, scope,
-- entity and updated_at, which orders duplicate bindings in the entity merge.
UPDATE "backfill_canvas_mirror" mirror
SET
  "reused" = true,
  "entity_id" = b."integration_entity_id",
  "account_integration_id" = b."account_integration_id",
  "project_integration_id" = b."project_integration_id",
  "scope_id" = b."provider_scope_id"
FROM "document_bindings" b
WHERE b."id" = mirror."binding_id"
  AND b."project_id" = mirror."project_id";
--> statement-breakpoint
-- Canvas entities for mirrors that have a Canvas id and no reused binding
-- entity. The legacy mirror believes the Canvas exists, so a removed entity row
-- for it is revived.
INSERT INTO "integration_entities" (
  "id", "account_id", "provider_scope_id", "account_integration_id", "entity_kind",
  "external_id", "availability", "cached_display_name"
)
SELECT DISTINCT ON (mirror."account_integration_id", mirror."canvas_id")
  'integration_entity_backfill_' || md5(mirror."account_integration_id" || ':' || mirror."canvas_id"),
  mirror."account_id", mirror."scope_id", mirror."account_integration_id", 'document',
  mirror."canvas_id", 'available', mirror."title"
FROM "backfill_canvas_mirror" mirror
WHERE mirror."canvas_id" IS NOT NULL
  AND mirror."account_integration_id" IS NOT NULL
  AND mirror."entity_id" IS NULL
ORDER BY mirror."account_integration_id", mirror."canvas_id", mirror."project_id", mirror."document_id"
ON CONFLICT ("account_integration_id", "entity_kind", "external_id") DO UPDATE
SET "availability" = 'available', "removed_at" = NULL, "updated_at" = now()
WHERE "integration_entities"."availability" = 'removed';
--> statement-breakpoint
UPDATE "backfill_canvas_mirror" mirror
SET "entity_id" = e."id"
FROM "integration_entities" e
WHERE mirror."entity_id" IS NULL
  AND mirror."canvas_id" IS NOT NULL
  AND e."account_integration_id" = mirror."account_integration_id"
  AND e."entity_kind" = 'document'
  AND e."external_id" = mirror."canvas_id";
--> statement-breakpoint
-- Binding state: a mirror whose project integration is gone is a null-scope
-- cleanup_unavailable binding. Otherwise `live` only when the reused binding is
-- live, `cleanup_unavailable` for that legacy status with a Canvas, and
-- `provisioning` for everything else.
UPDATE "backfill_canvas_mirror" mirror
SET "binding_state" = CASE
  WHEN mirror."scope_id" IS NULL THEN 'cleanup_unavailable'
  WHEN EXISTS (
    SELECT 1 FROM "document_bindings" b WHERE b."id" = mirror."binding_id" AND b."state" = 'live'
  ) THEN 'live'
  WHEN mirror."status" = 'cleanup_unavailable' AND mirror."entity_id" IS NOT NULL THEN 'cleanup_unavailable'
  ELSE 'provisioning'
END;
--> statement-breakpoint
-- Any other non-removed binding of a mapped document is superseded by the
-- mirror's binding.
UPDATE "document_bindings" b
SET
  "state" = 'removed',
  "removed_at" = now(),
  "failure_code" = 'legacy_superseded_binding',
  "next_pull_at" = NULL,
  "pull_lease_token" = NULL,
  "pull_lease_expires_at" = NULL,
  "updated_at" = now()
FROM "backfill_canvas_mirror" mirror
WHERE b."project_id" = mirror."project_id"
  AND b."document_id" = mirror."document_id"
  AND b."id" <> mirror."binding_id"
  AND b."state" <> 'removed';
--> statement-breakpoint
UPDATE "document_bindings" b
SET
  "state" = mirror."binding_state",
  "removed_at" = NULL,
  "origin" = 'owned',
  "failure_code" = mirror."reason",
  "desired_document_revision_id" = mirror."desired_revision_id",
  "applied_document_revision_id" = mirror."applied_revision_id",
  "integration_entity_id" = COALESCE(b."integration_entity_id", mirror."entity_id"),
  "provider_scope_id" = COALESCE(b."provider_scope_id", mirror."scope_id")
FROM "backfill_canvas_mirror" mirror
WHERE mirror."reused"
  AND b."id" = mirror."binding_id"
  AND b."project_id" = mirror."project_id";
--> statement-breakpoint
INSERT INTO "document_bindings" (
  "id", "account_id", "project_id", "document_id", "account_integration_id",
  "provider_scope_id", "integration_entity_id", "project_integration_id", "state", "origin",
  "desired_document_revision_id", "applied_document_revision_id", "failure_code",
  "creation_provenance", "project_binding_revision", "document_binding_revision",
  "lifecycle_revision", "binding_revision", "created_by_user_id"
)
SELECT
  mirror."binding_id", mirror."account_id", mirror."project_id",
  CASE WHEN mirror."document_exists" THEN mirror."document_id" END,
  CASE WHEN mirror."scope_id" IS NOT NULL THEN mirror."account_integration_id" END,
  mirror."scope_id",
  CASE WHEN mirror."scope_id" IS NOT NULL THEN mirror."entity_id" END,
  CASE WHEN mirror."scope_id" IS NOT NULL THEN mirror."project_integration_id" END,
  mirror."binding_state", 'owned',
  CASE WHEN mirror."document_exists" THEN mirror."desired_revision_id" END,
  CASE WHEN mirror."document_exists" THEN mirror."applied_revision_id" END,
  mirror."reason",
  'slack_canvas_mirror_backfill',
  COALESCE(pi."binding_revision", 0), 0,
  COALESCE(ai."lifecycle_revision", 0), COALESCE(pi."binding_revision", 0),
  pi."created_by"
FROM "backfill_canvas_mirror" mirror
LEFT JOIN "project_integrations" pi ON mirror."scope_id" IS NOT NULL AND pi."id" = mirror."project_integration_id"
LEFT JOIN "account_integrations" ai ON mirror."scope_id" IS NOT NULL AND ai."id" = mirror."account_integration_id"
WHERE NOT mirror."reused";
--> statement-breakpoint
INSERT INTO "slack_canvas_binding_state" (
  "binding_id", "project_id", "generation", "mirror_status", "ref_id",
  "desired_principal_kind", "desired_principal_id", "title", "link_pending", "next_probe_at",
  "conversion_phase", "conversion_observation_id", "unreconciled_attempts",
  "content_attempts_key", "content_attempts_count", "orphan_canvas_id"
)
SELECT
  mirror."binding_id", mirror."project_id", mirror."generation", mirror."status", mirror."ref_id",
  mirror."desired_principal_kind", mirror."desired_principal_id", mirror."title",
  mirror."link_pending", mirror."next_probe_at", mirror."conversion_phase",
  mirror."conversion_observation_id", mirror."unreconciled_attempts",
  mirror."content_attempts_key", mirror."content_attempts_count",
  CASE WHEN mirror."scope_id" IS NULL THEN mirror."canvas_id" END
FROM "backfill_canvas_mirror" mirror;
--> statement-breakpoint
-- Refresh signals become due reconcile work. Leases are dropped.
INSERT INTO "document_binding_work" (
  "id", "project_id", "binding_id", "work_kind", "dirty_since", "written_at",
  "target_version", "abandon", "next_attempt_at", "failure_count"
)
SELECT
  'binding_work_' || mirror."binding_id" || '_reconcile', mirror."project_id", mirror."binding_id",
  'reconcile', refresh."dirty_since", refresh."written_at", refresh."target_version",
  refresh."abandon", refresh."next_attempt_at", refresh."failure_count"
FROM "backfill_canvas_refresh" refresh
JOIN "backfill_canvas_mirror" mirror
  ON mirror."project_id" = refresh."project_id" AND mirror."document_id" = refresh."document_id";
--> statement-breakpoint
-- A pending create without a Canvas id may have reached Slack. It becomes one
-- dispatch_unknown create step, which the next pass supersedes into
-- ambiguous_create without calling Slack.
CREATE TEMP TABLE "backfill_canvas_create" AS
SELECT
  mirror.*,
  'canvas-op:' || mirror."binding_id" || ':' || mirror."generation" || ':create:0' AS "op_key",
  '{"desiredHash":' || COALESCE(to_json(mirror."pending" ->> 'desiredHash')::text, 'null')
    || ',"operation":"create","pendingId":' || COALESCE(to_json(mirror."pending" ->> 'id')::text, 'null')
    || '}' AS "payload_text",
  '{"action":"create"}' AS "intent_text"
FROM "backfill_canvas_mirror" mirror
WHERE mirror."pending" ->> 'kind' = 'create'
  AND mirror."canvas_id" IS NULL
  AND mirror."scope_id" IS NOT NULL;
--> statement-breakpoint
INSERT INTO "integration_action_receipts" (
  "id", "account_id", "project_id", "account_integration_id", "project_integration_id",
  "provider_scope_id", "idempotency_key", "actor_kind", "provider_operation", "target",
  "target_kind", "document_binding_id", "prepared_payload", "prepared_payload_hash", "state",
  "operation", "operation_generation", "operation_ordinal", "op_key"
)
SELECT
  'receipt_backfill_' || md5(c."op_key"), c."account_id", c."project_id",
  c."account_integration_id", c."project_integration_id", c."scope_id", c."op_key", 'system',
  'canvases.create', c."binding_id", 'binding', c."binding_id", c."payload_text"::jsonb,
  encode(sha256(convert_to(c."payload_text", 'UTF8')), 'hex'), 'ambiguous',
  'create', c."generation", 0, c."op_key"
FROM "backfill_canvas_create" c;
--> statement-breakpoint
INSERT INTO "integration_action_receipt_steps" (
  "id", "project_id", "receipt_id", "sequence", "logical_region_kind", "logical_region_id",
  "logical_intent_hash", "logical_intent", "logical_step_key", "state", "provider_payload",
  "provider_payload_hash", "dispatched_at"
)
SELECT
  'receipt_step_backfill_' || md5(c."op_key"), c."project_id", 'receipt_backfill_' || md5(c."op_key"), 1,
  'canvas', c."binding_id",
  encode(sha256(convert_to(c."intent_text", 'UTF8')), 'hex'), c."intent_text"::jsonb,
  encode(sha256(convert_to(
    '[' || to_json('receipt_backfill_' || md5(c."op_key"))::text || ',1,"canvas",'
      || to_json(c."binding_id")::text || ','
      || to_json(encode(sha256(convert_to(c."intent_text", 'UTF8')), 'hex'))::text || ']',
    'UTF8'
  )), 'hex'),
  'dispatch_unknown', c."payload_text"::jsonb,
  encode(sha256(convert_to(c."payload_text", 'UTF8')), 'hex'), now()
FROM "backfill_canvas_create" c;
--> statement-breakpoint
-- A legacy granted principal becomes a confirmed system access grant at
-- ordinal 0 on its original Canvas. A mirror whose project integration is gone
-- gets the legacy_unresolved form with no scope, credential or entity.
CREATE TEMP TABLE "backfill_canvas_grant" AS
SELECT
  mirror.*,
  'canvas-access:' || mirror."binding_id" || ':' || mirror."generation" || ':'
    || mirror."granted_principal_kind" || ':' || mirror."granted_principal_id" || ':0' AS "access_key",
  '{"access_level":"write","canvas_id":' || to_json(mirror."canvas_id")::text || ','
    || CASE WHEN mirror."granted_principal_kind" = 'channel' THEN '"channel_ids":[' ELSE '"user_ids":[' END
    || to_json(mirror."granted_principal_id")::text || ']}' AS "payload_text"
FROM "backfill_canvas_mirror" mirror
WHERE mirror."granted_principal_kind" IS NOT NULL
  AND mirror."canvas_id" IS NOT NULL;
--> statement-breakpoint
INSERT INTO "integration_action_receipts" (
  "id", "account_id", "project_id", "account_integration_id", "project_integration_id",
  "provider_scope_id", "idempotency_key", "actor_kind", "provider_operation", "target",
  "target_kind", "integration_entity_id", "document_binding_id", "prepared_payload",
  "prepared_payload_hash", "confirmed_provider_identity", "state", "confirmed_at",
  "access_generation", "principal_kind", "principal_id", "access_intent", "access_ordinal",
  "access_key", "legacy_unresolved"
)
SELECT
  'receipt_backfill_' || md5(g."access_key"), g."account_id", g."project_id",
  CASE WHEN g."scope_id" IS NOT NULL THEN g."account_integration_id" END,
  CASE WHEN g."scope_id" IS NOT NULL THEN g."project_integration_id" END,
  g."scope_id", g."access_key", 'system', 'canvases.access.set', g."canvas_id", 'external',
  CASE WHEN g."scope_id" IS NOT NULL THEN g."entity_id" END,
  g."binding_id", g."payload_text"::jsonb,
  encode(sha256(convert_to(g."payload_text", 'UTF8')), 'hex'), g."canvas_id", 'confirmed', now(),
  g."generation", g."granted_principal_kind", g."granted_principal_id", 'grant', 0,
  g."access_key", g."scope_id" IS NULL
FROM "backfill_canvas_grant" g;
--> statement-breakpoint
-- Each legacy grant reached Slack, so its receipt gets one confirmed step.
INSERT INTO "integration_action_receipt_steps" (
  "id", "project_id", "receipt_id", "sequence", "logical_region_kind", "logical_region_id",
  "logical_intent_hash", "logical_intent", "logical_step_key", "state", "provider_target_id",
  "provider_payload", "provider_payload_hash", "dispatched_at", "confirmed_at"
)
SELECT
  'receipt_step_backfill_' || md5(g."access_key"), g."project_id",
  'receipt_backfill_' || md5(g."access_key"), 1, 'canvas_access', g."binding_id",
  encode(sha256(convert_to('{"action":"grant"}', 'UTF8')), 'hex'), '{"action":"grant"}'::jsonb,
  encode(sha256(convert_to(
    '[' || to_json('receipt_backfill_' || md5(g."access_key"))::text || ',1,"canvas_access",'
      || to_json(g."binding_id")::text || ','
      || to_json(encode(sha256(convert_to('{"action":"grant"}', 'UTF8')), 'hex'))::text || ']',
    'UTF8'
  )), 'hex'),
  'confirmed', g."canvas_id", g."payload_text"::jsonb,
  encode(sha256(convert_to(g."payload_text", 'UTF8')), 'hex'), now(), now()
FROM "backfill_canvas_grant" g;
--> statement-breakpoint
UPDATE "integration_action_receipts"
SET "target_kind" = 'external'
WHERE "target_kind" IS NULL;
--> statement-breakpoint
UPDATE "projects"
SET "canvas_deletion_started_at" = now()
WHERE "flags" -> 'canvasDeletionInProgress' = 'true'::jsonb
  AND "canvas_deletion_started_at" IS NULL;
--> statement-breakpoint
UPDATE "projects"
SET "flags" = "flags" - 'canvasMirrors' - 'canvasMirrorRefresh' - 'canvasDeletionInProgress'
WHERE jsonb_typeof("flags") = 'object'
  AND ("flags" ? 'canvasMirrors' OR "flags" ? 'canvasMirrorRefresh' OR "flags" ? 'canvasDeletionInProgress');
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM "integration_entities" WHERE "provider_scope_id" IS NULL) THEN
    RAISE EXCEPTION 'provider_sync_backfill: integration entity without provider scope';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings"
    WHERE "provider_scope_id" IS NULL AND "state" <> 'cleanup_unavailable'
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: binding without provider scope outside cleanup_unavailable';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings"
    WHERE "provider_scope_id" IS NULL
      AND ("account_integration_id" IS NOT NULL OR "integration_entity_id" IS NOT NULL OR "project_integration_id" IS NOT NULL)
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: null-scope binding keeps a credential or entity';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings"
    WHERE "provider_scope_id" IS NOT NULL AND "account_integration_id" IS NULL
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: scoped binding without account integration';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings"
    WHERE "provider_scope_id" IS NOT NULL AND "integration_entity_id" IS NULL
      AND "state" NOT IN ('provisioning', 'removed')
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: binding without entity outside provisioning';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "document_bindings"
    WHERE "origin" = 'owned' AND "document_id" IS NOT NULL AND "state" IN ('provisioning', 'live')
    GROUP BY "document_id" HAVING count(*) > 1
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: document has more than one active owned binding';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "integration_action_receipts"
    WHERE "integration_entity_id" IS NOT NULL AND "provider_scope_id" IS NULL
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: receipt entity without provider scope';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "integration_action_receipts"
    WHERE "canvas_id" IS NOT NULL AND "canvas_id" <> "target"
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: receipt canvas_id differs from target';
  END IF;
  IF EXISTS (SELECT 1 FROM "integration_action_receipts" WHERE "target_kind" IS NULL) THEN
    RAISE EXCEPTION 'provider_sync_backfill: receipt without target kind';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "integration_action_receipts" r
    JOIN "document_bindings" b ON b."id" = r."document_binding_id"
    WHERE r."legacy_unresolved"
      AND (b."provider_scope_id" IS NOT NULL OR b."state" <> 'cleanup_unavailable')
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: legacy_unresolved receipt on a scoped binding';
  END IF;
  IF EXISTS (
    SELECT 1 FROM "projects"
    WHERE jsonb_typeof("flags") = 'object'
      AND ("flags" ? 'canvasMirrors' OR "flags" ? 'canvasMirrorRefresh' OR "flags" ? 'canvasDeletionInProgress')
  ) THEN
    RAISE EXCEPTION 'provider_sync_backfill: canvas flag keys remain on projects';
  END IF;
END $$;
--> statement-breakpoint
DROP TABLE "backfill_canvas_grant", "backfill_canvas_create", "backfill_canvas_refresh", "backfill_canvas_mirror", "backfill_integration_scope";
