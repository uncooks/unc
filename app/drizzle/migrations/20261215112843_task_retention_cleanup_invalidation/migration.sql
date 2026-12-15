-- Exclude new owners between the backfill snapshot and installation of the seed triggers.
LOCK TABLE projects, tasks IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO task_retention_guards (kind, owner_id)
SELECT 'project', id FROM projects
UNION ALL
SELECT 'task', id FROM tasks
ON CONFLICT DO NOTHING;
--> statement-breakpoint
CREATE FUNCTION task_retention_seed_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  -- The conflict update serializes a recreated owner with the orphan reaper.
  INSERT INTO task_retention_guards (kind, owner_id) VALUES (TG_ARGV[0], NEW.id)
  ON CONFLICT (kind, owner_id) DO UPDATE SET owner_id = EXCLUDED.owner_id;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION task_retention_retire_guard() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  INSERT INTO task_retention_retired_guards (kind, owner_id) VALUES (TG_ARGV[0], OLD.id)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER a_task_retention_seed_guard AFTER INSERT ON tasks
FOR EACH ROW EXECUTE FUNCTION task_retention_seed_guard('task');
--> statement-breakpoint
CREATE TRIGGER a_task_retention_seed_guard AFTER INSERT ON projects
FOR EACH ROW EXECUTE FUNCTION task_retention_seed_guard('project');
--> statement-breakpoint
CREATE TRIGGER task_retention_retire_guard AFTER DELETE ON tasks
FOR EACH ROW EXECUTE FUNCTION task_retention_retire_guard('task');
--> statement-breakpoint
CREATE TRIGGER task_retention_retire_guard AFTER DELETE ON projects
FOR EACH ROW EXECUTE FUNCTION task_retention_retire_guard('project');
--> statement-breakpoint

-- Every relevant writer takes a waiting SHARE lock, even when there are no
-- claims yet. Enrollment takes the exact same rows UPDATE NOWAIT, after
-- acquiring its primary data locks. Ordinary task writers never lock a project
-- guard. No ordinary owner row is locked in the lookup after the guards.
CREATE FUNCTION task_retention_invalidate(
  task_ids text[],
  project_ids text[] DEFAULT ARRAY[]::text[],
  prior_owner text DEFAULT NULL,
  prior_token text DEFAULT NULL
) RETURNS void LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  expected integer;
  acquired integer;
  target record;
BEGIN
  SELECT coalesce(array_agg(DISTINCT id), ARRAY[]::text[]) INTO task_ids
  FROM unnest(task_ids) AS i(id) WHERE id IS NOT NULL;
  SELECT coalesce(array_agg(DISTINCT id), ARRAY[]::text[]) INTO project_ids
  FROM unnest(project_ids) AS i(id) WHERE id IS NOT NULL;
  expected := cardinality(task_ids) + cardinality(project_ids);
  IF expected = 0 THEN
    RETURN;
  END IF;
  -- A VOLATILE function can take a fresh statement snapshot only at READ COMMITTED.
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'task retention dependency writes require READ COMMITTED';
  END IF;
  SELECT count(*) INTO acquired
  FROM (
    SELECT g.kind, g.owner_id
    FROM (
      SELECT 'project' AS kind, unnest(project_ids) AS owner_id
      UNION ALL
      SELECT 'task' AS kind, unnest(task_ids) AS owner_id
    ) AS endpoint JOIN task_retention_guards g USING (kind, owner_id)
    ORDER BY g.kind, g.owner_id
    FOR SHARE OF g
  ) AS locked;
  IF acquired <> expected THEN
    RAISE EXCEPTION 'task retention guard missing for a dependency endpoint';
  END IF;

  -- This is a separate, fresh READ COMMITTED lookup after the waiting lock.
  -- Reusing the triggering statement snapshot can miss a newly enrolled
  -- claim when the statement began before enrollment committed.
  FOR target IN
    SELECT owner_id, token FROM (
      SELECT prior_owner AS owner_id, prior_token AS token WHERE prior_owner IS NOT NULL
      UNION
      SELECT coalesce(c.lease_owner_task_id, c.task_id), c.token
      FROM task_retention_claims c
      WHERE prior_owner IS NULL AND c.task_id = ANY(task_ids)
      UNION
      SELECT coalesce(c.lease_owner_task_id, c.task_id), c.token
      FROM tasks t JOIN task_retention_claims c ON c.task_id = t.id
      WHERE t.project_id = ANY(project_ids)
    ) AS owners
    ORDER BY owner_id, token
  LOOP
    UPDATE task_retention_cleanup_witnesses SET dirty = true
    WHERE owner_id = target.owner_id AND token = target.token AND NOT dirty;
  END LOOP;
