INSERT INTO task_participants (task_id, user_id, role)
SELECT id, created_by, 'owner' FROM tasks
ON CONFLICT DO NOTHING;
