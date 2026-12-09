ALTER TABLE "task_effects" ADD COLUMN "dispatch_connection_seq" bigint;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "dispatch_instance_id" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "process_absent_at_seq" bigint;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "process_absent_instance_id" text;