END;
$$;
--> statement-breakpoint

CREATE FUNCTION task_retention_track_project() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    PERFORM task_retention_invalidate(ARRAY[]::text[], ARRAY[OLD.id, NEW.id]);
    RETURN NEW;
  END IF;
  PERFORM task_retention_invalidate(ARRAY[]::text[], ARRAY[OLD.id]);
  RETURN OLD;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION task_retention_track_account_teardown() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  PERFORM task_retention_invalidate(ARRAY[]::text[], ARRAY(SELECT id FROM projects WHERE account_id = OLD.id));
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_retention_project_policy BEFORE UPDATE ON projects FOR EACH ROW
WHEN ((OLD.id, OLD.account_id, OLD.task_data_retention_days, OLD.canvas_deletion_started_at, OLD.repo_url)
   IS DISTINCT FROM
      (NEW.id, NEW.account_id, NEW.task_data_retention_days, NEW.canvas_deletion_started_at, NEW.repo_url))
EXECUTE FUNCTION task_retention_track_project();
--> statement-breakpoint
CREATE TRIGGER task_retention_project_delete BEFORE DELETE ON projects FOR EACH ROW
EXECUTE FUNCTION task_retention_track_project();
--> statement-breakpoint
CREATE TRIGGER task_retention_account_teardown BEFORE UPDATE ON accounts FOR EACH ROW
WHEN (OLD.deletion_started_at IS DISTINCT FROM NEW.deletion_started_at)
EXECUTE FUNCTION task_retention_track_account_teardown();
--> statement-breakpoint
CREATE TRIGGER task_retention_account_delete BEFORE DELETE ON accounts FOR EACH ROW
EXECUTE FUNCTION task_retention_track_account_teardown();
--> statement-breakpoint

-- Hold the owner identity stable while resolving an indirect edge. Item
-- writers normally hold the task/Result/attempt prefix already; NOWAIT makes
-- an out-of-order writer fail rather than deadlock with that prefix.
CREATE FUNCTION task_retention_attempt_owners(ids text[]) RETURNS text[] LANGUAGE sql VOLATILE AS $$
  SELECT ARRAY(SELECT a.task_id FROM result_attempts a WHERE a.id = ANY(ids)
               ORDER BY a.id FOR KEY SHARE OF a NOWAIT);
$$;
--> statement-breakpoint
CREATE FUNCTION task_retention_result_owners(ids text[]) RETURNS text[] LANGUAGE sql VOLATILE AS $$
  SELECT ARRAY(SELECT r.task_id FROM task_results r WHERE r.id = ANY(ids)
               ORDER BY r.id FOR KEY SHARE OF r NOWAIT);
$$;
--> statement-breakpoint

