UPDATE runtimes AS r
SET account_id = a.id
FROM accounts AS a
WHERE r.owner_type = 'account' AND r.owner_id = a.id;
--> statement-breakpoint
UPDATE runtimes AS r
SET account_id = m.organization_id, assignee_user_id = m.user_id
FROM members AS m
WHERE r.owner_type = 'user'
  AND m.organization_id = r.scoped_account_id
  AND m.user_id = r.owner_id;
--> statement-breakpoint
DO $$
DECLARE affected record;
BEGIN
  FOR affected IN SELECT id FROM runtimes ORDER BY id LOOP
    PERFORM unc_dirty_loop_seeds(jsonb_build_object('runtimeId', affected.id));
  END LOOP;
END;
$$;
