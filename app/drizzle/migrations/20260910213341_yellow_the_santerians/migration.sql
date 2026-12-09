ALTER TABLE "plans" DROP CONSTRAINT "plans_task_id_tasks_id_fkey";--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" DROP CONSTRAINT "task_plan_cycle_claims_task_id_tasks_id_fkey";--> statement-breakpoint
ALTER TABLE "validations" DROP CONSTRAINT "validations_task_id_tasks_id_fkey";--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_task_sequence_uidx";--> statement-breakpoint
ALTER TABLE "task_results" DROP CONSTRAINT "task_results_sequence_check";--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_source_snapshot_pair_check", ADD CONSTRAINT "documents_source_snapshot_pair_check" CHECK (("source_task_number" IS NULL) = ("source_task_title" IS NULL));--> statement-breakpoint
ALTER TABLE "documents" DROP CONSTRAINT "documents_task_placement_source_check", ADD CONSTRAINT "documents_task_placement_source_check" CHECK ("placement" <> 'task' OR ("source_task_number" IS NOT NULL AND "source_task_title" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "documents" DROP COLUMN "source_task_wire";--> statement-breakpoint
DROP INDEX "task_results_task_cycle_idx";--> statement-breakpoint
ALTER TABLE "task_results" DROP COLUMN "sequence";--> statement-breakpoint
ALTER TABLE "document_observations" ALTER COLUMN "number" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ALTER COLUMN "cycle" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "plans" ALTER COLUMN "revision" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ALTER COLUMN "number" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "task_results" ALTER COLUMN "number" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "validations" ALTER COLUMN "project_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "validations" ALTER COLUMN "number" SET NOT NULL;--> statement-breakpoint
CREATE INDEX "task_results_task_cycle_idx" ON "task_results" ("task_id","cycle");--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_project_number_uidx" UNIQUE("project_id","number");--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_task_cycle_revision_uidx" UNIQUE("task_id","cycle","revision");--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ADD CONSTRAINT "task_plan_cycle_claims_project_number_uidx" UNIQUE("project_id","number");--> statement-breakpoint
ALTER TABLE "task_results" ADD CONSTRAINT "task_results_project_number_uidx" UNIQUE("project_id","number");--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_project_number_uidx" UNIQUE("project_id","number");--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_task_cycle_fkey" FOREIGN KEY ("task_id","cycle") REFERENCES "task_plan_cycle_claims"("task_id","cycle") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ADD CONSTRAINT "task_plan_cycle_claims_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_project_task_fkey" FOREIGN KEY ("project_id","task_id") REFERENCES "tasks"("project_id","id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "document_observations" ADD CONSTRAINT "document_observations_number_check" CHECK ("number" >= 1);--> statement-breakpoint
ALTER TABLE "plans" ADD CONSTRAINT "plans_revision_check" CHECK ("revision" >= 1);--> statement-breakpoint
ALTER TABLE "task_plan_cycle_claims" ADD CONSTRAINT "task_plan_cycle_claims_number_check" CHECK ("number" >= 1);--> statement-breakpoint
ALTER TABLE "task_results" ADD CONSTRAINT "task_results_number_check" CHECK ("number" >= 1);--> statement-breakpoint
ALTER TABLE "validations" ADD CONSTRAINT "validations_number_check" CHECK ("number" >= 1);--> statement-breakpoint
ALTER TABLE "plans" DROP CONSTRAINT "plans_cycle_check", ADD CONSTRAINT "plans_cycle_check" CHECK ("cycle" >= 1);
