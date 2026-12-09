ALTER TABLE "integration_inbox_deliveries" RENAME COLUMN "selected_template_id" TO "selected_loop_id";--> statement-breakpoint
ALTER TABLE "integration_inbox_deliveries" RENAME COLUMN "events_template_id" TO "events_loop_id";--> statement-breakpoint
ALTER TABLE "project_api_keys" RENAME COLUMN "template_id" TO "loop_id";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME COLUMN "template_id" TO "loop_id";--> statement-breakpoint
ALTER TABLE "project_subscriptions" RENAME COLUMN "template_id" TO "loop_id";--> statement-breakpoint
ALTER TABLE "task_channels" RENAME COLUMN "template_revision_id" TO "loop_revision_id";--> statement-breakpoint
ALTER TABLE "task_subscriptions" RENAME COLUMN "template_id" TO "loop_id";--> statement-breakpoint
ALTER TABLE "task_subscriptions" RENAME COLUMN "template_revision_id" TO "loop_revision_id";--> statement-breakpoint
ALTER TABLE "tasks" RENAME COLUMN "template_revision_id" TO "loop_revision_id";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_create_setup_check" TO "project_loop_revisions_create_setup_check";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_workflow_kind_check" TO "project_loop_revisions_workflow_kind_check";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_config_action_check" TO "project_loop_revisions_config_action_check";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_number_check" TO "project_loop_revisions_number_check";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_runtime_routing_check" TO "project_loop_revisions_runtime_routing_check";--> statement-breakpoint
ALTER INDEX "integration_inbox_deliveries_template_idx" RENAME TO "integration_inbox_deliveries_loop_idx";--> statement-breakpoint
ALTER INDEX "integration_template_seed_demands_target_tx_uidx" RENAME TO "integration_loop_seed_demands_target_tx_uidx";--> statement-breakpoint
ALTER INDEX "project_api_keys_template_id_idx" RENAME TO "project_api_keys_loop_id_idx";--> statement-breakpoint
ALTER INDEX "project_template_revisions_number_uidx" RENAME TO "project_loop_revisions_number_uidx";--> statement-breakpoint
ALTER INDEX "project_template_revisions_project_idx" RENAME TO "project_loop_revisions_project_idx";--> statement-breakpoint
ALTER INDEX "project_template_revisions_workflow_idx" RENAME TO "project_loop_revisions_workflow_idx";--> statement-breakpoint
ALTER INDEX "project_templates_system_key_uidx" RENAME TO "project_loops_system_key_uidx";--> statement-breakpoint
ALTER INDEX "project_templates_priority_idx" RENAME TO "project_loops_priority_idx";--> statement-breakpoint
ALTER INDEX "project_subscriptions_template_uidx" RENAME TO "project_subscriptions_loop_uidx";--> statement-breakpoint
ALTER INDEX "task_subscriptions_template_idx" RENAME TO "task_subscriptions_loop_idx";--> statement-breakpoint
ALTER TABLE "integration_loop_seed_demands" RENAME CONSTRAINT "integration_template_seed_demands_project_id_projects_id_fkey" TO "integration_loop_seed_demands_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "integration_loop_seed_states" RENAME CONSTRAINT "integration_template_seed_states_project_id_projects_id_fkey" TO "integration_loop_seed_states_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "project_api_keys" RENAME CONSTRAINT "project_api_keys_template_id_project_templates_id_fkey" TO "project_api_keys_loop_id_project_loops_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_roN4I65haNO0_fkey" TO "project_loop_revisions_roN4I65haNO0_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_project_id_projects_id_fkey" TO "project_loop_revisions_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_workflow_id_workflows_id_fkey" TO "project_loop_revisions_workflow_id_workflows_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_queue_id_queues_id_fkey" TO "project_loop_revisions_queue_id_queues_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_run_as_user_id_users_id_fkey" TO "project_loop_revisions_run_as_user_id_users_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_label_id_task_labels_id_fkey" TO "project_loop_revisions_label_id_task_labels_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_created_by_users_id_fkey" TO "project_loop_revisions_created_by_users_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loops" RENAME CONSTRAINT "project_templates_account_id_accounts_id_fkey" TO "project_loops_account_id_accounts_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loops" RENAME CONSTRAINT "project_templates_project_id_projects_id_fkey" TO "project_loops_project_id_projects_id_fkey";--> statement-breakpoint
ALTER TABLE "project_loops" RENAME CONSTRAINT "project_templates_PUAw68Z14svf_fkey" TO "project_loops_PUAw68Z14svf_fkey";--> statement-breakpoint
ALTER TABLE "project_loops" RENAME CONSTRAINT "project_templates_created_by_users_id_fkey" TO "project_loops_created_by_users_id_fkey";--> statement-breakpoint
ALTER TABLE "project_subscriptions" RENAME CONSTRAINT "project_subscriptions_template_id_project_templates_id_fkey" TO "project_subscriptions_loop_id_project_loops_id_fkey";--> statement-breakpoint
ALTER TABLE "task_subscriptions" RENAME CONSTRAINT "task_subscriptions_template_id_project_templates_id_fkey" TO "task_subscriptions_loop_id_project_loops_id_fkey";--> statement-breakpoint
ALTER TABLE "tasks" RENAME CONSTRAINT "tasks_template_revision_id_project_template_revisions_id_fkey" TO "tasks_loop_revision_id_project_loop_revisions_id_fkey";--> statement-breakpoint
ALTER TABLE "integration_loop_seed_demands" RENAME CONSTRAINT "integration_template_seed_demands_pkey" TO "integration_loop_seed_demands_pkey";--> statement-breakpoint
ALTER TABLE "integration_loop_seed_states" RENAME CONSTRAINT "integration_template_seed_states_pkey" TO "integration_loop_seed_states_pkey";--> statement-breakpoint
ALTER TABLE "project_loop_revisions" RENAME CONSTRAINT "project_template_revisions_pkey" TO "project_loop_revisions_pkey";--> statement-breakpoint
ALTER TABLE "project_loops" RENAME CONSTRAINT "project_templates_pkey" TO "project_loops_pkey";--> statement-breakpoint
ALTER TABLE "project_loops" RENAME CONSTRAINT "project_templates_project_id_id_unique" TO "project_loops_project_id_id_unique";