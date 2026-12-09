ALTER TABLE "secrets" ADD COLUMN "bind_purpose" text;--> statement-breakpoint
ALTER TABLE "secrets" ADD COLUMN "bind_target" text;--> statement-breakpoint
ALTER TABLE "secrets" ADD COLUMN "bind_label" text;--> statement-breakpoint
ALTER TABLE "secrets" ADD CONSTRAINT "secrets_binding_check" CHECK (("bind_purpose" IS NULL AND "bind_target" IS NULL AND "bind_label" IS NULL) OR ("bind_purpose" IS NOT NULL AND "bind_target" IS NOT NULL AND "bind_label" IS NOT NULL));