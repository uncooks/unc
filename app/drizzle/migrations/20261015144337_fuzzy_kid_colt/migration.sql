ALTER TABLE "task_effects" ADD COLUMN "restart_charged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "restart_charge_window_at" timestamp with time zone;