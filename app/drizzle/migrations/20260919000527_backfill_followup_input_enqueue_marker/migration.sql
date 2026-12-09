UPDATE "events" AS "source"
SET "followup_input_enqueued_at" = "pending"."created_at"
FROM "pending_agent_inputs" AS "pending"
WHERE "pending"."task_id" = "source"."task_id"
  AND "pending"."triggering_event_id" = "source"."id"
  AND "source"."followup_input_enqueued_at" IS NULL
  AND "source"."payload"->'followupIntent'->>'kind' = 'closed_success_followup';--> statement-breakpoint

UPDATE "events" AS "source"
SET "followup_input_enqueued_at" = "reopened"."created_at"
FROM "events" AS "reopened"
WHERE "reopened"."task_id" = "source"."task_id"
  AND "reopened"."event_type" = 'TaskReopened'
  AND "reopened"."dedupe_key" = 'successful-followup:input:' || "source"."id"
  AND "source"."followup_input_enqueued_at" IS NULL
  AND "source"."payload"->'followupIntent'->>'kind' = 'closed_success_followup';
