ALTER TABLE "agents" ADD COLUMN "stranded_repair_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "stranded_repair_claim_token" text;--> statement-breakpoint
ALTER TABLE "agents" ADD COLUMN "stranded_repair_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_next_attempt_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_claim_token" text;--> statement-breakpoint
ALTER TABLE "dev_task_terminal_notifications" ADD COLUMN "coordinator_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_repair_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_repair_claim_token" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "followup_repair_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "deadline_claim_token" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "deadline_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_at" timestamp with time zone DEFAULT now();--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_claim_token" text;--> statement-breakpoint
ALTER TABLE "owner_notification_intents" ADD COLUMN "materialize_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_claim_token" text;--> statement-breakpoint
ALTER TABLE "poll_guardrail_episodes" ADD COLUMN "retention_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD COLUMN "claim_token" text;--> statement-breakpoint
ALTER TABLE "result_input_invalidation_intents" ADD COLUMN "claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_claim_token" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "review_notify_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_claim_token" text;--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "condition_check_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_claim_token" text;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD COLUMN "condition_check_claim_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_claim_token" text;--> statement-breakpoint
ALTER TABLE "validation_rounds" ADD COLUMN "repair_claim_until" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "agents_stranded_repair_at_idx" ON "agents" ("stranded_repair_at","id") WHERE "stranded_repair_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "agents_stranded_repair_claim_idx" ON "agents" ("stranded_repair_claim_until") WHERE "stranded_repair_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "dev_task_terminal_notifications_coordinator_next_attempt_at_idx" ON "dev_task_terminal_notifications" ("coordinator_next_attempt_at","id") WHERE "coordinator_next_attempt_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "dev_task_terminal_notifications_coordinator_claim_idx" ON "dev_task_terminal_notifications" ("coordinator_claim_until") WHERE "coordinator_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_followup_repair_at_idx" ON "events" ("followup_repair_at","id") WHERE "followup_repair_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "events_followup_repair_claim_idx" ON "events" ("followup_repair_claim_until") WHERE "followup_repair_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "git_push_requests_deadline_claim_idx" ON "git_push_requests" ("deadline_claim_until") WHERE "deadline_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "owner_notification_intents_materialize_at_idx" ON "owner_notification_intents" ("materialize_at","id") WHERE "materialize_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "owner_notification_intents_materialize_claim_idx" ON "owner_notification_intents" ("materialize_claim_until") WHERE "materialize_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_retention_due_at_idx" ON "poll_guardrail_episodes" ("retention_due_at","id") WHERE "retention_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "poll_guardrail_episodes_retention_claim_idx" ON "poll_guardrail_episodes" ("retention_claim_until") WHERE "retention_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "result_input_invalidation_intents_claim_idx" ON "result_input_invalidation_intents" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_review_notify_due_at_idx" ON "tasks" ("review_notify_due_at","id") WHERE "review_notify_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_review_notify_claim_idx" ON "tasks" ("review_notify_claim_until") WHERE "review_notify_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_condition_check_due_at_idx" ON "tasks" ("condition_check_due_at","id") WHERE "condition_check_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "tasks_condition_check_claim_idx" ON "tasks" ("condition_check_claim_until") WHERE "condition_check_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_condition_check_at_idx" ON "user_notifications" ("condition_check_at","id") WHERE "condition_check_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "user_notifications_condition_check_claim_idx" ON "user_notifications" ("condition_check_claim_until") WHERE "condition_check_claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "validation_rounds_repair_due_at_idx" ON "validation_rounds" ("repair_due_at","id") WHERE "repair_due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "validation_rounds_repair_claim_idx" ON "validation_rounds" ("repair_claim_until") WHERE "repair_claim_until" IS NOT NULL;