ALTER TABLE "slack_question_card_renders" DROP CONSTRAINT "slack_question_card_renders_3S7vJnkpwyia_fkey";--> statement-breakpoint
ALTER TABLE "todos" DROP CONSTRAINT "todos_question_channel_id_task_channels_id_fkey";--> statement-breakpoint
DROP TABLE "slack_question_card_projections";--> statement-breakpoint
DROP TABLE "slack_question_card_renders";--> statement-breakpoint
ALTER TABLE "integration_receipts" DROP CONSTRAINT "integration_receipts_idempotency_pair_check";--> statement-breakpoint
DROP INDEX "accounts_slug_idx";--> statement-breakpoint
DROP INDEX "artifacts_task_legacy_seq_uidx";--> statement-breakpoint
DROP INDEX "integration_receipts_idempotency_uidx";--> statement-breakpoint
DROP INDEX "todos_question_channel_id_idx";--> statement-breakpoint
ALTER TABLE "artifacts" DROP COLUMN "ci_retry_head_sha";--> statement-breakpoint
ALTER TABLE "artifacts" DROP COLUMN "legacy_task_seq";--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" DROP COLUMN "decision_posted_at";--> statement-breakpoint
ALTER TABLE "integration_receipts" DROP COLUMN "idempotency_scope";--> statement-breakpoint
ALTER TABLE "integration_receipts" DROP COLUMN "idempotency_key";--> statement-breakpoint
ALTER TABLE "todos" DROP COLUMN "question_channel_id";--> statement-breakpoint
DROP TYPE "webhook_auth_mode";