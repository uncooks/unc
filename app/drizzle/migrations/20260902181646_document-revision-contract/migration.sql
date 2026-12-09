ALTER TABLE "document_revisions" ALTER COLUMN "canonical_markdown" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "task_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "placement" SET DEFAULT 'task';--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "placement" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "current_revision_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "retention_state" SET DEFAULT 'ordinary';--> statement-breakpoint
ALTER TABLE "documents" ALTER COLUMN "retention_state" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_task_id_tasks_id_fkey", ADD CONSTRAINT "documents_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_source_snapshot_pair_check" CHECK (("source_task_wire" IS NULL) = ("source_task_title" IS NULL));--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_task_placement_source_check" CHECK ("placement" <> 'task' OR ("source_task_wire" IS NOT NULL AND "source_task_title" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "document_changelog" DROP CONSTRAINT "document_changelog_action_check", ADD CONSTRAINT "document_changelog_action_check" CHECK ("action" IN ('create', 'update', 'patch', 'promote', 'delete'));--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_placement_check", ADD CONSTRAINT "documents_placement_check" CHECK ("placement" IN ('task', 'library'));--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_retention_state_check", ADD CONSTRAINT "documents_retention_state_check" CHECK ("retention_state" IN ('ordinary', 'pinned', 'released'));