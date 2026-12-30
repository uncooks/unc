ALTER TABLE "project_git_remotes" DROP CONSTRAINT "project_git_remotes_state_check", ADD CONSTRAINT "project_git_remotes_state_check" CHECK ("state" IN ('attached','retiring','retired','quarantined')
      AND (NOT "is_default" OR "state" = 'attached')
      AND ("state" <> 'attached' OR "forge_repo_id" IS NOT NULL));