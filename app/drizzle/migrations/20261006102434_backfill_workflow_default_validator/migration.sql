-- Every workflow with an active validator participant needs a default
-- validator. Nominate the sole active validator participant where no default
-- is stored. Workflows with two or more active validators keep a null default
-- until their owner picks one.
UPDATE "workflows" AS w
SET "default_validator_role_id" = v."role_id"
FROM (
  SELECT wr."workflow_id", min(wr."role_id") AS "role_id"
  FROM "workflow_roles" AS wr
  JOIN "roles" AS r ON r."id" = wr."role_id"
  WHERE r."is_validator" AND r."deleted_at" IS NULL
  GROUP BY wr."workflow_id"
  HAVING count(*) = 1
) AS v
WHERE w."id" = v."workflow_id" AND w."default_validator_role_id" IS NULL;
