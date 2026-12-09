UPDATE events SET followup_repair_at = date_trunc('milliseconds', now())
WHERE followup_input_enqueued_at IS NULL
  AND payload->'followupIntent'->>'kind' = 'closed_success_followup';
--> statement-breakpoint
UPDATE owner_notification_intents SET materialize_at = date_trunc('milliseconds', now()) WHERE consumed_at IS NULL;
--> statement-breakpoint
UPDATE validation_rounds SET repair_due_at = date_trunc('milliseconds', now()) WHERE status = 'running';
--> statement-breakpoint
UPDATE dev_task_terminal_notifications SET coordinator_next_attempt_at = date_trunc('milliseconds', now())
WHERE terminal_status IS NOT NULL AND coordinator_delivered_at IS NULL AND coordinator_undeliverable_reason IS NULL;
--> statement-breakpoint
UPDATE tasks t SET review_notify_due_at = date_trunc('milliseconds', now())
FROM task_states s WHERE s.task_id = t.id AND s.phase = 'assess' AND s.assess_mode = 'deliverable' AND t.ci_green_notified_at IS NULL;
--> statement-breakpoint
UPDATE tasks SET condition_check_due_at = date_trunc('milliseconds', now());
--> statement-breakpoint
UPDATE user_notifications SET condition_check_at = date_trunc('milliseconds', now()) WHERE state = 'pending';
--> statement-breakpoint
WITH ranked AS (
  SELECT id, ended_at, row_number() OVER (PARTITION BY agent_id ORDER BY ended_at DESC, id DESC) AS rank
  FROM poll_guardrail_episodes WHERE ended_at IS NOT NULL
) UPDATE poll_guardrail_episodes e
SET retention_due_at = CASE WHEN r.rank > 100 THEN date_trunc('milliseconds', now()) ELSE r.ended_at + interval '30 days' END
FROM ranked r WHERE e.id = r.id;
--> statement-breakpoint
UPDATE agents SET stranded_repair_at = date_trunc('milliseconds', now()) WHERE runtime_id IS NULL;
--> statement-breakpoint
UPDATE runtimes SET safety_check_at = date_trunc('milliseconds', now()) WHERE safety_check_at IS NULL;
