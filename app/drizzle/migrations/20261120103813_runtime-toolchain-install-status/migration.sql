ALTER TABLE "runtimes" ADD COLUMN "toolchains_status" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "toolchains_install_run_id" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "toolchains_instance_id" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "toolchains_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "toolchains_finished_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "toolchains_error" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "toolchains_error_tail" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "rollover_toolchains_budget" jsonb;--> statement-breakpoint
ALTER TABLE "runtimes" ADD CONSTRAINT "runtimes_toolchains_error_size" CHECK (octet_length("toolchains_error") <= 256 AND octet_length("toolchains_error_tail") <= 2048);