CREATE TABLE "evidence_grants" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"snapshot_id" text NOT NULL,
	"audience" text NOT NULL,
	"validation_id" text,
	"review_id" text,
	"grantee_task_id" text NOT NULL,
	"grantee_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_grants_owner_check" CHECK ((("validation_id" IS NOT NULL)::int + ("review_id" IS NOT NULL)::int) = 1)
);
--> statement-breakpoint
CREATE TABLE "evidence_snapshot_reservations" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"artifact_id" text NOT NULL,
	"lease_expires_at" timestamp with time zone NOT NULL,
	"review_command_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "evidence_snapshots" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"source_task_id" text NOT NULL,
	"source_artifact_id" text NOT NULL,
	"source_artifact_seq" integer NOT NULL,
	"title" text NOT NULL,
	"mime_type" text NOT NULL,
	"metadata" jsonb NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" char(64) NOT NULL,
	"bytes" bytea NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "evidence_snapshots_project_id_uidx" UNIQUE("project_id","id")
);
--> statement-breakpoint
CREATE TABLE "goal_review_finding_decisions" (
	"id" text PRIMARY KEY,
	"review_id" text NOT NULL,
	"finding_id" text NOT NULL,
	"disposition" text NOT NULL,
	"rationale" text,
	"position" integer NOT NULL,
	CONSTRAINT "goal_review_finding_decisions_review_finding_uidx" UNIQUE("review_id","finding_id"),
	CONSTRAINT "goal_review_finding_decisions_review_position_uidx" UNIQUE("review_id","position")
);
--> statement-breakpoint
CREATE TABLE "goal_review_repair_items" (
	"id" text PRIMARY KEY,
	"review_id" text NOT NULL,
	"decision_id" text NOT NULL,
	"position" integer NOT NULL,
	"intended_behavior" text NOT NULL,
	"failing_flow" text NOT NULL,
	"acceptance_check" text NOT NULL,
	CONSTRAINT "goal_review_repair_items_review_position_uidx" UNIQUE("review_id","position")
);
--> statement-breakpoint
CREATE TABLE "goal_validation_plans" (
	"id" text PRIMARY KEY,
	"project_id" text NOT NULL,
	"goal_task_id" text NOT NULL,
	"child_task_id" text NOT NULL,
	"result_id" text NOT NULL,
	"attempt_id" text NOT NULL CONSTRAINT "goal_validation_plans_attempt_uidx" UNIQUE,
	"submitted_head_sha" text NOT NULL,
	"status" text DEFAULT 'awaiting_plan' NOT NULL,
	"command_id" text,
	"request_hash" char(64),
	"planning_notice_sent_at" timestamp with time zone,
	"review_notice_sent_at" timestamp with time zone,
	"prior_review_id" text,
	"infrastructure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"terminal_at" timestamp with time zone,
	CONSTRAINT "goal_validation_plans_goal_command_uidx" UNIQUE("goal_task_id","command_id"),
	CONSTRAINT "goal_validation_plans_status_check" CHECK ("status" IN ('awaiting_plan','queued','running','terminal'))
);
--> statement-breakpoint
CREATE TABLE "goal_validation_requests" (
	"id" text PRIMARY KEY,
	"plan_id" text NOT NULL,
	"position" integer NOT NULL,
	"topic" text NOT NULL,
	"business_flow" text NOT NULL,
	"validator_role_id" text NOT NULL,
	"validator_agent_id" integer,
	"validator_execution_generation" integer,
	"validation_id" text CONSTRAINT "goal_validation_requests_validation_uidx" UNIQUE,
	"status" text DEFAULT 'queued' NOT NULL,
	"unable_code" text,
	"unable_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	CONSTRAINT "goal_validation_requests_plan_position_uidx" UNIQUE("plan_id","position"),
	CONSTRAINT "goal_validation_requests_status_check" CHECK ("status" IN ('queued','running','completed','unable'))
);
--> statement-breakpoint
CREATE TABLE "task_retention_claims" (
	"task_id" text PRIMARY KEY,
	"token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "validation_finding_evidence" (
	"id" text PRIMARY KEY,
	"finding_id" text NOT NULL,
	"snapshot_id" text NOT NULL,
	"position" integer NOT NULL,
	CONSTRAINT "validation_finding_evidence_position_uidx" UNIQUE("finding_id","position")
);
--> statement-breakpoint
CREATE TABLE "validation_findings" (
	"id" text PRIMARY KEY,
	"validation_id" text NOT NULL,
	"attempt_id" text,
	"submitted_head_sha" text,
	"topic" text DEFAULT 'code' NOT NULL,
	"position" integer NOT NULL,
	"severity" text NOT NULL,
	"title" text NOT NULL,
	"detail" text,
	"path" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "validation_findings_validation_position_uidx" UNIQUE("validation_id","position")
);
--> statement-breakpoint
DROP INDEX "artifacts_task_seq_uidx";--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "project_id" text;--> statement-breakpoint
ALTER TABLE "artifacts" ADD COLUMN "legacy_task_seq" integer;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "artifact_serial" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "result_attempts" ADD COLUMN "answered_review_id" text;--> statement-breakpoint
ALTER TABLE "result_validation_links" ADD COLUMN "validation_task_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_project_seq_uidx" ON "artifacts" ("project_id","seq") WHERE "project_id" IS NOT NULL AND "seq" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "artifacts_task_legacy_seq_uidx" ON "artifacts" ("task_id","legacy_task_seq") WHERE "legacy_task_seq" IS NOT NULL;--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evidence_grants" ADD CONSTRAINT "evidence_grants_validation_id_validations_id_fkey" FOREIGN KEY ("validation_id") REFERENCES "validations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evidence_grants" ADD CONSTRAINT "evidence_grants_review_id_result_reviews_id_fkey" FOREIGN KEY ("review_id") REFERENCES "result_reviews"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evidence_grants" ADD CONSTRAINT "evidence_grants_grantee_agent_id_agents_id_fkey" FOREIGN KEY ("grantee_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "evidence_grants" ADD CONSTRAINT "evidence_grants_snapshot_fkey" FOREIGN KEY ("project_id","snapshot_id") REFERENCES "evidence_snapshots"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "evidence_snapshot_reservations" ADD CONSTRAINT "evidence_snapshot_reservations_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evidence_snapshot_reservations" ADD CONSTRAINT "evidence_snapshot_reservations_artifact_fkey" FOREIGN KEY ("task_id","artifact_id") REFERENCES "artifacts"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "evidence_snapshots" ADD CONSTRAINT "evidence_snapshots_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "goal_review_finding_decisions" ADD CONSTRAINT "goal_review_finding_decisions_review_id_result_reviews_id_fkey" FOREIGN KEY ("review_id") REFERENCES "result_reviews"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "goal_review_finding_decisions" ADD CONSTRAINT "goal_review_finding_decisions_e52WDuA5Y8sJ_fkey" FOREIGN KEY ("finding_id") REFERENCES "validation_findings"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_review_repair_items" ADD CONSTRAINT "goal_review_repair_items_review_id_result_reviews_id_fkey" FOREIGN KEY ("review_id") REFERENCES "result_reviews"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "goal_review_repair_items" ADD CONSTRAINT "goal_review_repair_items_qcfBPIg5Y4gb_fkey" FOREIGN KEY ("decision_id") REFERENCES "goal_review_finding_decisions"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "goal_validation_plans" ADD CONSTRAINT "goal_validation_plans_attempt_fkey" FOREIGN KEY ("project_id","child_task_id","result_id","attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_validation_plans" ADD CONSTRAINT "goal_validation_plans_goal_fkey" FOREIGN KEY ("project_id","goal_task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_validation_requests" ADD CONSTRAINT "goal_validation_requests_plan_id_goal_validation_plans_id_fkey" FOREIGN KEY ("plan_id") REFERENCES "goal_validation_plans"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "goal_validation_requests" ADD CONSTRAINT "goal_validation_requests_validator_role_id_roles_id_fkey" FOREIGN KEY ("validator_role_id") REFERENCES "roles"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_validation_requests" ADD CONSTRAINT "goal_validation_requests_validator_agent_id_agents_id_fkey" FOREIGN KEY ("validator_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "goal_validation_requests" ADD CONSTRAINT "goal_validation_requests_validation_id_validations_id_fkey" FOREIGN KEY ("validation_id") REFERENCES "validations"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_retention_claims" ADD CONSTRAINT "task_retention_claims_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_finding_evidence" ADD CONSTRAINT "validation_finding_evidence_2QpPvGX6q6Hk_fkey" FOREIGN KEY ("finding_id") REFERENCES "validation_findings"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validation_finding_evidence" ADD CONSTRAINT "validation_finding_evidence_My0FI09QldL2_fkey" FOREIGN KEY ("snapshot_id") REFERENCES "evidence_snapshots"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_validation_id_validations_id_fkey" FOREIGN KEY ("validation_id") REFERENCES "validations"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_validation_links" DROP CONSTRAINT "result_validation_links_validation_fkey", ADD CONSTRAINT "result_validation_links_validation_fkey" FOREIGN KEY ("validation_task_id","validation_id") REFERENCES "validations"("task_id","id") ON DELETE RESTRICT;