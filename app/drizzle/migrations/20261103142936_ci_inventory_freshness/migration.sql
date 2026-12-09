ALTER TABLE "forge_ci_head_states" ADD COLUMN "terminal_demand" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "forge_ci_head_states" ADD COLUMN "inventory_status" text;--> statement-breakpoint
ALTER TABLE "forge_ci_head_states" ADD COLUMN "covered_demand_revision" integer;