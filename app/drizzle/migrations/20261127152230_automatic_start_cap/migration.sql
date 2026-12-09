ALTER TABLE "agents" ADD COLUMN "auto_start_count" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "auto_start_charged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "agents" DROP COLUMN "restart_window_started_at";--> statement-breakpoint
ALTER TABLE "task_effects" DROP COLUMN "restart_charged_at";--> statement-breakpoint
ALTER TABLE "task_effects" DROP COLUMN "restart_charge_window_at";