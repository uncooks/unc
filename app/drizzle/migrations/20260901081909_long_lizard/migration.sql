CREATE TABLE "notice_dismissals" (
	"user_id" text,
	"notice_key" text,
	"fingerprint" text NOT NULL,
	"muted_until" timestamp with time zone NOT NULL,
	CONSTRAINT "notice_dismissals_pkey" PRIMARY KEY("user_id","notice_key")
);
--> statement-breakpoint
ALTER TABLE "notice_dismissals" ADD CONSTRAINT "notice_dismissals_user_id_users_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE;