ALTER TABLE "projects" DROP CONSTRAINT "projects_hub_check";--> statement-breakpoint
ALTER TABLE "projects" DROP COLUMN "is_hub";--> statement-breakpoint
ALTER TABLE "onboarding_progress" ALTER COLUMN "draft" SET DEFAULT '{"substep":"repository","source":"pat","integrationId":"","connectRepository":true,"slug":"","repoUrl":"","defaultBranch":"main","gitProvider":"github"}';