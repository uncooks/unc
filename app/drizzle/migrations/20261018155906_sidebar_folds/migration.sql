CREATE TABLE "user_sidebar_folds" (
	"user_id" text,
	"project_id" text,
	"group_key" text,
	"open" boolean NOT NULL,
	CONSTRAINT "user_sidebar_folds_pkey" PRIMARY KEY("user_id","project_id","group_key")
);
--> statement-breakpoint
ALTER TABLE "user_sidebar_folds" ADD CONSTRAINT "user_sidebar_folds_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_sidebar_folds" ADD CONSTRAINT "user_sidebar_folds_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;