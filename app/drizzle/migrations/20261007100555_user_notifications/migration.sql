CREATE TABLE "user_notifications" (
	"id" text PRIMARY KEY,
	"user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"task_id" text NOT NULL,
	"severity" text NOT NULL,
	"category" text NOT NULL,
	"subject_ref" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"url" text NOT NULL,
	"state" text DEFAULT 'pending' NOT NULL,
	"push_due_at" timestamp with time zone NOT NULL,
	"push_status" text DEFAULT 'queued' NOT NULL,
	"push_attempts" integer DEFAULT 0 NOT NULL,
	"push_claim_token" text,
	"push_claimed_until" timestamp with time zone,
	"push_last_error" text,
	"pushed_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "user_notifications_attempts_check" CHECK ("push_attempts" >= 0 AND "push_attempts" <= 5),
	CONSTRAINT "user_notifications_lease_check" CHECK (("push_claim_token" IS NULL) = ("push_claimed_until" IS NULL)),
	CONSTRAINT "user_notifications_state_check" CHECK ("state" IN ('pending','acked','resolved')),
	CONSTRAINT "user_notifications_severity_check" CHECK ("severity" IN ('amber','green','red')),
	CONSTRAINT "user_notifications_push_status_check" CHECK ("push_status" IN ('queued','sent','suppressed','failed'))
);
--> statement-breakpoint
ALTER TABLE "tasks" ADD COLUMN "red_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ALTER COLUMN "notification_prefs" SET DEFAULT '{"question":true,"planApproval":true,"taskReview":true,"taskErrored":true,"goalReached":true,"goalInput":true,"goalMilestone":true}';--> statement-breakpoint
CREATE INDEX "tasks_red_notification_missing_idx" ON "tasks" ("id") WHERE "red_notified_at" IS NULL;--> statement-breakpoint
CREATE INDEX "tasks_red_notification_set_idx" ON "tasks" ("id") WHERE "red_notified_at" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "user_notifications_pending_episode_idx" ON "user_notifications" ("user_id","task_id","severity") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "user_notifications_user_state_idx" ON "user_notifications" ("user_id","state");--> statement-breakpoint
CREATE INDEX "user_notifications_pending_subject_idx" ON "user_notifications" ("subject_ref") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "user_notifications_pending_reconcile_idx" ON "user_notifications" ("id") WHERE "state" = 'pending';--> statement-breakpoint
CREATE INDEX "user_notifications_push_due_idx" ON "user_notifications" ("push_due_at","id") WHERE "state" = 'pending' AND "push_status" = 'queued';--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "user_notifications" ADD CONSTRAINT "user_notifications_task_id_tasks_id_fkey" FOREIGN KEY ("task_id") REFERENCES "tasks"("id") ON DELETE CASCADE;