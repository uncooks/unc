-- Keep the newest pending invitation per (organization, email) so the
-- pending-only unique index can be created; older duplicates become revoked.
UPDATE "invitations" AS i
SET "status" = 'revoked'
FROM (
  SELECT "id",
    row_number() OVER (
      PARTITION BY "organization_id", "email"
      ORDER BY "created_at" DESC, "id" DESC
    ) AS rn
  FROM "invitations"
  WHERE "status" = 'pending'
) AS ranked
WHERE i."id" = ranked."id" AND ranked.rn > 1;
