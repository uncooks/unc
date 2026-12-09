ALTER TABLE "task_states" DROP CONSTRAINT "task_states_current_plan_id_plans_id_fkey";--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_active_plan_validation_id_validations_id_fkey";--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_active_code_validation_id_validations_id_fkey";--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_initialization_version_check";--> statement-breakpoint
ALTER TABLE "task_states" DROP CONSTRAINT "task_states_deliverable_review_owner_check";--> statement-breakpoint
DROP INDEX "task_states_unhealthy_idx";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "attention";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "activity";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "mode";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "lifecycle_command_key";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "initialized_by";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "initialization_version";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "current_plan_id";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "active_plan_validation_id";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "active_code_validation_id";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "deliverable_review_owner_kind";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "deliverable_review_owner_id";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "pending_user_question_ids";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "pending_runtime_input_effect_ids";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "health";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "health_diagnostics";