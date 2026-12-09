ALTER TABLE "task_channels" ADD COLUMN "manual" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "task_channels" ADD COLUMN "attached_by_user_id" text;--> statement-breakpoint
ALTER TABLE "todos" ADD COLUMN "channel_attachment" jsonb;--> statement-breakpoint
DROP INDEX "task_channels_logical_key_uidx";--> statement-breakpoint
CREATE UNIQUE INDEX "task_channels_logical_key_uidx" ON "task_channels" ("task_id","logical_key") WHERE NOT ("manual" AND "status" = 'closed' AND "closed_reason" IS NOT DISTINCT FROM 'detached');--> statement-breakpoint
ALTER TABLE "task_channels" ADD CONSTRAINT "task_channels_attached_by_user_id_users_id_fkey" FOREIGN KEY ("attached_by_user_id") REFERENCES "users"("id") ON DELETE SET NULL;--> statement-breakpoint
ALTER TABLE "todos" ADD CONSTRAINT "todos_channel_attachment_scope_chk" CHECK ("channel_attachment" IS NULL OR ("kind" = 'question' AND "target_type" = 'user' AND "document_access" IS NULL));