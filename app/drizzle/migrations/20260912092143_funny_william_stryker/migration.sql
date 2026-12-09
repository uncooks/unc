CREATE TABLE "finding_decisions" (
	"id" text PRIMARY KEY,
	"finding_id" text NOT NULL,
	"project_id" text NOT NULL,
	"seq" integer NOT NULL,
	"decision" text NOT NULL,
	"actor_kind" text NOT NULL,
	"actor_user_id" text,
	"actor_agent_id" integer,
	"comment" text,
	"authorized_change" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "finding_decisions_finding_seq_uidx" UNIQUE("finding_id","seq"),
	CONSTRAINT "finding_decisions_seq_check" CHECK ("seq" >= 1),
	CONSTRAINT "finding_decisions_decision_check" CHECK ("decision" IN ('fix', 'wont_fix', 'overrule', 'approve_change', 'needs_decision')),
	CONSTRAINT "finding_decisions_actor_kind_check" CHECK ("actor_kind" IN ('user', 'goalie', 'coordinator', 'validator', 'system'))
);
--> statement-breakpoint
CREATE TABLE "owner_notification_intents" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"finding_id" text NOT NULL,
	"decision_id" text NOT NULL CONSTRAINT "owner_notification_intents_decision_uidx" UNIQUE,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "validation_rounds" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"target_kind" text NOT NULL,
	"plan_id" text,
	"result_id" text,
	"attempt_id" text,
	"status" text DEFAULT 'running' NOT NULL,
	"settlement_reason" text,
	"notice_sent_at" timestamp with time zone,
	"opened_at" timestamp with time zone DEFAULT now() NOT NULL,
	"settled_at" timestamp with time zone,
	CONSTRAINT "validation_rounds_project_id_uidx" UNIQUE("project_id","id"),
	CONSTRAINT "validation_rounds_target_shape_check" CHECK (("target_kind" = 'plan' AND "plan_id" IS NOT NULL AND "result_id" IS NULL AND "attempt_id" IS NULL)
        OR ("target_kind" = 'result' AND "plan_id" IS NULL AND "result_id" IS NOT NULL AND "attempt_id" IS NOT NULL)),
	CONSTRAINT "validation_rounds_status_check" CHECK ("status" IN ('running', 'settled', 'cancelled'))
);
--> statement-breakpoint
CREATE TABLE "validation_settlement_delivery_intents" (
	"id" text PRIMARY KEY,
	"round_id" text NOT NULL CONSTRAINT "validation_settlement_delivery_intents_round_uidx" UNIQUE,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "validator_session_purge_intents" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"validator_agent_id" integer NOT NULL,
	"trigger_finding_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"consumed_at" timestamp with time zone,
	CONSTRAINT "validator_session_purge_intents_finding_agent_uidx" UNIQUE("trigger_finding_id","validator_agent_id")
);
--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "validator_parked_reason" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "recycle_completed_todo_anchor" integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "plan_validation_pass_offset" integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "result_validation_pass_offset" integer DEFAULT 0;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "refs" jsonb;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "closed_reason" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "decision" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "decision_status" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "proposal" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "authorized_change" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "supersedes_finding_id" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "lineage_root_finding_id" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "reverify_validation_id" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "updated_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD COLUMN "command_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "round_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "attempt_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "requested_role_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "requested_role_slug" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "reserved_runtime_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "is_reverification" boolean;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "purpose" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "unavailable_code" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "unavailable_reason" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "command_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "delivered_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "requester_kind" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "requested_by_agent_id" integer;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "requester_user_id" text;--> statement-breakpoint
ALTER TABLE "validations" ADD COLUMN "requester_task_id" text;--> statement-breakpoint
ALTER TABLE "workflows" ADD COLUMN "default_validator_role_id" text;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_project_id_uidx" UNIQUE("project_id","id");--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_validation_command_uidx" UNIQUE("validation_id","command_id");--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_supersedes_uidx" UNIQUE("supersedes_finding_id");--> statement-breakpoint
CREATE INDEX "owner_notification_intents_pending_idx" ON "owner_notification_intents" ("created_at","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "validation_findings_lineage_root_idx" ON "validation_findings" ("lineage_root_finding_id");--> statement-breakpoint
CREATE INDEX "validation_findings_reverify_validation_idx" ON "validation_findings" ("reverify_validation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "validation_rounds_task_kind_active_uidx" ON "validation_rounds" ("task_id","target_kind") WHERE "status" NOT IN ('settled', 'cancelled');--> statement-breakpoint
CREATE INDEX "validation_settlement_delivery_intents_pending_idx" ON "validation_settlement_delivery_intents" ("created_at","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "validations_round_id_idx" ON "validations" ("round_id");--> statement-breakpoint
CREATE UNIQUE INDEX "validations_target_role_purpose_active_uidx" ON "validations" ("task_id","kind",coalesce("plan_id", ''),coalesce("attempt_id", ''),coalesce("requested_role_id", ''),coalesce("purpose", '')) WHERE "round_id" IS NOT NULL AND "status" IN ('queued', 'running');--> statement-breakpoint
CREATE UNIQUE INDEX "validations_validator_reservation_active_uidx" ON "validations" ("validator_agent_id","validator_execution_generation") WHERE "reserved_runtime_id" IS NOT NULL AND "status" IN ('queued', 'running');--> statement-breakpoint
CREATE INDEX "validations_runtime_running_idx" ON "validations" ("reserved_runtime_id","id") WHERE "status" = 'running';--> statement-breakpoint
CREATE INDEX "validator_session_purge_intents_pending_idx" ON "validator_session_purge_intents" ("created_at","id") WHERE "consumed_at" IS NULL;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD CONSTRAINT "finding_decisions_actor_user_id_users_id_fkey" FOREIGN KEY ("actor_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD CONSTRAINT "finding_decisions_actor_agent_id_agents_id_fkey" FOREIGN KEY ("actor_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "finding_decisions" ADD CONSTRAINT "finding_decisions_finding_project_fkey" FOREIGN KEY ("finding_id","project_id") REFERENCES "validation_findings"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD CONSTRAINT "owner_notification_intents_QwRAPdXEzoKO_fkey" FOREIGN KEY ("decision_id") REFERENCES "finding_decisions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD CONSTRAINT "owner_notification_intents_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD CONSTRAINT "owner_notification_intents_finding_project_fkey" FOREIGN KEY ("finding_id","project_id") REFERENCES "validation_findings"("id","project_id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_Gg94WxTzzGKt_fkey" FOREIGN KEY ("supersedes_finding_id") REFERENCES "validation_findings"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_RDIdWc1W56tk_fkey" FOREIGN KEY ("lineage_root_finding_id") REFERENCES "validation_findings"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_reverify_validation_id_validations_id_fkey" FOREIGN KEY ("reverify_validation_id") REFERENCES "validations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD CONSTRAINT "validation_rounds_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD CONSTRAINT "validation_rounds_plan_fkey" FOREIGN KEY ("task_id","plan_id") REFERENCES "plans"("task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD CONSTRAINT "validation_rounds_attempt_fkey" FOREIGN KEY ("project_id","task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_settlement_delivery_intents" ADD CONSTRAINT "validation_settlement_delivery_intents_rvUiEP5B4DtN_fkey" FOREIGN KEY ("round_id") REFERENCES "validation_rounds"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_round_id_validation_rounds_id_fkey" FOREIGN KEY ("round_id") REFERENCES "validation_rounds"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requested_role_id_roles_id_fkey" FOREIGN KEY ("requested_role_id") REFERENCES "roles"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requested_by_agent_id_agents_id_fkey" FOREIGN KEY ("requested_by_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requester_user_id_users_id_fkey" FOREIGN KEY ("requester_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_requester_task_id_tasks_id_fkey" FOREIGN KEY ("requester_task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_attempt_fkey" FOREIGN KEY ("project_id","attempt_id") REFERENCES "result_attempts"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validator_session_purge_intents" ADD CONSTRAINT "validator_session_purge_intents_NVn0ynn9sdVX_fkey" FOREIGN KEY ("validator_agent_id") REFERENCES "agents"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validator_session_purge_intents" ADD CONSTRAINT "validator_session_purge_intents_YVurpZ3zblDD_fkey" FOREIGN KEY ("trigger_finding_id") REFERENCES "validation_findings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validator_session_purge_intents" ADD CONSTRAINT "validator_session_purge_intents_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "workflows" ADD CONSTRAINT "workflows_default_validator_role_fkey" FOREIGN KEY ("id","default_validator_role_id") REFERENCES "workflow_roles"("workflow_id","role_id");--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_status_check" CHECK ("status" IS NULL OR "status" IN ('open', 'closed'));--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_closed_reason_check" CHECK ("closed_reason" IS NULL OR "closed_reason" IN ('resolved', 'superseded', 'overruled', 'budget_exhausted', 'accepted'));--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_decision_check" CHECK ("decision" IS NULL OR "decision" IN ('fix', 'wont_fix', 'overrule', 'approve_change'));--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_decision_status_check" CHECK ("decision_status" IS NULL OR "decision_status" IN ('none', 'pending', 'resolved'));--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_reserved_runtime_check" CHECK ("reserved_runtime_id" IS NULL OR ("validator_agent_id" IS NOT NULL AND "validator_execution_generation" IS NOT NULL AND "status" IN ('queued', 'running')));