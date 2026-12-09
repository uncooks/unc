ALTER TABLE "agents" ADD COLUMN "runtime_spawn_accepted_incarnation_id" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_spawn_accepted_connection_seq" bigint;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "runtime_spawn_terminal_incarnation_id" text;