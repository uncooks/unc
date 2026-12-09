ALTER TABLE "task_initial_assignment_intents" DROP CONSTRAINT "task_initial_assignment_intents_notification_id_key";--> statement-breakpoint
ALTER TABLE "result_reviews" ADD COLUMN "action_event_id" text;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" DROP CONSTRAINT "task_initial_assignment_intents_pkey";--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD PRIMARY KEY ("notification_id");--> statement-breakpoint
ALTER TABLE "result_reviews" ALTER COLUMN "action_revision" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "result_reviews" ALTER COLUMN "submitted_revision" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_effects" ALTER COLUMN "transition_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_effects" ALTER COLUMN "origin_revision" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ALTER COLUMN "closed_transition_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ALTER COLUMN "transition_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_transition_id_key" UNIQUE("transition_id");--> statement-breakpoint
ALTER TABLE "result_reviews" ADD CONSTRAINT "result_reviews_action_event_fkey" FOREIGN KEY ("task_id","action_event_id") REFERENCES "events"("lifecycle_task_id","id") ON DELETE RESTRICT;--> statement-breakpoint
ALTER TABLE "task_followup_cycle_owners" ADD CONSTRAINT "task_followup_cycle_owners_closed_owner_check" CHECK (("closed_transition_id" IS NULL) <> ("closed_event_id" IS NULL));--> statement-breakpoint
ALTER TABLE "task_initial_assignment_intents" ADD CONSTRAINT "task_initial_assignment_intents_source_check" CHECK (("transition_id" IS NULL) <> ("source_event_id" IS NULL));