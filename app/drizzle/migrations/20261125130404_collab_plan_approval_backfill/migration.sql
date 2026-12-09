-- A collab with plan approval on starts in planning. Collab loop revisions and
-- direct-start collab setup drafts keep starting directly: their approval is
-- off until a member turns it on.
UPDATE "project_loop_revisions"
SET "config" = jsonb_set("config", '{requirePlanApproval}', 'false'::jsonb)
WHERE "workflow_kind" = 'collab' AND "config"->>'requirePlanApproval' = 'true';
--> statement-breakpoint
UPDATE "tasks" t
SET "require_plan_approval" = false,
  "execution_policy" = jsonb_set(t."execution_policy", '{planApproval}', 'false'::jsonb)
FROM "task_states" s
WHERE s."task_id" = t."id"
  AND s."phase" = 'setup'
  AND t."kind" = 'collab'
  AND t."execution_policy"->>'startMode' = 'direct'
  AND (t."execution_policy"->>'planApproval')::boolean;
