ALTER TABLE "projects" DROP CONSTRAINT "projects_hub_check", ADD CONSTRAINT "projects_hub_check" CHECK (NOT "is_hub" OR (
        "repo_url" IS NULL AND "default_branch" IS NULL
        AND "git_provider" IS NULL));