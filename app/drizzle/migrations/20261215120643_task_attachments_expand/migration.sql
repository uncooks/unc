CREATE TABLE "task_attachments" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"task_project_id" text NOT NULL,
	"task_id" text NOT NULL,
	"source_project_id" text NOT NULL,
	"kind" text NOT NULL,
	"setup" boolean DEFAULT false NOT NULL,
	"independent" boolean DEFAULT false NOT NULL,
	"origin_pending" boolean DEFAULT false NOT NULL,
	"citation_user_id" text,
	"citation_agent_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"revoked_at" timestamp with time zone,
	"retention_source_task_id" text,
	"document_id" text,
	"wireframe_id" text,
	"wireframe_revision_id" text,
	"todo_id" text,
	"plan_cycle" integer,
	"plan_id" text,
	"result_id" text,
	"result_attempt_id" text,
	"result_item_id" text,
	"validation_id" text,
	"validation_finding_id" text,
	"artifact_id" text,
	"observation_document_id" text,
	"observation_id" text,
	"wireframe_role" text,
	"role" text,
	"agent_access" text,
	"consumed_revision_id" text,
	"first_consumed_revision_id" text,
	"granted_by_user_id" text,
	"granted_by_agent_id" integer,
	"revoked_by_user_id" text,
	"revoked_by_agent_id" integer,
	CONSTRAINT "task_attachments_target_check" CHECK (num_nonnulls("document_id", "wireframe_id", "wireframe_revision_id", "todo_id", "plan_cycle", "plan_id", "result_id", "result_attempt_id", "result_item_id", "validation_id", "validation_finding_id", "artifact_id", "observation_document_id", "observation_id") =
        CASE "kind"
          WHEN 'document' THEN CASE WHEN "document_id" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'wireframe' THEN CASE WHEN "wireframe_id" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'wireframeRevision' THEN CASE WHEN "wireframe_id" IS NOT NULL AND "wireframe_revision_id" IS NOT NULL THEN 2 ELSE -1 END
          WHEN 'task' THEN 0
          WHEN 'todo' THEN CASE WHEN "todo_id" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'plan' THEN CASE WHEN "plan_cycle" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'planRevision' THEN CASE WHEN "plan_id" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'result' THEN CASE WHEN "result_id" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'resultAttempt' THEN CASE WHEN "result_id" IS NOT NULL AND "result_attempt_id" IS NOT NULL THEN 2 ELSE -1 END
          WHEN 'resultItem' THEN CASE WHEN "result_id" IS NOT NULL AND "result_attempt_id" IS NOT NULL AND "result_item_id" IS NOT NULL THEN 3 ELSE -1 END
          WHEN 'validation' THEN CASE WHEN "validation_id" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'validationFinding' THEN CASE WHEN "validation_id" IS NOT NULL AND "validation_finding_id" IS NOT NULL THEN 2 ELSE -1 END
          WHEN 'artifact' THEN CASE WHEN "artifact_id" IS NOT NULL THEN 1 ELSE -1 END
          WHEN 'observation' THEN CASE WHEN "observation_document_id" IS NOT NULL AND "observation_id" IS NOT NULL THEN 2 ELSE -1 END
          ELSE -1
        END),
	CONSTRAINT "task_attachments_source_task_check" CHECK (("kind" NOT IN ('document', 'wireframe', 'wireframeRevision', 'observation'))
        = ("retention_source_task_id" IS NOT NULL)),
	CONSTRAINT "task_attachments_wireframe_role_check" CHECK (CASE "kind"
        WHEN 'wireframe' THEN "wireframe_role" IS NOT NULL
          AND ("wireframe_role" = 'citation' OR
            ("wireframe_role" = 'participation' AND "source_project_id" = "task_project_id"))
        WHEN 'wireframeRevision' THEN "wireframe_role" IS NOT NULL AND "wireframe_role" = 'citation'
        ELSE "wireframe_role" IS NULL
      END),
	CONSTRAINT "task_attachments_origin_check" CHECK (("revoked_at" IS NOT NULL OR "setup" OR "independent" OR "origin_pending")
        AND (NOT "origin_pending" OR (
          "revoked_at" IS NULL AND NOT "setup" AND NOT "independent"
          AND ("kind" = 'document' OR ("kind" = 'wireframe' AND "wireframe_role" = 'participation'))
        ))),
	CONSTRAINT "task_attachments_document_fields_check" CHECK (CASE WHEN "kind" = 'document' THEN
        "role" IS NOT NULL AND "role" IN ('reference', 'dependency')
        AND "agent_access" IS NOT NULL AND "agent_access" IN ('read', 'edit')
        AND "consumed_revision_id" IS NOT NULL AND "first_consumed_revision_id" IS NOT NULL
        AND num_nonnulls("granted_by_user_id", "granted_by_agent_id") = 1
        AND num_nonnulls("revoked_by_user_id", "revoked_by_agent_id") =
          CASE WHEN "revoked_at" IS NULL THEN 0 ELSE 1 END
        AND "citation_user_id" IS NULL AND "citation_agent_id" IS NULL
      ELSE num_nonnulls("role", "agent_access", "consumed_revision_id",
        "first_consumed_revision_id", "granted_by_user_id", "granted_by_agent_id",
        "revoked_by_user_id", "revoked_by_agent_id") = 0 END)
);
--> statement-breakpoint
CREATE TABLE "task_retention_blocked_witnesses" (
	"account_id" text,
	"task_id" text,
	"attachment_id" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "task_retention_blocked_witnesses_pkey" PRIMARY KEY("account_id","task_id")
);
--> statement-breakpoint
ALTER TABLE "artifacts" ADD CONSTRAINT "artifacts_project_task_id_uidx" UNIQUE("project_id","task_id","id");--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_project_document_id_uidx" UNIQUE("project_id","document_id","id");--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_task_id_id_uidx" UNIQUE("task_id","id");--> statement-breakpoint
ALTER TABLE "validation_findings" ADD CONSTRAINT "validation_findings_project_validation_id_uidx" UNIQUE("project_id","validation_id","id");--> statement-breakpoint
CREATE INDEX "task_attachments_recipient_idx" ON "task_attachments" ("task_project_id","task_id");--> statement-breakpoint
CREATE INDEX "task_attachments_task_idx" ON "task_attachments" ("task_id");--> statement-breakpoint
CREATE INDEX "task_attachments_source_project_idx" ON "task_attachments" ("source_project_id");--> statement-breakpoint
CREATE INDEX "task_attachments_account_recipient_fk_idx" ON "task_attachments" ("account_id","task_project_id");--> statement-breakpoint
CREATE INDEX "task_attachments_account_source_fk_idx" ON "task_attachments" ("account_id","source_project_id");--> statement-breakpoint
CREATE INDEX "task_attachments_source_task_fk_idx" ON "task_attachments" ("source_project_id","retention_source_task_id");--> statement-breakpoint
CREATE INDEX "task_attachments_active_inbound_idx" ON "task_attachments" ("retention_source_task_id","task_id") WHERE "revoked_at" IS NULL AND NOT "origin_pending" AND "retention_source_task_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "task_attachments_citation_user_idx" ON "task_attachments" ("citation_user_id");--> statement-breakpoint
CREATE INDEX "task_attachments_citation_agent_idx" ON "task_attachments" ("citation_agent_id");--> statement-breakpoint
CREATE INDEX "task_attachments_granted_user_idx" ON "task_attachments" ("granted_by_user_id");--> statement-breakpoint
CREATE INDEX "task_attachments_granted_agent_idx" ON "task_attachments" ("granted_by_agent_id");--> statement-breakpoint
CREATE INDEX "task_attachments_revoked_user_idx" ON "task_attachments" ("revoked_by_user_id");--> statement-breakpoint
CREATE INDEX "task_attachments_revoked_agent_idx" ON "task_attachments" ("revoked_by_agent_id");--> statement-breakpoint
CREATE INDEX "task_attachments_document_idx" ON "task_attachments" ("document_id");--> statement-breakpoint
CREATE INDEX "task_attachments_wireframe_idx" ON "task_attachments" ("wireframe_id");--> statement-breakpoint
CREATE INDEX "task_attachments_observation_document_idx" ON "task_attachments" ("observation_document_id");--> statement-breakpoint
CREATE INDEX "task_attachments_document_fk_idx" ON "task_attachments" ("source_project_id","document_id");--> statement-breakpoint
CREATE INDEX "task_attachments_revision_fk_idx" ON "task_attachments" ("document_id","consumed_revision_id");--> statement-breakpoint
CREATE INDEX "task_attachments_first_revision_fk_idx" ON "task_attachments" ("document_id","first_consumed_revision_id");--> statement-breakpoint
CREATE INDEX "task_attachments_wireframe_fk_idx" ON "task_attachments" ("source_project_id","wireframe_id");--> statement-breakpoint
CREATE INDEX "task_attachments_wireframe_rev_fk_idx" ON "task_attachments" ("wireframe_id","wireframe_revision_id");--> statement-breakpoint
CREATE INDEX "task_attachments_todo_fk_idx" ON "task_attachments" ("retention_source_task_id","todo_id");--> statement-breakpoint
CREATE INDEX "task_attachments_plan_cycle_fk_idx" ON "task_attachments" ("retention_source_task_id","plan_cycle");--> statement-breakpoint
CREATE INDEX "task_attachments_plan_fk_idx" ON "task_attachments" ("retention_source_task_id","plan_id");--> statement-breakpoint
CREATE INDEX "task_attachments_result_fk_idx" ON "task_attachments" ("source_project_id","retention_source_task_id","result_id");--> statement-breakpoint
CREATE INDEX "task_attachments_attempt_fk_idx" ON "task_attachments" ("source_project_id","retention_source_task_id","result_id","result_attempt_id");--> statement-breakpoint
CREATE INDEX "task_attachments_item_fk_idx" ON "task_attachments" ("result_attempt_id","result_item_id");--> statement-breakpoint
CREATE INDEX "task_attachments_validation_fk_idx" ON "task_attachments" ("retention_source_task_id","validation_id");--> statement-breakpoint
CREATE INDEX "task_attachments_finding_fk_idx" ON "task_attachments" ("source_project_id","validation_id","validation_finding_id");--> statement-breakpoint
CREATE INDEX "task_attachments_artifact_fk_idx" ON "task_attachments" ("source_project_id","retention_source_task_id","artifact_id");--> statement-breakpoint
CREATE INDEX "task_attachments_observation_fk_idx" ON "task_attachments" ("source_project_id","observation_document_id","observation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_document_uidx" ON "task_attachments" ("task_id","document_id") WHERE "kind" = 'document' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_wireframe_uidx" ON "task_attachments" ("task_id","wireframe_id","wireframe_role") WHERE "kind" = 'wireframe' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_wireframe_revision_uidx" ON "task_attachments" ("task_id","wireframe_revision_id") WHERE "kind" = 'wireframeRevision' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_task_uidx" ON "task_attachments" ("task_id","retention_source_task_id") WHERE "kind" = 'task' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_todo_uidx" ON "task_attachments" ("task_id","todo_id") WHERE "kind" = 'todo' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_plan_uidx" ON "task_attachments" ("task_id","retention_source_task_id","plan_cycle") WHERE "kind" = 'plan' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_plan_revision_uidx" ON "task_attachments" ("task_id","plan_id") WHERE "kind" = 'planRevision' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_result_uidx" ON "task_attachments" ("task_id","result_id") WHERE "kind" = 'result' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_result_attempt_uidx" ON "task_attachments" ("task_id","result_attempt_id") WHERE "kind" = 'resultAttempt' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_result_item_uidx" ON "task_attachments" ("task_id","result_item_id") WHERE "kind" = 'resultItem' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_validation_uidx" ON "task_attachments" ("task_id","validation_id") WHERE "kind" = 'validation' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_validation_finding_uidx" ON "task_attachments" ("task_id","validation_finding_id") WHERE "kind" = 'validationFinding' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_artifact_uidx" ON "task_attachments" ("task_id","artifact_id") WHERE "kind" = 'artifact' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_attachments_active_observation_uidx" ON "task_attachments" ("task_id","observation_id") WHERE "kind" = 'observation' AND "revoked_at" IS NULL;--> statement-breakpoint
CREATE INDEX "task_retention_blocked_witnesses_expiry_idx" ON "task_retention_blocked_witnesses" ("expires_at","account_id","task_id");--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_citation_user_id_users_id_fkey" FOREIGN KEY ("citation_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_citation_agent_id_agents_id_fkey" FOREIGN KEY ("citation_agent_id") REFERENCES "agents"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_granted_by_user_id_users_id_fkey" FOREIGN KEY ("granted_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_granted_by_agent_id_agents_id_fkey" FOREIGN KEY ("granted_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_revoked_by_user_id_users_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_revoked_by_agent_id_agents_id_fkey" FOREIGN KEY ("revoked_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_account_recipient_fkey" FOREIGN KEY ("account_id","task_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_account_source_fkey" FOREIGN KEY ("account_id","source_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_recipient_fkey" FOREIGN KEY ("task_project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_source_task_fkey" FOREIGN KEY ("source_project_id","retention_source_task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_document_target_fkey" FOREIGN KEY ("source_project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_revision_target_fkey" FOREIGN KEY ("document_id","consumed_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_first_revision_target_fkey" FOREIGN KEY ("document_id","first_consumed_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_wireframe_target_fkey" FOREIGN KEY ("source_project_id","wireframe_id") REFERENCES "wireframes"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_wireframe_rev_target_fkey" FOREIGN KEY ("wireframe_id","wireframe_revision_id") REFERENCES "wireframe_revisions"("wireframe_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_todo_target_fkey" FOREIGN KEY ("retention_source_task_id","todo_id") REFERENCES "todos"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_plan_cycle_target_fkey" FOREIGN KEY ("retention_source_task_id","plan_cycle") REFERENCES "task_plan_cycle_claims"("task_id","cycle") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_plan_target_fkey" FOREIGN KEY ("retention_source_task_id","plan_id") REFERENCES "plans"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_result_target_fkey" FOREIGN KEY ("source_project_id","retention_source_task_id","result_id") REFERENCES "task_results"("project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_attempt_target_fkey" FOREIGN KEY ("source_project_id","retention_source_task_id","result_id","result_attempt_id") REFERENCES "result_attempts"("project_id","task_id","result_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_item_target_fkey" FOREIGN KEY ("result_attempt_id","result_item_id") REFERENCES "result_items"("attempt_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_validation_target_fkey" FOREIGN KEY ("retention_source_task_id","validation_id") REFERENCES "validations"("task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_finding_target_fkey" FOREIGN KEY ("source_project_id","validation_id","validation_finding_id") REFERENCES "validation_findings"("project_id","validation_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_artifact_target_fkey" FOREIGN KEY ("source_project_id","retention_source_task_id","artifact_id") REFERENCES "artifacts"("project_id","task_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_attachments" ADD CONSTRAINT "task_attachments_observation_target_fkey" FOREIGN KEY ("source_project_id","observation_document_id","observation_id") REFERENCES "document_observations"("project_id","document_id","id") ON DELETE CASCADE;