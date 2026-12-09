CREATE TABLE "account_keys" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"public_key" text NOT NULL,
	"private_key_wrapped" text NOT NULL,
	"status" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "account_keys_status_check" CHECK ("status" IN ('active', 'retiring'))
);
--> statement-breakpoint
CREATE TABLE "secrets" (
	"id" text PRIMARY KEY,
	"account_id" text NOT NULL,
	"scope" text NOT NULL,
	"scope_id" text NOT NULL,
	"name" text NOT NULL,
	"kid" text NOT NULL,
	"ciphertext" text NOT NULL,
	"last4" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "secrets_scope_check" CHECK ("scope" IN ('account', 'project', 'runtime'))
);
--> statement-breakpoint
ALTER TABLE "runtimes" ADD COLUMN "admission_ordinal" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "account_keys_active_uidx" ON "account_keys" ("account_id") WHERE "status" = 'active';--> statement-breakpoint
CREATE INDEX "account_keys_account_idx" ON "account_keys" ("account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "secrets_scope_name_uidx" ON "secrets" ("scope","scope_id","name");--> statement-breakpoint
CREATE INDEX "secrets_account_idx" ON "secrets" ("account_id");--> statement-breakpoint
CREATE INDEX "secrets_kid_idx" ON "secrets" ("kid");--> statement-breakpoint
ALTER TABLE "account_keys" ADD CONSTRAINT "account_keys_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_account_id_accounts_id_fkey" FOREIGN KEY ("account_id") REFERENCES "accounts"("id") ON DELETE CASCADE;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_kid_account_keys_id_fkey" FOREIGN KEY ("kid") REFERENCES "account_keys"("id") ON DELETE RESTRICT;