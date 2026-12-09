ALTER TABLE "project_models" RENAME COLUMN "model" TO "model_match";--> statement-breakpoint
ALTER TABLE "project_models" DROP CONSTRAINT "project_models_model_check";--> statement-breakpoint
ALTER INDEX "project_models_project_model_uidx" RENAME TO "project_models_project_model_match_uidx";--> statement-breakpoint
ALTER TABLE "project_models" ADD CONSTRAINT "project_models_model_match_check" CHECK (char_length("model_match") <= 255 AND "model_match" = btrim("model_match"));