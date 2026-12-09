ALTER TABLE "forge_ci_head_states" ADD COLUMN "pending_fingerprint" text;--> statement-breakpoint
ALTER TABLE "forge_ci_head_states" ADD COLUMN "pending_since" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "artifacts_forge_head_sha_idx" ON "artifacts" (lower(CASE WHEN "type" = 'pr' THEN "ref_data"->>'headSha' ELSE "ref_data"->>'sha' END)) WHERE "type" IN ('pr', 'branch-pushed');--> statement-breakpoint
CREATE INDEX "artifacts_pr_number_idx" ON "artifacts" ("pr_number") WHERE "type" = 'pr';