ALTER TABLE "task_states" DROP CONSTRAINT "task_states_outcome_closed_from_phase_check";--> statement-breakpoint
ALTER TABLE "task_states" DROP COLUMN "closed_from_phase";