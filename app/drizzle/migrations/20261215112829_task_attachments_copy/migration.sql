-- Writers must remain stopped through the post-SQL origin classification.
-- Document attachment IDs are durable evidence used by notices and events.
INSERT INTO "task_attachments" (
  "id", "account_id", "task_project_id", "task_id", "source_project_id", "kind",
  "origin_pending", "created_at", "updated_at", "revoked_at", "document_id",
  "role", "agent_access", "consumed_revision_id", "first_consumed_revision_id",
  "granted_by_user_id", "granted_by_agent_id", "revoked_by_user_id", "revoked_by_agent_id"
)
SELECT
  "id", "account_id", "task_project_id", "task_id", "document_project_id", 'document',
  "revoked_at" IS NULL, "created_at", "updated_at", "revoked_at", "document_id",
  "role", "agent_access", "consumed_revision_id", "first_consumed_revision_id",
  "granted_by_user_id", "granted_by_agent_id", "revoked_by_user_id", "revoked_by_agent_id"
FROM "task_document_attachments";--> statement-breakpoint

-- Legacy wireframe associations are local participation, not read-only citations.
INSERT INTO "task_attachments" (
  "id", "account_id", "task_project_id", "task_id", "source_project_id", "kind",
  "origin_pending", "created_at", "updated_at", "wireframe_id", "wireframe_role"
)
SELECT
  gen_random_uuid()::text, p."account_id", w."project_id", w."task_id", w."project_id", 'wireframe',
  true, w."first_associated_at", w."first_associated_at", w."wireframe_id", 'participation'
FROM "task_wireframe_attachments" w
JOIN "projects" p ON p."id" = w."project_id";
