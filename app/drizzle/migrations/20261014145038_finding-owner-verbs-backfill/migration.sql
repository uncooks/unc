UPDATE "validation_findings" SET "decision" = 'reject' WHERE "decision" = 'overrule';--> statement-breakpoint
UPDATE "validation_findings" SET "decision" = 'answer' WHERE "decision" = 'approve_change';--> statement-breakpoint
UPDATE "validation_findings" SET "closed_reason" = 'rejected' WHERE "closed_reason" = 'overruled';--> statement-breakpoint
UPDATE "finding_decisions" SET "decision" = 'reject' WHERE "decision" = 'overrule';--> statement-breakpoint
UPDATE "finding_decisions" SET "decision" = 'answer' WHERE "decision" = 'approve_change';
