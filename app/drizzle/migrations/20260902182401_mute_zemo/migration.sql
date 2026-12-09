ALTER TABLE "result_member_merge_commands" ADD COLUMN "provider_mutation_state" text DEFAULT 'not_started' NOT NULL;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD COLUMN "provider_mutation_dispatched_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD COLUMN "provider_mutation_ambiguous_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" ADD CONSTRAINT "result_member_merge_commands_provider_mutation_check" CHECK ((
        ("provider_mutation_state" = 'not_started' AND "provider_mutation_dispatched_at" IS NULL AND "provider_mutation_ambiguous_at" IS NULL)
        OR ("provider_mutation_state" = 'dispatched' AND "provider_mutation_dispatched_at" IS NOT NULL AND "provider_mutation_ambiguous_at" IS NULL)
        OR ("provider_mutation_state" = 'ambiguous' AND "provider_mutation_dispatched_at" IS NOT NULL AND "provider_mutation_ambiguous_at" IS NOT NULL)
      ));--> statement-breakpoint
ALTER TABLE "result_member_merge_commands" DROP CONSTRAINT "result_member_merge_commands_state_check", ADD CONSTRAINT "result_member_merge_commands_state_check" CHECK ("state" IN ('pending', 'reconciling', 'committed'));