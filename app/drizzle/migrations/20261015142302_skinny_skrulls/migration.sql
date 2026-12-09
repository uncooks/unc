ALTER TABLE "runtimes" ADD COLUMN "mem_used_bytes" bigint;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "mem_available_bytes" bigint;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "disk_used_bytes" bigint;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "disk_available_bytes" bigint;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "resources_sampled_at" timestamp with time zone;