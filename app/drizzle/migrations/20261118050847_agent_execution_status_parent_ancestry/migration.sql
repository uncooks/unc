CREATE OR REPLACE FUNCTION public.unc_agent_execution_status(agent_id_arg integer)
RETURNS text LANGUAGE sql STABLE
SET search_path = pg_catalog, public
AS $status$
  SELECT CASE WHEN NOT (
    EXISTS (SELECT 1 FROM task_states required_state WHERE required_state.task_id=agents.task_id)
    AND NOT EXISTS (SELECT 1 FROM (WITH RECURSIVE applicable(id) AS (SELECT agents.task_id::text AS id UNION SELECT task_id FROM validations WHERE validator_agent_id=agents.id
      AND status IN ('queued','running') UNION SELECT scope.task_id FROM task_agent_pause_scopes scope
      JOIN task_agent_resume_owners owner ON owner.id=scope.resume_owner_id
      WHERE owner.agent_id=agents.id),
    ancestry(id, parent_task_id, goal_task_id, related_task_id, promoted_to_backlog_at, path) AS (
      SELECT t.id,t.parent_task_id,t.goal_task_id,t.related_task_id,t.promoted_to_backlog_at,ARRAY[t.id]
      FROM tasks t JOIN applicable a ON a.id=t.id
      UNION ALL
      SELECT p.id,p.parent_task_id,p.goal_task_id,p.related_task_id,p.promoted_to_backlog_at,a.path || p.id
      FROM ancestry a JOIN tasks p ON p.id IN (a.parent_task_id,a.goal_task_id,a.related_task_id)
      WHERE a.promoted_to_backlog_at IS NULL AND NOT p.id=ANY(a.path)
        AND cardinality(a.path)<65
    ) SELECT DISTINCT a.id FROM ancestry a JOIN tasks t ON t.id=a.id
      WHERE a.id IN (SELECT id FROM applicable) OR t.kind='goal') applicable
      JOIN task_states paused ON paused.task_id=applicable.id WHERE paused.paused_at IS NOT NULL)
  ) THEN 'paused'
    WHEN ("agents".pid IS NULL AND (
    EXISTS (SELECT 1 FROM task_effects slot_start
      WHERE slot_start.effect_kind IN ('runtime_spawn','runtime_wake')
    AND slot_start.state IN ('pending','leased') AND slot_start.dispatched_at IS NULL
    AND slot_start.task_id="agents".task_id AND slot_start.agent_id="agents".id::text AND slot_start.target=slot_start.agent_id
    AND slot_start.runtime_id="agents".runtime_id AND slot_start.execution_generation="agents".execution_generation
    AND slot_start.spawn_incarnation_id IS NOT DISTINCT FROM "agents".turn_incarnation_id
    AND "agents".pid IS NULL

        AND "agents".runtime_spawn_terminal_incarnation_id IS DISTINCT FROM "agents".turn_incarnation_id
        AND slot_start.capacity_waiting_since IS NOT NULL)
    OR EXISTS (SELECT 1 FROM fork_spawn_attempts slot_fork JOIN task_states slot_fork_state ON slot_fork_state.task_id=slot_fork.task_id
      WHERE slot_fork.task_id = "agents".task_id AND slot_fork.agent_id = "agents".id
        AND slot_fork.runtime_id = "agents".runtime_id
        AND slot_fork.generation = "agents".execution_generation
        AND slot_fork.incarnation = "agents".turn_incarnation_id
        AND slot_fork.state = 'waiting_slot' AND "agents".intentional_stop_at IS NULL
        AND slot_fork_state.phase<>'closed' AND NOT (slot_fork_state.phase='assess' AND slot_fork_state.assess_mode='dormant')))) THEN 'slot_waiting'
    ELSE 'active' END
  FROM agents WHERE agents.id = agent_id_arg
$status$;
