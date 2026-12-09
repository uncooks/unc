ALTER TABLE "task_effects" ADD COLUMN "delay_seconds" double precision;--> statement-breakpoint
ALTER TABLE "task_states" ADD COLUMN "dormant_event_id" text;--> statement-breakpoint
ALTER TABLE "task_states" ADD COLUMN "dormant_return_phase" text;--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_dormant_event_fkey" FOREIGN KEY ("task_id","dormant_event_id") REFERENCES "events"("lifecycle_task_id","id");--> statement-breakpoint
ALTER TABLE "task_states" ADD CONSTRAINT "task_states_dormant_episode_shape_check" CHECK (("dormant_event_id" IS NULL AND "dormant_return_phase" IS NULL)
        OR ("dormant_event_id" IS NOT NULL AND "dormant_return_phase" IN ('execute', 'assess') AND "phase" = 'assess' AND "assess_mode" = 'dormant'));