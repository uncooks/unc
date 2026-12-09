-- The retry scan skips retired agents, so their retry marker can never fire: clear it.
UPDATE "agents" SET "retry_not_before" = NULL, "retry_reason" = NULL
WHERE "stop_reason" = 'retired' AND "intentional_stop_at" IS NOT NULL AND "retry_not_before" IS NOT NULL;--> statement-breakpoint
-- Retention claims only episodes with a deadline: give every ended, unarmed, not
-- given-up episode the standard endedAt + 30 days.
UPDATE "poll_guardrail_episodes" SET "retention_due_at" = "ended_at" + interval '30 days'
WHERE "ended_at" IS NOT NULL AND "retention_due_at" IS NULL AND "retention_retry_gave_up_at" IS NULL;
