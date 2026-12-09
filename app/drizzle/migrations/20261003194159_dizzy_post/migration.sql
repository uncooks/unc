ALTER TABLE "runtimes" ADD COLUMN "active_instance_id" text;--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "connection_lease_at" timestamp with time zone;