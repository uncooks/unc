CREATE TABLE "document_binding_work" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"binding_id" text NOT NULL,
	"work_kind" text NOT NULL,
	"dirty_since" timestamp with time zone,
	"written_at" timestamp with time zone,
	"target_version" integer,
	"abandon" boolean DEFAULT false NOT NULL,
	"next_attempt_at" timestamp with time zone,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"lease_token" text,
	"lease_expires_at" timestamp with time zone,
	"last_error_code" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_binding_work_binding_kind_uidx" UNIQUE("binding_id","work_kind"),
	CONSTRAINT "document_binding_work_kind_check" CHECK ("work_kind" IN ('provision', 'push', 'reconcile', 'access', 'cleanup', 'recover')),
	CONSTRAINT "document_binding_work_lease_check" CHECK (("lease_token" IS NULL) = ("lease_expires_at" IS NULL)),
	CONSTRAINT "document_binding_work_failure_count_check" CHECK ("failure_count" >= 0),
	CONSTRAINT "document_binding_work_target_version_check" CHECK ("target_version" IS NULL OR "target_version" >= 0)
);
--> statement-breakpoint
CREATE TABLE "provider_scopes" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"provider" "integration_provider" NOT NULL,
	"external_scope_id" text NOT NULL,
	"display_name" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "provider_scopes_account_provider_external_uidx" UNIQUE("account_id","provider","external_scope_id"),
	CONSTRAINT "provider_scopes_account_id_uidx" UNIQUE("account_id","id"),
	CONSTRAINT "provider_scopes_external_scope_id_check" CHECK (length("external_scope_id") > 0)
);
--> statement-breakpoint
CREATE TABLE "slack_canvas_binding_state" (
	"binding_id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"mirror_status" text NOT NULL,
	"ref_id" text,
	"desired_principal_kind" text,
	"desired_principal_id" text,
	"title" text,
	"link_pending" boolean DEFAULT false NOT NULL,
	"next_probe_at" timestamp with time zone,
	"conversion_phase" text,
	"conversion_observation_id" text,
	"unreconciled_attempts" integer DEFAULT 0 NOT NULL,
	"content_attempts_key" text,
	"content_attempts_count" integer,
	"orphan_canvas_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "slack_canvas_binding_state_generation_check" CHECK ("generation" >= 1),
	CONSTRAINT "slack_canvas_binding_state_status_check" CHECK ("mirror_status" IN ('active', 'provisioning', 'capability_unavailable', 'cleanup_unavailable', 'overflow', 'ambiguous_create', 'quarantined', 'abandoned')),
	CONSTRAINT "slack_canvas_binding_state_principal_check" CHECK (("desired_principal_kind" IS NULL AND "desired_principal_id" IS NULL)
        OR ("desired_principal_kind" IN ('channel', 'user') AND length("desired_principal_id") > 0)),
	CONSTRAINT "slack_canvas_binding_state_conversion_check" CHECK ("conversion_phase" IS NULL OR "conversion_phase" IN ('import_required', 'grant_pending', 'grant_unknown', 'editable')),
	CONSTRAINT "slack_canvas_binding_state_unreconciled_check" CHECK ("unreconciled_attempts" >= 0),
	CONSTRAINT "slack_canvas_binding_state_content_attempts_check" CHECK (("content_attempts_key" IS NULL AND "content_attempts_count" IS NULL)
        OR ("content_attempts_key" IS NOT NULL AND "content_attempts_count" >= 0)),
	CONSTRAINT "slack_canvas_binding_state_orphan_check" CHECK ("orphan_canvas_id" IS NULL OR length("orphan_canvas_id") > 0)
);
--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "provider_scope_id" text;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "origin" text DEFAULT 'owned' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "desired_document_revision_id" text;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "applied_document_revision_id" text;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD COLUMN "failure_code" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "provider_scope_id" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "target_kind" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "access_generation" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "principal_kind" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "principal_id" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "access_intent" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "access_ordinal" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "access_key" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "operation" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "operation_generation" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "operation_ordinal" integer;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "op_key" text;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "legacy_unresolved" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_entities" ADD COLUMN "provider_scope_id" text;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "canvas_deletion_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "document_bindings" ALTER COLUMN "document_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ALTER COLUMN "account_integration_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ALTER COLUMN "integration_entity_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "document_bindings" ALTER COLUMN "project_integration_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ALTER COLUMN "account_integration_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ALTER COLUMN "project_integration_id" DROP NOT NULL;--> statement-breakpoint
CREATE INDEX "document_binding_work_due_idx" ON "document_binding_work" ("next_attempt_at","id");--> statement-breakpoint
CREATE INDEX "document_binding_work_lease_idx" ON "document_binding_work" ("lease_expires_at","id") WHERE "lease_token" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "document_binding_work_project_idx" ON "document_binding_work" ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_action_receipts_access_key_uidx" ON "integration_action_receipts" ("access_key") WHERE "access_key" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_action_receipts_op_key_uidx" ON "integration_action_receipts" ("op_key") WHERE "op_key" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "integration_action_receipts_binding_access_idx" ON "integration_action_receipts" ("document_binding_id","access_generation","principal_kind","principal_id","access_ordinal") WHERE "access_key" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "document_binding_work" ADD CONSTRAINT "document_binding_work_binding_fkey" FOREIGN KEY ("project_id","binding_id") REFERENCES "document_bindings"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_desired_revision_fkey" FOREIGN KEY ("document_id","desired_document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_applied_revision_fkey" FOREIGN KEY ("document_id","applied_document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_provider_scope_fkey" FOREIGN KEY ("account_id","provider_scope_id") REFERENCES "provider_scopes"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_provider_scope_fkey" FOREIGN KEY ("account_id","provider_scope_id") REFERENCES "provider_scopes"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_entities" ADD CONSTRAINT "integration_entities_provider_scope_fkey" FOREIGN KEY ("account_id","provider_scope_id") REFERENCES "provider_scopes"("account_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "provider_scopes" ADD CONSTRAINT "provider_scopes_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" ADD CONSTRAINT "slack_canvas_binding_state_binding_fkey" FOREIGN KEY ("project_id","binding_id") REFERENCES "document_bindings"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_origin_check" CHECK ("origin" IN ('owned', 'imported'));--> statement-breakpoint
ALTER TABLE "document_bindings" ADD CONSTRAINT "document_bindings_detached_revisions_check" CHECK ("document_id" IS NOT NULL OR ("desired_document_revision_id" IS NULL AND "applied_document_revision_id" IS NULL));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_integration_check" CHECK (("account_integration_id" IS NOT NULL AND "project_integration_id" IS NOT NULL) OR "legacy_unresolved");--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_legacy_unresolved_check" CHECK (NOT "legacy_unresolved"
        OR ("actor_kind" = 'system' AND "state" = 'confirmed' AND "access_intent" = 'grant' AND "provider_scope_id" IS NULL AND "account_integration_id" IS NULL AND "project_integration_id" IS NULL AND "integration_entity_id" IS NULL));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_target_kind_check" CHECK ("target_kind" IS NULL OR "target_kind" = 'external' OR ("target_kind" = 'binding' AND "target" = "document_binding_id"));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_access_check" CHECK (("access_generation" IS NULL AND "principal_kind" IS NULL AND "principal_id" IS NULL AND "access_intent" IS NULL AND "access_ordinal" IS NULL AND "access_key" IS NULL)
        OR ("actor_kind" = 'system' AND "operation" IS NULL AND "access_generation" >= 1 AND "principal_kind" IN ('channel', 'user') AND length("principal_id") > 0 AND "access_intent" IN ('grant', 'revoke') AND "access_ordinal" >= 0
          AND "access_key" = 'canvas-access:' || "document_binding_id" || ':' || "access_generation" || ':' || "principal_kind" || ':' || "principal_id" || ':' || "access_ordinal"));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_operation_check" CHECK (("operation" IS NULL AND "operation_generation" IS NULL AND "operation_ordinal" IS NULL AND "op_key" IS NULL)
        OR ("actor_kind" = 'system' AND "operation" IN ('create', 'replace', 'rename', 'delete') AND "operation_generation" >= 1 AND "operation_ordinal" >= 0
          AND "op_key" = 'canvas-op:' || "document_binding_id" || ':' || "operation_generation" || ':' || "operation" || ':' || "operation_ordinal"));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_system_op_check" CHECK ("actor_kind" <> 'system' OR "access_key" IS NOT NULL OR "op_key" IS NOT NULL);--> statement-breakpoint
