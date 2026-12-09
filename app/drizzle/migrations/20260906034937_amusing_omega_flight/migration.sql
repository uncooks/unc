ALTER TABLE "task_effects" ADD COLUMN "result_publish_stage" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_publish_call_attempts" integer;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_publish_call_started_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_publish_call_completed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_publish_provider_pull_request_id" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_publish_provider_pull_request_number" integer;--> statement-breakpoint
ALTER TABLE "task_effects" ADD COLUMN "result_publish_provider_pull_request_url" text;--> statement-breakpoint
ALTER TABLE "task_effects" ADD CONSTRAINT "task_effects_result_publish_checkpoint_check" CHECK (("effect_kind" = 'result_publish') = ("result_publish_stage" IS NOT NULL)
        AND ("effect_kind" = 'result_publish') = ("result_publish_call_attempts" IS NOT NULL)
        AND ("result_publish_stage" IS NULL OR "result_publish_stage" IN ('intent', 'push_reconciliation', 'pr_lookup', 'create_dispatched', 'ambiguous_reconciliation', 'finalize'))
        AND ("effect_kind" = 'result_publish' OR ("result_publish_call_started_at" IS NULL
          AND "result_publish_call_completed_at" IS NULL
          AND "result_publish_provider_pull_request_id" IS NULL
          AND "result_publish_provider_pull_request_number" IS NULL
          AND "result_publish_provider_pull_request_url" IS NULL))
        AND ("result_publish_call_attempts" IS NULL OR "result_publish_call_attempts" >= 0)
        AND ("result_publish_call_completed_at" IS NULL OR "result_publish_call_started_at" IS NOT NULL)
        AND (("result_publish_provider_pull_request_id" IS NULL
          AND "result_publish_provider_pull_request_number" IS NULL
          AND "result_publish_provider_pull_request_url" IS NULL)
          OR ("result_publish_provider_pull_request_id" IS NOT NULL
            AND length(btrim("result_publish_provider_pull_request_id")) > 0
            AND "result_publish_provider_pull_request_number" > 0
            AND length(btrim("result_publish_provider_pull_request_url")) > 0)));