CREATE FUNCTION task_retention_track_task() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  ids text[] := ARRAY[]::text[];
  attempts text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    ids := ARRAY[OLD.id, OLD.goal_task_id];
    attempts := ARRAY[OLD.replacement_source_attempt_id];
  END IF;
  IF TG_OP <> 'DELETE' THEN
    ids := ids || ARRAY[NEW.id, NEW.goal_task_id];
    attempts := attempts || ARRAY[NEW.replacement_source_attempt_id];
  END IF;
  IF EXISTS (SELECT 1 FROM unnest(attempts) AS a(id) WHERE id IS NOT NULL) THEN
    ids := ids || task_retention_attempt_owners(attempts);
  END IF;
  PERFORM task_retention_invalidate(ids);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_retention_task_insert AFTER INSERT ON tasks FOR EACH ROW
WHEN (NEW.goal_task_id IS NOT NULL OR NEW.replacement_source_attempt_id IS NOT NULL)
EXECUTE FUNCTION task_retention_track_task();
--> statement-breakpoint
CREATE TRIGGER task_retention_task_anchors BEFORE UPDATE ON tasks FOR EACH ROW
WHEN ((OLD.id, OLD.project_id, OLD.kind, OLD.parent_task_id, OLD.goal_task_id, OLD.replacement_source_attempt_id, OLD.error_archived_at)
   IS DISTINCT FROM
      (NEW.id, NEW.project_id, NEW.kind, NEW.parent_task_id, NEW.goal_task_id, NEW.replacement_source_attempt_id, NEW.error_archived_at))
EXECUTE FUNCTION task_retention_track_task();
--> statement-breakpoint
CREATE TRIGGER task_retention_task_delete BEFORE DELETE ON tasks FOR EACH ROW
EXECUTE FUNCTION task_retention_track_task();
--> statement-breakpoint

