CREATE TABLE "goal_document_heads" (
	"id" text PRIMARY KEY,
	"goal_task_id" text NOT NULL,
	"staged_in_cycle" integer NOT NULL,
	"document_project_id" text NOT NULL,
	"document_id" text NOT NULL,
	"proposal_id" text NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "goal_document_heads_goal_proposal_uidx" UNIQUE("goal_task_id","proposal_id"),
	CONSTRAINT "goal_document_heads_generation_check" CHECK ("generation" > 0),
	CONSTRAINT "goal_document_heads_cycle_check" CHECK ("staged_in_cycle" > 0),
	CONSTRAINT "goal_document_heads_state_check" CHECK ("state" IN ('pending', 'published', 'discarded'))
);
--> statement-breakpoint
ALTER TABLE "document_proposals" ADD COLUMN "base_proposal_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "goal_document_heads_pending_document_uidx" ON "goal_document_heads" ("goal_task_id","document_id") WHERE "state" = 'pending';--> statement-breakpoint
ALTER TABLE "document_proposals" ADD CONSTRAINT "document_proposals_base_proposal_fkey" FOREIGN KEY ("document_id","base_proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_document_heads" ADD CONSTRAINT "goal_document_heads_goal_task_id_tasks_id_fkey" FOREIGN KEY ("goal_task_id") REFERENCES "tasks"("id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_document_heads" ADD CONSTRAINT "goal_document_heads_document_fkey" FOREIGN KEY ("document_project_id","document_id") REFERENCES "documents"("project_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "goal_document_heads" ADD CONSTRAINT "goal_document_heads_proposal_fkey" FOREIGN KEY ("document_id","proposal_id") REFERENCES "document_proposals"("document_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "document_proposals" DROP CONSTRAINT "document_proposals_state_check", ADD CONSTRAINT "document_proposals_state_check" CHECK ("state" IN ('pending', 'staged', 'applied', 'rejected', 'cancelled', 'invalidated', 'conflicted'));--> statement-breakpoint
ALTER TABLE "document_proposals" DROP CONSTRAINT "document_proposals_decision_check", ADD CONSTRAINT "document_proposals_decision_check" CHECK (("state" = 'pending' AND "applied_revision_id" IS NULL AND "decided_by_user_id" IS NULL AND "decided_at" IS NULL)
        OR ("state" = 'staged' AND "applied_revision_id" IS NULL AND "decided_by_user_id" IS NULL AND "decided_at" IS NOT NULL)
        OR ("state" = 'applied' AND "applied_revision_id" IS NOT NULL AND "decided_at" IS NOT NULL)
        OR ("state" IN ('rejected', 'cancelled', 'invalidated', 'conflicted') AND "applied_revision_id" IS NULL AND "decided_at" IS NOT NULL));