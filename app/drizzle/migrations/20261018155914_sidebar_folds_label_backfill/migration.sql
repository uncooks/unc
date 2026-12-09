-- Collapsed Tasks pane labels become closed `label:<id>` folds.
INSERT INTO "user_sidebar_folds" ("user_id", "project_id", "group_key", "open")
SELECT c."user_id", l."project_id", 'label:' || c."label_id", false
FROM "user_task_label_collapsed" c
JOIN "task_labels" l ON l."id" = c."label_id"
ON CONFLICT DO NOTHING;
