-- Replay the continuous-idle clock along each stored agent lifecycle chain.
DO $$
DECLARE
  owner record;
  fact record;
  p jsonb;
  generation bigint;
  runtime text;
  incarnation text;
  epoch bigint;
  observed boolean;
  physical_state text;
  idle_since timestamptz;
  at_time timestamptz;
  matches boolean;
BEGIN
  FOR owner IN SELECT id, last_lifecycle_event_id FROM agents FOR UPDATE LOOP
    generation := 0; runtime := NULL; incarnation := NULL; epoch := 0;
    observed := false; physical_state := 'unknown'; idle_since := NULL;
    FOR fact IN
      WITH RECURSIVE chain AS (
        SELECT id, previous_lifecycle_event_id, payload, created_at, 0 AS depth
          FROM events WHERE id = owner.last_lifecycle_event_id
        UNION ALL
        SELECT e.id, e.previous_lifecycle_event_id, e.payload, e.created_at, c.depth + 1
          FROM events e JOIN chain c ON e.id = c.previous_lifecycle_event_id
      ) SELECT * FROM chain ORDER BY depth DESC
    LOOP
      p := fact.payload;
      at_time := COALESCE((p->>'runtimeObservedAt')::timestamptz, fact.created_at);
      IF p->>'type' = 'AgentLifecycleCreated' THEN
        generation := (p->>'executionGeneration')::bigint;
        CONTINUE;
      END IF;
      IF p->>'streamObsoleteReason' IS NOT NULL THEN CONTINUE; END IF;
      IF p->>'type' = 'AgentLifecycleSpawnRequested' THEN
        IF (p->>'executionGeneration')::bigint < generation
          OR ((p->>'executionGeneration')::bigint = generation AND incarnation IS NOT DISTINCT FROM p->>'spawnIncarnationId')
          OR ((p->>'executionGeneration')::bigint = generation AND incarnation IS NOT NULL AND physical_state NOT IN ('unknown','errored'))
        THEN CONTINUE; END IF;
        generation := (p->>'executionGeneration')::bigint;
        runtime := p->>'runtimeId'; incarnation := p->>'spawnIncarnationId';
        epoch := 0; observed := false; physical_state := 'unknown'; idle_since := NULL;
        CONTINUE;
      END IF;
      matches := (p->>'executionGeneration')::bigint = generation
        AND incarnation IS NOT DISTINCT FROM p->>'spawnIncarnationId'
        AND (runtime = p->>'runtimeId' OR (generation = 0 AND incarnation IS NULL AND runtime IS NULL));
      IF NOT COALESCE(matches,false) THEN CONTINUE; END IF;
      runtime := p->>'runtimeId';
      CASE p->>'type'
        WHEN 'AgentLifecycleStopRequested' THEN
          IF p->>'state' = 'unknown' THEN physical_state := 'unknown'; idle_since := NULL; END IF;
        WHEN 'AgentLifecycleWakeRequested' THEN physical_state := 'working'; idle_since := NULL;
        WHEN 'AgentLifecycleSpawned' THEN
          IF NOT observed THEN physical_state := 'working'; idle_since := NULL; END IF;
          IF epoch <> (p->>'turnEpoch')::bigint THEN idle_since := NULL; END IF;
          epoch := (p->>'turnEpoch')::bigint;
        WHEN 'AgentLifecycleStateChanged' THEN
          IF (p->>'turnEpoch')::bigint < epoch THEN CONTINUE; END IF;
          IF p->>'state' = 'idle' THEN
            IF physical_state <> 'idle' OR epoch <> (p->>'turnEpoch')::bigint OR idle_since IS NULL
            THEN idle_since := at_time; END IF;
          ELSE idle_since := NULL; END IF;
          epoch := (p->>'turnEpoch')::bigint; physical_state := p->>'state'; observed := true;
        WHEN 'AgentLifecycleReconciled' THEN
          epoch := COALESCE((p->>'turnEpoch')::bigint,epoch); physical_state := p->>'state'; observed := true;
          idle_since := CASE WHEN physical_state = 'idle' AND p->>'runtimeObservedState' = 'idle' THEN at_time ELSE NULL END;
        WHEN 'AgentLifecycleExited' THEN physical_state := COALESCE(p->>'state','unknown'); idle_since := NULL; observed := true;
        WHEN 'AgentLifecycleDisconnected' THEN physical_state := COALESCE(p->>'state','unknown'); idle_since := NULL; observed := true;
        WHEN 'AgentLifecycleSpawnFailed' THEN physical_state := 'errored'; idle_since := NULL;
        ELSE NULL;
      END CASE;
    END LOOP;
    UPDATE agents SET runtime_idle_since = idle_since WHERE id = owner.id;
  END LOOP;
END $$;
