CREATE TABLE "document_proposals" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"document_project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"number" integer NOT NULL,
	"task_project_id" text NOT NULL,
	"task_id" text,
	"task_cycle" integer NOT NULL,
	"base_revision_id" text,
	"parent_proposal_id" text,
	"root_proposal_id" text NOT NULL,
	"title" text NOT NULL,
	"kind" text,
	"canonical_markdown" text NOT NULL,
	"content_hash" text NOT NULL,
	"rationale" text NOT NULL,
	"created_by_agent_id" integer,
	"created_by_agent_wire_name" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"applied_revision_id" text,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_proposals_document_number_uidx" UNIQUE("document_id","number"),
	CONSTRAINT "document_proposals_document_id_uidx" UNIQUE("document_id","id"),
	CONSTRAINT "document_proposals_task_project_id_uidx" UNIQUE("task_project_id","id"),
	CONSTRAINT "document_proposals_number_check" CHECK ("number" > 0),
	CONSTRAINT "document_proposals_task_cycle_check" CHECK ("task_cycle" > 0),
	CONSTRAINT "document_proposals_state_check" CHECK ("state" IN ('pending', 'applied', 'rejected', 'cancelled', 'invalidated', 'conflicted')),
	CONSTRAINT "document_proposals_decision_check" CHECK (("state" = 'pending' AND "applied_revision_id" IS NULL AND "decided_by_user_id" IS NULL AND "decided_at" IS NULL)
        OR ("state" = 'applied' AND "applied_revision_id" IS NOT NULL AND "decided_at" IS NOT NULL)
        OR ("state" IN ('rejected', 'cancelled', 'invalidated', 'conflicted') AND "applied_revision_id" IS NULL AND "decided_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "integration_action_receipts" DROP CONSTRAINT "integration_action_receipts_project_task_fkey";--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_project_document_revision_fkey";--> statement-breakpoint
ALTER TABLE "task_document_attachments" DROP CONSTRAINT "task_document_attachments_project_task_fkey";--> statement-breakpoint
ALTER TABLE "task_document_attachments" RENAME COLUMN "project_id" TO "document_project_id";--> statement-breakpoint
ALTER TABLE "task_document_attachments" DROP CONSTRAINT "task_document_attachments_task_document_uidx";--> statement-breakpoint
ALTER TABLE "task_document_attachments" RENAME CONSTRAINT "task_document_attachments_project_document_fkey" TO "task_document_attachments_document_fkey";--> statement-breakpoint
ALTER TABLE "document_revisions" ADD COLUMN "kind" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "state" text DEFAULT 'live' NOT NULL;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD COLUMN "acting_task_project_id" text;--> statement-breakpoint
ALTER TABLE "pending_agent_inputs" ADD COLUMN "document_manifest" jsonb;--> statement-breakpoint
ALTER TABLE "result_items" ADD COLUMN "document_proposal_id" text;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD COLUMN "account_id" text;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD COLUMN "task_project_id" text;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD COLUMN "revoked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD COLUMN "revoked_by_user_id" text;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD COLUMN "revoked_by_agent_id" integer;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD COLUMN "document_manifest" jsonb;--> statement-breakpoint
ALTER TABLE "task_input_repair_dispositions" ADD COLUMN "document_refs" jsonb DEFAULT '[]' NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "current_revision_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "kind" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "kind" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "title" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "body" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "version" DROP DEFAULT;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "version" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_document_id_uidx" UNIQUE("document_id","id");--> statement-breakpoint
CREATE INDEX "document_proposals_task_cycle_idx" ON "document_proposals" ("task_id","task_cycle","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "result_items_attempt_document_proposal_uidx" ON "result_items" ("attempt_id","document_id") WHERE "document_proposal_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "task_document_attachments_active_task_document_uidx" ON "task_document_attachments" ("task_id","document_id") WHERE "revoked_at" IS NULL;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_created_by_agent_id_agents_id_fkey" FOREIGN KEY ("created_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_decided_by_user_id_users_id_fkey" FOREIGN KEY ("decided_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_account_document_project_fkey" FOREIGN KEY ("account_id","document_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_account_task_project_fkey" FOREIGN KEY ("account_id","task_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_document_fkey" FOREIGN KEY ("document_project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_task_fkey" FOREIGN KEY ("task_project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_base_revision_fkey" FOREIGN KEY ("document_id","base_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_applied_revision_fkey" FOREIGN KEY ("document_id","applied_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_parent_fkey" FOREIGN KEY ("document_id","parent_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_root_fkey" FOREIGN KEY ("document_id","root_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_account_acting_project_fkey" FOREIGN KEY ("account_id","acting_task_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "integration_action_receipts" ADD CONSTRAINT "integration_action_receipts_acting_task_fkey" FOREIGN KEY ("acting_task_project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "result_items" ADD CONSTRAINT "result_items_document_proposal_fkey" FOREIGN KEY ("document_id","document_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_revoked_by_user_id_users_id_fkey" FOREIGN KEY ("revoked_by_user_id") REFERENCES "users"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_revoked_by_agent_id_agents_id_fkey" FOREIGN KEY ("revoked_by_agent_id") REFERENCES "agents"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_account_document_project_fkey" FOREIGN KEY ("account_id","document_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_account_task_project_fkey" FOREIGN KEY ("account_id","task_project_id") REFERENCES "projects"("account_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_task_fkey" FOREIGN KEY ("task_project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_document_revision_fkey", ADD CONSTRAINT "result_items_document_revision_fkey" FOREIGN KEY ("document_id","document_revision_id") REFERENCES "document_revisions"("document_id","id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_provider_observation_fkey", ADD CONSTRAINT "result_items_provider_observation_fkey" FOREIGN KEY ("document_id","provider_observation_id") REFERENCES "document_observations"("document_id","id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "result_reviews" DROP CONSTRAINT "result_reviews_provider_observation_fkey", ADD CONSTRAINT "result_reviews_provider_observation_fkey" FOREIGN KEY ("provider_observation_id") REFERENCES "document_observations"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_state_check" CHECK ("state" IN ('reserved', 'live'));--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_projection_state_check" CHECK (("state" = 'reserved' AND "current_revision_id" IS NULL AND "kind" IS NULL AND "title" IS NULL AND "body" IS NULL AND "version" IS NULL)
        OR ("state" = 'live' AND "current_revision_id" IS NOT NULL AND "kind" IS NOT NULL AND "title" IS NOT NULL AND "body" IS NOT NULL AND "version" > 0));--> statement-breakpoint
ALTER TABLE "task_document_attachments" ADD CONSTRAINT "task_document_attachments_revoke_actor_check" CHECK (("revoked_at" IS NULL AND "revoked_by_user_id" IS NULL AND "revoked_by_agent_id" IS NULL)
        OR ("revoked_at" IS NOT NULL AND (("revoked_by_user_id" IS NOT NULL)::int + ("revoked_by_agent_id" IS NOT NULL)::int = 1)));--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_type_check", ADD CONSTRAINT "result_items_type_check" CHECK ("registered_type" IN ('repository_snapshot', 'goal_child_snapshot', 'document_revision', 'document_proposal', 'provider_observation', 'artifact', 'task', 'related_result', 'action_receipt'));--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_exactly_one_source_check", ADD CONSTRAINT "result_items_exactly_one_source_check" CHECK (("snapshot_source_task_id" IS NOT NULL)::int
        + ("document_revision_id" IS NOT NULL)::int
        + ("document_proposal_id" IS NOT NULL)::int
        + ("provider_observation_id" IS NOT NULL)::int
        + ("artifact_id" IS NOT NULL)::int
        + ("direct_task_id" IS NOT NULL)::int
        + ("accepted_result_id" IS NOT NULL)::int
        + ("action_receipt_id" IS NOT NULL)::int = 1
        OR ("registered_type" IN ('document_revision', 'document_proposal', 'provider_observation')
          AND "document_id" IS NULL AND "document_revision_id" IS NULL
          AND "document_proposal_id" IS NULL AND "provider_observation_id" IS NULL
          AND "snapshot_source_task_id" IS NULL AND "artifact_id" IS NULL
          AND "direct_task_id" IS NULL AND "accepted_result_id" IS NULL
          AND "action_receipt_id" IS NULL));--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_shape_check", ADD CONSTRAINT "result_items_source_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot')
          AND "snapshot_source_task_id" IS NOT NULL AND "snapshot_branch" IS NOT NULL AND "snapshot_head_sha" IS NOT NULL)
        OR ("registered_type" = 'document_revision'
          AND (("document_id" IS NOT NULL AND "document_revision_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "document_revision_id" IS NULL)))
        OR ("registered_type" = 'document_proposal'
          AND (("document_id" IS NOT NULL AND "document_proposal_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "document_proposal_id" IS NULL)))
        OR ("registered_type" = 'provider_observation'
          AND (("provider_observation_id" IS NOT NULL)
            OR ("document_id" IS NULL AND "provider_observation_id" IS NULL)))
        OR ("registered_type" = 'artifact' AND "artifact_task_id" IS NOT NULL AND "artifact_id" IS NOT NULL)
        OR ("registered_type" = 'task' AND "direct_task_id" IS NOT NULL)
        OR ("registered_type" = 'related_result' AND "accepted_result_id" IS NOT NULL AND "accepted_result_state" = 'accepted')
        OR ("registered_type" = 'action_receipt' AND "action_receipt_id" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "result_items" DROP CONSTRAINT "result_items_source_auxiliary_shape_check", ADD CONSTRAINT "result_items_source_auxiliary_shape_check" CHECK (("registered_type" IN ('repository_snapshot', 'goal_child_snapshot'))
          = ("snapshot_branch" IS NOT NULL OR "snapshot_head_sha" IS NOT NULL OR "snapshot_provider" IS NOT NULL
            OR "snapshot_pr_number" IS NOT NULL OR "snapshot_pr_url" IS NOT NULL
            OR "snapshot_merge_commit_sha" IS NOT NULL OR "snapshot_provider_receipt" IS NOT NULL)
        AND ("registered_type" IN ('document_revision', 'document_proposal', 'provider_observation')
          OR ("document_id" IS NULL AND "document_revision_id" IS NULL
            AND "document_proposal_id" IS NULL AND "provider_observation_id" IS NULL))
        AND ("registered_type" = 'document_revision' OR "document_revision_id" IS NULL)
        AND ("registered_type" = 'document_proposal' OR "document_proposal_id" IS NULL)
        AND ("registered_type" = 'provider_observation' OR "provider_observation_id" IS NULL)
        AND ("registered_type" = 'artifact') = ("artifact_task_id" IS NOT NULL));