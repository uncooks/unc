-- Mark accepted Slack question obligations that have no completion evidence.
-- Evidence is a Slack question todo on the same ref, open or completed, whose
-- messageTs is at or after the accepted message's ts.
UPDATE "inbound_provider_messages" AS m
SET "question_obligation_pending_at" = e."created_at"
FROM "events" AS e
WHERE e."task_id" = m."task_id"
  AND e."dedupe_key" = 'slack-inbound-accepted:' || m."marker_event_id"
  AND e."event_type" = 'SlackInboundDeliveryAccepted'
  AND m."addressed"
  AND m."sender_trust" = 'principal'
  AND m."question_obligation_pending_at" IS NULL
  AND NOT EXISTS (
    SELECT 1
    FROM "todos" AS t
    WHERE t."task_id" = m."task_id"
      AND t."kind" = 'question'
      AND t."webhook_comment_ref"->>'provider' = 'slack'
      AND t."webhook_comment_ref"->>'refId' = m."source_ref_id"
      AND CASE
        WHEN t."webhook_comment_ref"->>'messageTs' ~ '^[0-9]+(\.[0-9]+)?$'
          AND m."message_ts" ~ '^[0-9]+(\.[0-9]+)?$'
        THEN (t."webhook_comment_ref"->>'messageTs')::numeric >= m."message_ts"::numeric
        ELSE false
      END
  );
