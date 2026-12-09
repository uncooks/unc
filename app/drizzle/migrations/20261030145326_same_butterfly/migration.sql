CREATE TABLE "email_outbox" (
	"id" text PRIMARY KEY,
	"tag" text NOT NULL,
	"to_address" text NOT NULL,
	"subject" text NOT NULL,
	"html" text,
	"text_body" text,
	"idempotency_key" text NOT NULL UNIQUE,
	"status" text DEFAULT 'pending' NOT NULL,
	"expires_at" timestamp with time zone,
	"settled_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"due_at" timestamp with time zone,
	"claim_token" text,
	"claim_until" timestamp with time zone,
	"retry_attempts" integer DEFAULT 0 NOT NULL,
	"retry_first_failed_at" timestamp with time zone,
	"retry_not_before" timestamp with time zone,
	"retry_gave_up_at" timestamp with time zone,
	"retry_last_error" text,
	CONSTRAINT "email_outbox_status_check" CHECK ("status" IN ('pending', 'sent', 'failed', 'expired')),
	CONSTRAINT "email_outbox_settled_check" CHECK (("status" = 'pending') = ("settled_at" IS NULL)),
	CONSTRAINT "email_outbox_retry_check" CHECK ("retry_attempts" >= 0)
);
--> statement-breakpoint
CREATE INDEX "email_outbox_due_idx" ON "email_outbox" ("due_at","id") WHERE "due_at" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "email_outbox_claim_idx" ON "email_outbox" ("claim_until") WHERE "claim_until" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "email_outbox_settled_idx" ON "email_outbox" ("settled_at") WHERE "settled_at" IS NOT NULL;