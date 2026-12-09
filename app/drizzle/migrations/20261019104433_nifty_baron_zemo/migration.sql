CREATE TABLE "git_review_requests" (
	"project_id" text,
	"repo_url" text,
	"pr_number" integer,
	"link_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "git_review_requests_pkey" PRIMARY KEY("project_id","repo_url","pr_number","link_id")
);
--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD COLUMN "credential_reissue_of" text;--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_credential_reissue_of_key" UNIQUE("credential_reissue_of");--> statement-breakpoint
ALTER TABLE "git_push_requests" ADD CONSTRAINT "git_push_requests_6G51NYwJ07U2_fkey" FOREIGN KEY ("credential_reissue_of") REFERENCES "git_push_requests"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "git_review_requests" ADD CONSTRAINT "git_review_requests_project_id_projects_id_fkey" FOREIGN KEY ("project_id") REFERENCES "projects"("id") ON DELETE CASCADE;