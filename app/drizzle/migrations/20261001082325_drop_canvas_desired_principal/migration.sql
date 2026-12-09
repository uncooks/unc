ALTER TABLE "slack_canvas_binding_state" DROP CONSTRAINT "slack_canvas_binding_state_principal_check";--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" DROP COLUMN "desired_principal_kind";--> statement-breakpoint
ALTER TABLE "slack_canvas_binding_state" DROP COLUMN "desired_principal_id";--> statement-breakpoint
ALTER TABLE "document_binding_work" DROP CONSTRAINT "document_binding_work_kind_check", ADD CONSTRAINT "document_binding_work_kind_check" CHECK ("work_kind" IN ('provision', 'push', 'reconcile', 'cleanup', 'recover'));