ALTER TABLE "document_bindings" DROP CONSTRAINT "document_bindings_state_check", ADD CONSTRAINT "document_bindings_state_check" CHECK ("state" IN ('provisioning', 'live', 'unavailable', 'quarantined', 'retiring', 'cleanup_unavailable', 'removed'));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" DROP CONSTRAINT "integration_action_receipts_actor_check", ADD CONSTRAINT "integration_action_receipts_actor_check" CHECK (("actor_kind" = 'user' AND "authorizing_user_id" IS NOT NULL AND "authorizing_agent_id" IS NULL AND "task_cycle" IS NULL AND "agent_execution_generation" IS NULL)
        OR ("actor_kind" = 'agent' AND "authorizing_user_id" IS NULL AND "authorizing_agent_id" IS NOT NULL AND "task_id" IS NOT NULL AND "task_cycle" > 0 AND "agent_execution_generation" >= 0)
        OR ("actor_kind" = 'system' AND "authorizing_user_id" IS NULL AND "authorizing_agent_id" IS NULL AND "task_id" IS NULL AND "acting_task_project_id" IS NULL AND "task_cycle" IS NULL AND "agent_execution_generation" IS NULL AND "document_binding_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "integration_action_receipts" DROP CONSTRAINT "integration_action_receipts_target_fence_check", ADD CONSTRAINT "integration_action_receipts_target_fence_check" CHECK (("integration_entity_id" IS NULL AND "document_binding_id" IS NULL AND "lifecycle_revision" IS NULL AND "access_revision" IS NULL AND "binding_revision" IS NULL)
        OR ("integration_entity_id" IS NOT NULL AND "document_binding_id" IS NOT NULL AND "lifecycle_revision" >= 0 AND ("access_revision" IS NULL OR "access_revision" >= 0) AND "binding_revision" >= 0)
        OR ("actor_kind" = 'system' AND "document_binding_id" IS NOT NULL AND ("lifecycle_revision" IS NULL OR "lifecycle_revision" >= 0) AND ("access_revision" IS NULL OR "access_revision" >= 0) AND ("binding_revision" IS NULL OR "binding_revision" >= 0)));