CREATE FUNCTION task_retention_track_result_item() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  ids text[] := ARRAY[]::text[];
  attempts text[] := ARRAY[]::text[];
  results text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    ids := ARRAY[OLD.direct_task_id, OLD.snapshot_source_task_id, OLD.artifact_task_id];
    attempts := ARRAY[OLD.attempt_id];
    results := ARRAY[OLD.accepted_result_id];
  END IF;
  IF TG_OP <> 'DELETE' THEN
    ids := ids || ARRAY[NEW.direct_task_id, NEW.snapshot_source_task_id, NEW.artifact_task_id];
    attempts := attempts || ARRAY[NEW.attempt_id];
    results := results || ARRAY[NEW.accepted_result_id];
  END IF;
  -- Result fences precede attempt fences. On cascade the deleting attempt's
  -- BEFORE trigger already captured edges whose parent is now invisible.
  ids := ids || task_retention_result_owners(results);
  ids := ids || task_retention_attempt_owners(attempts);
  PERFORM task_retention_invalidate(ids);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION task_retention_track_attempt() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  ids text[] := ARRAY[]::text[];
  accepted text[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    ids := ARRAY[OLD.task_id];
    -- Capture all the attempt's outgoing edges before its items cascade,
    -- and capture incoming replacement children before old ownership is lost.
    SELECT coalesce(array_agg(i.accepted_result_id), ARRAY[]::text[]) INTO accepted
    FROM result_items i WHERE i.project_id = OLD.project_id AND i.attempt_id = OLD.id;
    ids := ids || task_retention_result_owners(accepted) || ARRAY(
      SELECT e.id FROM result_items i
      CROSS JOIN LATERAL (VALUES (i.direct_task_id), (i.snapshot_source_task_id), (i.artifact_task_id)) AS e(id)
      WHERE i.project_id = OLD.project_id AND i.attempt_id = OLD.id AND e.id IS NOT NULL
      UNION
      SELECT t.id FROM tasks t WHERE t.replacement_source_attempt_id = OLD.id
    );
  END IF;
  IF TG_OP <> 'DELETE' THEN
    ids := ids || ARRAY[NEW.task_id];
  END IF;
  PERFORM task_retention_invalidate(ids);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION task_retention_track_result() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  ids text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    ids := ARRAY[OLD.task_id] || task_retention_attempt_owners(ARRAY(
      SELECT i.attempt_id FROM result_items i WHERE i.accepted_result_id = OLD.id
    ));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    ids := ids || ARRAY[NEW.task_id];
  END IF;
  PERFORM task_retention_invalidate(ids);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION task_retention_track_claim() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
BEGIN
  -- A replacement cannot borrow the new row's token to dirty the old proof.
  PERFORM task_retention_invalidate(
    ARRAY[OLD.task_id], ARRAY[]::text[], coalesce(OLD.lease_owner_task_id, OLD.task_id), OLD.token
  );
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF NEW.task_id IS DISTINCT FROM OLD.task_id THEN
    PERFORM task_retention_invalidate(ARRAY[NEW.task_id]);
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER task_retention_claim_delete BEFORE DELETE ON task_retention_claims FOR EACH ROW
EXECUTE FUNCTION task_retention_track_claim();
--> statement-breakpoint
CREATE TRIGGER task_retention_claim_replace BEFORE UPDATE ON task_retention_claims FOR EACH ROW
WHEN ((OLD.task_id, OLD.lease_owner_task_id, OLD.token)
   IS DISTINCT FROM (NEW.task_id, NEW.lease_owner_task_id, NEW.token))
EXECUTE FUNCTION task_retention_track_claim();
--> statement-breakpoint
-- Pull only endpoint IDs, not payloads. Event predicates below filter
-- bookkeeping and columns outside the proof.
CREATE FUNCTION task_retention_track_direct() RETURNS trigger LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  ids text[] := ARRAY[]::text[];
BEGIN
  IF TG_OP <> 'INSERT' THEN
    CASE TG_TABLE_NAME
      WHEN 'memory_stages' THEN ids := ARRAY[OLD.owner_task_id];
      WHEN 'task_attachments' THEN ids := ARRAY[OLD.task_id, OLD.retention_source_task_id];
      WHEN 'result_reviews' THEN ids := ARRAY[OLD.task_id, OLD.owning_goal_task_id];
      WHEN 'pending_agent_inputs' THEN ids := ARRAY[OLD.task_id, OLD.source_child_task_id];
      ELSE ids := ARRAY[OLD.task_id];
    END CASE;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    CASE TG_TABLE_NAME
      WHEN 'memory_stages' THEN ids := ids || ARRAY[NEW.owner_task_id];
      WHEN 'task_attachments' THEN ids := ids || ARRAY[NEW.task_id, NEW.retention_source_task_id];
      WHEN 'result_reviews' THEN ids := ids || ARRAY[NEW.task_id, NEW.owning_goal_task_id];
      WHEN 'pending_agent_inputs' THEN ids := ids || ARRAY[NEW.task_id, NEW.source_child_task_id];
      ELSE ids := ids || ARRAY[NEW.task_id];
    END CASE;
  END IF;
  PERFORM task_retention_invalidate(ids);
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
-- Retention proof dependencies: task_states.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON task_states FOR EACH ROW
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON task_states FOR EACH ROW
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON task_states FOR EACH ROW
WHEN ((ROW(OLD.task_id, OLD.cycle, OLD.phase, OLD.outcome, OLD.finished_at)
 IS DISTINCT FROM ROW(NEW.task_id, NEW.cycle, NEW.phase, NEW.outcome, NEW.finished_at)))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: task_attachments.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON task_attachments FOR EACH ROW
WHEN (NEW.retention_source_task_id IS NOT NULL AND NEW.revoked_at IS NULL AND NOT NEW.origin_pending)
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON task_attachments FOR EACH ROW
WHEN (OLD.retention_source_task_id IS NOT NULL AND OLD.revoked_at IS NULL AND NOT OLD.origin_pending)
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON task_attachments FOR EACH ROW
WHEN ((ROW(OLD.task_id, OLD.retention_source_task_id, OLD.task_project_id, OLD.source_project_id, OLD.revoked_at, OLD.origin_pending)
 IS DISTINCT FROM ROW(NEW.task_id, NEW.retention_source_task_id, NEW.task_project_id, NEW.source_project_id, NEW.revoked_at, NEW.origin_pending))
 AND ((OLD.retention_source_task_id IS NOT NULL AND OLD.revoked_at IS NULL AND NOT OLD.origin_pending)
      OR (NEW.retention_source_task_id IS NOT NULL AND NEW.revoked_at IS NULL AND NOT NEW.origin_pending)))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: task_results.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON task_results FOR EACH ROW
EXECUTE FUNCTION task_retention_track_result();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON task_results FOR EACH ROW
EXECUTE FUNCTION task_retention_track_result();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON task_results FOR EACH ROW
WHEN ((ROW(OLD.id, OLD.project_id, OLD.task_id)
 IS DISTINCT FROM ROW(NEW.id, NEW.project_id, NEW.task_id)))
EXECUTE FUNCTION task_retention_track_result();
--> statement-breakpoint
-- Retention proof dependencies: result_attempts.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON result_attempts FOR EACH ROW
EXECUTE FUNCTION task_retention_track_attempt();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON result_attempts FOR EACH ROW
EXECUTE FUNCTION task_retention_track_attempt();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON result_attempts FOR EACH ROW
WHEN ((ROW(OLD.id, OLD.project_id, OLD.task_id)
 IS DISTINCT FROM ROW(NEW.id, NEW.project_id, NEW.task_id)))
EXECUTE FUNCTION task_retention_track_attempt();
--> statement-breakpoint
-- Retention proof dependencies: result_items.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON result_items FOR EACH ROW
WHEN (NEW.direct_task_id IS NOT NULL OR NEW.snapshot_source_task_id IS NOT NULL
 OR NEW.artifact_task_id IS NOT NULL OR NEW.accepted_result_id IS NOT NULL)
EXECUTE FUNCTION task_retention_track_result_item();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON result_items FOR EACH ROW
WHEN (OLD.direct_task_id IS NOT NULL OR OLD.snapshot_source_task_id IS NOT NULL
 OR OLD.artifact_task_id IS NOT NULL OR OLD.accepted_result_id IS NOT NULL)
EXECUTE FUNCTION task_retention_track_result_item();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON result_items FOR EACH ROW
WHEN ((ROW(OLD.project_id, OLD.attempt_id, OLD.direct_task_id, OLD.artifact_task_id, OLD.snapshot_source_task_id, OLD.accepted_result_id)
 IS DISTINCT FROM ROW(NEW.project_id, NEW.attempt_id, NEW.direct_task_id, NEW.artifact_task_id, NEW.snapshot_source_task_id, NEW.accepted_result_id))
 AND ((OLD.direct_task_id IS NOT NULL OR OLD.snapshot_source_task_id IS NOT NULL
 OR OLD.artifact_task_id IS NOT NULL OR OLD.accepted_result_id IS NOT NULL)
      OR (NEW.direct_task_id IS NOT NULL OR NEW.snapshot_source_task_id IS NOT NULL
 OR NEW.artifact_task_id IS NOT NULL OR NEW.accepted_result_id IS NOT NULL)))
EXECUTE FUNCTION task_retention_track_result_item();
--> statement-breakpoint
-- Retention proof dependencies: result_reviews.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON result_reviews FOR EACH ROW
WHEN (NEW.owning_goal_task_id IS NOT NULL)
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON result_reviews FOR EACH ROW
WHEN (OLD.owning_goal_task_id IS NOT NULL)
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON result_reviews FOR EACH ROW
WHEN ((ROW(OLD.project_id, OLD.task_id, OLD.owning_goal_task_id)
 IS DISTINCT FROM ROW(NEW.project_id, NEW.task_id, NEW.owning_goal_task_id))
 AND ((OLD.owning_goal_task_id IS NOT NULL)
      OR (NEW.owning_goal_task_id IS NOT NULL)))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: memory_stages.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON memory_stages FOR EACH ROW
WHEN (NEW.status IN ('pending', 'conflict'))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON memory_stages FOR EACH ROW
WHEN (OLD.status IN ('pending', 'conflict'))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON memory_stages FOR EACH ROW
WHEN ((ROW(OLD.owner_task_id, OLD.status)
 IS DISTINCT FROM ROW(NEW.owner_task_id, NEW.status))
 AND ((OLD.status IN ('pending', 'conflict'))
      OR (NEW.status IN ('pending', 'conflict'))))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: task_effects.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON task_effects FOR EACH ROW
WHEN (NEW.effect_kind IN ('memory_stage_publish_direct', 'result_document_apply', 'memory_conflict_materialize',
                     'memory_repair_coordinator', 'terminal_memory_repair', 'provider_merge_reconcile', 'pr_close')
 AND NEW.state IN ('pending', 'leased', 'ambiguous'))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON task_effects FOR EACH ROW
WHEN (OLD.effect_kind IN ('memory_stage_publish_direct', 'result_document_apply', 'memory_conflict_materialize',
                     'memory_repair_coordinator', 'terminal_memory_repair', 'provider_merge_reconcile', 'pr_close')
 AND OLD.state IN ('pending', 'leased', 'ambiguous'))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON task_effects FOR EACH ROW
WHEN ((ROW(OLD.task_id, OLD.effect_kind, OLD.state)
 IS DISTINCT FROM ROW(NEW.task_id, NEW.effect_kind, NEW.state))
 AND ((OLD.effect_kind IN ('memory_stage_publish_direct', 'result_document_apply', 'memory_conflict_materialize',
                     'memory_repair_coordinator', 'terminal_memory_repair', 'provider_merge_reconcile', 'pr_close')
 AND OLD.state IN ('pending', 'leased', 'ambiguous'))
      OR (NEW.effect_kind IN ('memory_stage_publish_direct', 'result_document_apply', 'memory_conflict_materialize',
                     'memory_repair_coordinator', 'terminal_memory_repair', 'provider_merge_reconcile', 'pr_close')
 AND NEW.state IN ('pending', 'leased', 'ambiguous'))))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: integration_action_receipts.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON integration_action_receipts FOR EACH ROW
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON integration_action_receipts FOR EACH ROW
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON integration_action_receipts FOR EACH ROW
WHEN ((ROW(OLD.task_id)
 IS DISTINCT FROM ROW(NEW.task_id)))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: provider_event_receipts.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON provider_event_receipts FOR EACH ROW
WHEN (NEW.resolution = 'pending' OR NEW.resolved_at IS NULL OR NEW.repair_due_at IS NOT NULL
 OR (NEW.repair_claim_token IS NOT NULL AND NEW.repair_claim_until IS NOT NULL))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON provider_event_receipts FOR EACH ROW
WHEN (OLD.resolution = 'pending' OR OLD.resolved_at IS NULL OR OLD.repair_due_at IS NOT NULL
 OR (OLD.repair_claim_token IS NOT NULL AND OLD.repair_claim_until IS NOT NULL))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON provider_event_receipts FOR EACH ROW
WHEN ((ROW(OLD.task_id, OLD.resolution, OLD.resolved_at, OLD.repair_due_at, OLD.repair_claim_token, OLD.repair_claim_until)
 IS DISTINCT FROM ROW(NEW.task_id, NEW.resolution, NEW.resolved_at, NEW.repair_due_at, NEW.repair_claim_token, NEW.repair_claim_until))
 AND ((OLD.resolution = 'pending' OR OLD.resolved_at IS NULL OR OLD.repair_due_at IS NOT NULL
 OR (OLD.repair_claim_token IS NOT NULL AND OLD.repair_claim_until IS NOT NULL))
      OR (NEW.resolution = 'pending' OR NEW.resolved_at IS NULL OR NEW.repair_due_at IS NOT NULL
 OR (NEW.repair_claim_token IS NOT NULL AND NEW.repair_claim_until IS NOT NULL))))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: pending_agent_inputs.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON pending_agent_inputs FOR EACH ROW
WHEN (NEW.source_child_task_id IS NOT NULL OR NEW.materialization IS NOT NULL)
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON pending_agent_inputs FOR EACH ROW
WHEN (OLD.source_child_task_id IS NOT NULL OR OLD.materialization IS NOT NULL)
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON pending_agent_inputs FOR EACH ROW
WHEN ((ROW(OLD.task_id, OLD.source_child_task_id, OLD.materialization)
 IS DISTINCT FROM ROW(NEW.task_id, NEW.source_child_task_id, NEW.materialization))
 AND ((OLD.source_child_task_id IS NOT NULL OR OLD.materialization IS NOT NULL)
      OR (NEW.source_child_task_id IS NOT NULL OR NEW.materialization IS NOT NULL)))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: result_member_merge_commands.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON result_member_merge_commands FOR EACH ROW
WHEN (NEW.state IN ('pending', 'reconciling'))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON result_member_merge_commands FOR EACH ROW
WHEN (OLD.state IN ('pending', 'reconciling'))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON result_member_merge_commands FOR EACH ROW
WHEN ((ROW(OLD.task_id, OLD.state)
 IS DISTINCT FROM ROW(NEW.task_id, NEW.state))
 AND ((OLD.state IN ('pending', 'reconciling'))
      OR (NEW.state IN ('pending', 'reconciling'))))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
-- Retention proof dependencies: integration_outbox.
CREATE TRIGGER task_retention_insert
BEFORE INSERT ON integration_outbox FOR EACH ROW
WHEN (NEW.status = 'sending' OR NEW.provider_dispatch_lease_until IS NOT NULL
 OR (NEW.status = 'unconfirmed' AND NEW.resolution IS DISTINCT FROM 'dismissed'
     AND (NEW.reconcile_due_at IS NOT NULL OR NEW.reconcile_claim_token IS NOT NULL)))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_delete
BEFORE DELETE ON integration_outbox FOR EACH ROW
WHEN (OLD.status = 'sending' OR OLD.provider_dispatch_lease_until IS NOT NULL
 OR (OLD.status = 'unconfirmed' AND OLD.resolution IS DISTINCT FROM 'dismissed'
     AND (OLD.reconcile_due_at IS NOT NULL OR OLD.reconcile_claim_token IS NOT NULL)))
EXECUTE FUNCTION task_retention_track_direct();
--> statement-breakpoint
CREATE TRIGGER task_retention_update
BEFORE UPDATE ON integration_outbox FOR EACH ROW
WHEN ((ROW(OLD.task_id, OLD.status, OLD.provider_dispatch_lease_until, OLD.resolution, OLD.reconcile_due_at, OLD.reconcile_claim_token)
 IS DISTINCT FROM ROW(NEW.task_id, NEW.status, NEW.provider_dispatch_lease_until, NEW.resolution, NEW.reconcile_due_at, NEW.reconcile_claim_token))
 AND ((OLD.status = 'sending' OR OLD.provider_dispatch_lease_until IS NOT NULL
 OR (OLD.status = 'unconfirmed' AND OLD.resolution IS DISTINCT FROM 'dismissed'
     AND (OLD.reconcile_due_at IS NOT NULL OR OLD.reconcile_claim_token IS NOT NULL)))
      OR (NEW.status = 'sending' OR NEW.provider_dispatch_lease_until IS NOT NULL
 OR (NEW.status = 'unconfirmed' AND NEW.resolution IS DISTINCT FROM 'dismissed'
     AND (NEW.reconcile_due_at IS NOT NULL OR NEW.reconcile_claim_token IS NOT NULL)))))
EXECUTE FUNCTION task_retention_track_direct();
