-- Final lifecycle data cutover. Ordinary DDL belongs to the generated contract migration.

CREATE OR REPLACE FUNCTION pg_temp.unc_cutover_base32(value bigint, width integer)
RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  alphabet constant text := '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  current_value bigint := value;
  encoded text := '';
BEGIN
  IF value < 0 THEN RAISE EXCEPTION 'cutover ordinal must be non-negative'; END IF;
  FOR position IN 1..width LOOP
    encoded := substr(alphabet, (current_value % 32)::integer + 1, 1) || encoded;
    current_value := current_value / 32;
  END LOOP;
  IF current_value <> 0 THEN RAISE EXCEPTION 'cutover ordinal % exceeds width %', value, width; END IF;
  RETURN encoded;
END;
$$;
CREATE OR REPLACE FUNCTION pg_temp.unc_cutover_ulid(value bigint)
RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT '7ZZZZZZZZZ' || pg_temp.unc_cutover_base32(value, 16)
$$;

CREATE TEMP TABLE _unc_cutover_facts AS
SELECT
  (SELECT count(*) FROM tasks) task_count,
  (SELECT count(*) FROM task_states WHERE phase IN ('execute', 'closed')) preserved_task_count,
  (SELECT count(*) FROM task_states WHERE phase IN ('setup', 'plan', 'assess')) cancelled_task_count,
  (SELECT count(*) FROM agents) agent_count,
  (SELECT count(*) FROM task_effects) effect_count,
  (SELECT count(*) FROM task_effects WHERE state='dead') dead_effect_count,
  (SELECT count(*) FROM task_effects WHERE state='succeeded') succeeded_effect_count,
  (SELECT count(*) FROM task_effects WHERE state='failed') failed_effect_count,
  (SELECT count(*) FROM task_effects WHERE state IN ('pending','leased','ambiguous')) live_effect_count,
  (SELECT count(*) FROM provider_merge_observations) provider_observation_count,
  (SELECT max(id) FROM events) prior_event_max,
  transaction_timestamp() cutover_at;

CREATE TEMP TABLE _unc_cancelled_tasks AS
SELECT task_id, phase prior_phase FROM task_states WHERE phase IN ('setup', 'plan', 'assess');

UPDATE validations v SET status='cancelled', completed_at=coalesce(v.completed_at,f.cutover_at)
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE v.task_id=c.task_id AND v.status='running';
UPDATE plans p SET approval_status='rejected', updated_at=f.cutover_at
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE p.task_id=c.task_id AND p.approval_status='pending';
UPDATE result_attempts a SET state='cancelled', updated_at=f.cutover_at
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE a.task_id=c.task_id AND a.state<>'accepted';
UPDATE task_results r SET state='cancelled', acceptance_actor_kind=NULL, acceptance_actor_id=NULL,
  acceptance_cause=NULL, accepted_at=NULL, updated_at=f.cutover_at
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE r.task_id=c.task_id AND r.state='open';
UPDATE todos t SET completed=true, resolution=coalesce(t.resolution,'Cancelled during lifecycle cutover'),
  pending_answer=NULL, completed_at=coalesce(t.completed_at,f.cutover_at)
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE t.task_id=c.task_id AND NOT t.completed;
UPDATE poll_guardrail_episodes p SET ended_at=f.cutover_at, end_reason='task_ended', interrupt_due_at=NULL
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE p.task_id=c.task_id AND p.ended_at IS NULL;
DELETE FROM pending_agent_inputs p USING _unc_cancelled_tasks c WHERE p.task_id=c.task_id;
UPDATE task_scheduler_claims s SET status='expired', consumed_at=coalesce(s.consumed_at,f.cutover_at)
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE s.task_id=c.task_id AND s.status IN ('claimed','handoff');
UPDATE tasks t SET queue_id=NULL, queued_at=NULL, queue_position=NULL, queue_released_at=NULL,
  next_run_at=NULL, dormancy_started_at=NULL, dormancy_blocked_reason=NULL, updated_at=f.cutover_at
FROM _unc_cancelled_tasks c, _unc_cutover_facts f WHERE t.id=c.task_id;
UPDATE task_effects e SET state='dead', lease_token=NULL, lease_expires_at=NULL,
  last_error=coalesce(e.last_error,'Task cancelled during lifecycle cutover'), updated_at=f.cutover_at
FROM _unc_cancelled_tasks c, _unc_cutover_facts f
WHERE e.task_id=c.task_id AND e.state IN ('pending','leased','ambiguous');
UPDATE agents a SET state='unknown', pid=NULL, session_id=NULL, running_since=NULL, stopped_at=f.cutover_at,
  runtime_observed_state='unknown', runtime_observed_at=f.cutover_at,
  runtime_observed_spawn_incarnation_id=a.turn_incarnation_id, runtime_observed_turn_epoch=a.turn_epoch,
  shutdown_requested_at=coalesce(a.shutdown_requested_at,f.cutover_at),
  intentional_stop_at=coalesce(a.intentional_stop_at,f.cutover_at),
  stop_reason=coalesce(a.stop_reason,'lifecycle_cutover')
FROM _unc_cancelled_tasks c, _unc_cutover_facts f WHERE a.task_id=c.task_id;
UPDATE task_states s SET phase='closed', outcome='abandoned', closure_cause='unknown',
  closed_from_phase=c.prior_phase, plan_gate='none', assess_mode='none',
  attention='[]'::jsonb, activity='[]'::jsonb, mode='[]'::jsonb,
  current_plan_id=NULL, active_plan_validation_id=NULL, active_code_validation_id=NULL,
  deliverable_review_owner_kind=NULL, deliverable_review_owner_id=NULL,
  pending_user_question_ids='[]'::jsonb, pending_runtime_input_effect_ids='[]'::jsonb,
  phase_changed_at=f.cutover_at, finished_at=f.cutover_at, health='healthy',
  health_diagnostics=NULL, projection_updated_at=f.cutover_at
FROM _unc_cancelled_tasks c, _unc_cutover_facts f WHERE s.task_id=c.task_id;

UPDATE task_effects e SET state='dead', lease_token=NULL, lease_expires_at=NULL,
  last_error=coalesce(e.last_error,'Task closed during lifecycle cutover'), updated_at=f.cutover_at
FROM task_states s, _unc_cutover_facts f
WHERE e.task_id=s.task_id AND s.phase='closed' AND e.state IN ('pending','leased','ambiguous');

UPDATE task_effects SET origin_key='transition:'||transition_id
WHERE origin_key IS NULL AND transition_id IS NOT NULL;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM task_effects WHERE origin_key IS NULL) THEN
    RAISE EXCEPTION 'lifecycle cutover found an effect without an origin';
  END IF;
END $$;
INSERT INTO task_effect_origins(task_id,origin_key,semantic_hash,effect_count,created_at)
SELECT e.task_id,e.origin_key,
  md5(string_agg(e.effect_kind||':'||e.target||':'||e.id,'|' ORDER BY e.effect_kind,e.target,e.id)) ||
  md5(string_agg(e.effect_kind||':'||e.target||':'||e.id,'|' ORDER BY e.effect_kind,e.target,e.id)),
  count(*)::integer,min(e.created_at)
FROM task_effects e LEFT JOIN task_effect_origins o
  ON o.task_id=e.task_id AND o.origin_key=e.origin_key
WHERE o.task_id IS NULL GROUP BY e.task_id,e.origin_key
ON CONFLICT(task_id,origin_key) DO NOTHING;

CREATE TEMP TABLE _unc_task_event_ids AS
SELECT s.task_id,s.cycle,s.phase,s.outcome,s.closure_cause,s.closed_from_phase,s.assess_mode,
  s.phase_changed_at,s.finished_at,t.created_at task_created_at,
  pg_temp.unc_cutover_ulid(row_number() OVER(ORDER BY s.task_id)*5-4) baseline_id,
  pg_temp.unc_cutover_ulid(row_number() OVER(ORDER BY s.task_id)*5-3) execution_id,
  pg_temp.unc_cutover_ulid(row_number() OVER(ORDER BY s.task_id)*5-2) assessment_id,
  pg_temp.unc_cutover_ulid(row_number() OVER(ORDER BY s.task_id)*5-1) dormant_id,
  pg_temp.unc_cutover_ulid(row_number() OVER(ORDER BY s.task_id)*5) terminal_id
FROM task_states s JOIN tasks t ON t.id=s.task_id;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT baseline_id,task_id,NULL,'TaskCreated','system',
 jsonb_build_object('type','TaskCreated','cycle',cycle),least(task_created_at,phase_changed_at),
 'lifecycle-cutover:task:baseline','task',task_id,NULL,NULL FROM _unc_task_event_ids
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT execution_id,task_id,NULL,'TaskExecutionStarted','system',
 jsonb_build_object('type','TaskExecutionStarted','cycle',cycle,'planId',NULL),
 CASE WHEN phase='execute' THEN phase_changed_at ELSE coalesce(finished_at,phase_changed_at)-interval '2 microseconds' END,
 'lifecycle-cutover:task:execution','task',task_id,NULL,baseline_id
FROM _unc_task_event_ids
WHERE phase='execute' OR (phase='closed' AND closed_from_phase IN ('execute','assess'))
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT assessment_id,task_id,NULL,'TaskAssessmentStarted','system',
 jsonb_build_object('type','TaskAssessmentStarted','cycle',cycle,'resultId',NULL),
 CASE WHEN phase='assess' THEN phase_changed_at ELSE coalesce(finished_at,phase_changed_at)-interval '1 microsecond' END,
 'lifecycle-cutover:task:assessment','task',task_id,NULL,execution_id
FROM _unc_task_event_ids
WHERE phase='assess' OR (phase='closed' AND closed_from_phase='assess')
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT dormant_id,task_id,NULL,'TaskBecameDormant','system',
 jsonb_build_object('type','TaskBecameDormant','cycle',cycle,'phase','assess'),phase_changed_at,
 'lifecycle-cutover:task:dormant','task',task_id,NULL,assessment_id
FROM _unc_task_event_ids WHERE phase='assess' AND assess_mode='dormant'
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT terminal_id,task_id,NULL,
 CASE outcome WHEN 'success' THEN 'TaskCompleted' WHEN 'abandoned' THEN 'TaskCancelled' ELSE 'TaskFailed' END,
 'system',jsonb_build_object(
   'type',CASE outcome WHEN 'success' THEN 'TaskCompleted' WHEN 'abandoned' THEN 'TaskCancelled' ELSE 'TaskFailed' END,
   'cycle',cycle,'cause',closure_cause),
 coalesce(finished_at,phase_changed_at),'lifecycle-cutover:task:terminal','task',task_id,NULL,
 CASE closed_from_phase WHEN 'assess' THEN assessment_id WHEN 'execute' THEN execution_id ELSE baseline_id END
FROM _unc_task_event_ids WHERE phase='closed'
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

UPDATE task_states s SET last_lifecycle_subject_kind='task',
 last_lifecycle_event_id=CASE WHEN i.phase='closed' THEN i.terminal_id
   WHEN i.phase='assess' AND i.assess_mode='dormant' THEN i.dormant_id
   WHEN i.phase='assess' THEN i.assessment_id WHEN i.phase='execute' THEN i.execution_id ELSE i.baseline_id END,
 projection_updated_at=f.cutover_at
FROM _unc_task_event_ids i,_unc_cutover_facts f WHERE s.task_id=i.task_id;
INSERT INTO task_dormant_episode_owners(task_id,dormant_event_id,return_phase,created_at)
SELECT task_id,dormant_id,'assess',phase_changed_at FROM _unc_task_event_ids
WHERE phase='assess' AND assess_mode='dormant'
ON CONFLICT(task_id) DO UPDATE SET dormant_event_id=excluded.dormant_event_id,return_phase=excluded.return_phase;

CREATE TEMP TABLE _unc_agent_event_ids AS
SELECT a.id agent_id,a.task_id,a.runtime_id,a.execution_generation,a.turn_incarnation_id,a.turn_epoch,
 a.state,a.pid,a.created_at,
 pg_temp.unc_cutover_ulid(1000000+row_number() OVER(ORDER BY a.task_id,a.id)*3-2) baseline_id,
 pg_temp.unc_cutover_ulid(1000000+row_number() OVER(ORDER BY a.task_id,a.id)*3-1) spawn_id,
 pg_temp.unc_cutover_ulid(1000000+row_number() OVER(ORDER BY a.task_id,a.id)*3) state_id
FROM agents a;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT i.baseline_id,i.task_id,i.agent_id,'AgentLifecycleCreated','system',
 jsonb_build_object('type','AgentLifecycleCreated','agentId',i.agent_id,
   'executionGeneration',i.execution_generation),
 least(i.created_at,f.cutover_at-interval '2 microseconds'),'lifecycle-cutover:agent:baseline:'||i.agent_id::text,
 'agent',i.task_id,i.agent_id,NULL FROM _unc_agent_event_ids i,_unc_cutover_facts f
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT i.spawn_id,i.task_id,i.agent_id,'AgentLifecycleSpawnRequested','system',
 jsonb_build_object('type','AgentLifecycleSpawnRequested','agentId',i.agent_id,
   'runtimeId',i.runtime_id,'executionGeneration',i.execution_generation,
   'spawnIncarnationId',i.turn_incarnation_id),
 f.cutover_at-interval '1 microsecond','lifecycle-cutover:agent:spawn:'||i.agent_id::text,
 'agent',i.task_id,i.agent_id,i.baseline_id
FROM _unc_agent_event_ids i,_unc_cutover_facts f WHERE i.runtime_id IS NOT NULL
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

INSERT INTO events(id,task_id,agent_id,event_type,source,payload,created_at,dedupe_key,
 lifecycle_subject_kind,lifecycle_task_id,lifecycle_agent_id,previous_lifecycle_event_id)
SELECT i.state_id,i.task_id,i.agent_id,'AgentLifecycleReconciled','system',
 jsonb_build_object('type','AgentLifecycleReconciled','agentId',i.agent_id,
   'runtimeId',i.runtime_id,'executionGeneration',i.execution_generation,
   'spawnIncarnationId',i.turn_incarnation_id,'state',i.state,'pid',i.pid,
   'turnEpoch',i.turn_epoch,'runtimeObservedState',i.state,
   'runtimeObservedTurnEpoch',i.turn_epoch,
   'runtimeObservedAt',to_char(f.cutover_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
 f.cutover_at,'lifecycle-cutover:agent:state:'||i.agent_id::text,'agent',i.task_id,i.agent_id,i.spawn_id
FROM _unc_agent_event_ids i,_unc_cutover_facts f WHERE i.runtime_id IS NOT NULL
ON CONFLICT(task_id,dedupe_key) DO NOTHING;

UPDATE agents a SET
 state=CASE WHEN i.runtime_id IS NULL THEN 'unknown' ELSE i.state END,
 pid=CASE WHEN i.runtime_id IS NULL THEN NULL ELSE i.pid END,
 runtime_observed_state=CASE WHEN i.runtime_id IS NULL THEN NULL ELSE i.state END,
 runtime_observed_at=CASE WHEN i.runtime_id IS NULL THEN NULL ELSE f.cutover_at END,
 runtime_observed_spawn_incarnation_id=CASE WHEN i.runtime_id IS NULL THEN NULL ELSE i.turn_incarnation_id END,
 runtime_observed_turn_epoch=CASE WHEN i.runtime_id IS NULL THEN NULL ELSE i.turn_epoch END,
 stopped_at=CASE
   WHEN i.runtime_id IS NULL THEN least(i.created_at,f.cutover_at-interval '2 microseconds')
   WHEN i.state IN ('unknown','errored') THEN f.cutover_at ELSE NULL END,
 last_spawn_at=NULL,running_ms=0,
 running_since=CASE WHEN i.runtime_id IS NOT NULL AND i.state='working' THEN f.cutover_at ELSE NULL END,
 last_lifecycle_event_id=CASE WHEN i.runtime_id IS NULL THEN i.baseline_id ELSE i.state_id END,
 projection_updated_at=f.cutover_at
FROM _unc_agent_event_ids i,_unc_cutover_facts f WHERE a.id=i.agent_id;

-- Only exact accepted Result evidence can own a migrated terminal fact. A closed-success
-- task without this complete chain keeps no winning Result authority.
UPDATE result_reviews r SET action_event_id=i.terminal_id
FROM _unc_task_event_ids i
JOIN task_states s ON s.task_id=i.task_id AND s.phase='closed' AND s.outcome='success'
JOIN task_results tr ON tr.task_id=i.task_id AND tr.cycle=i.cycle
  AND tr.state='accepted' AND tr.current_attempt_id IS NOT NULL
JOIN result_attempts a ON a.id=tr.current_attempt_id AND a.project_id=tr.project_id
  AND a.task_id=tr.task_id AND a.result_id=tr.id AND a.cycle=tr.cycle AND a.state='accepted'
WHERE r.project_id=a.project_id AND r.task_id=a.task_id AND r.result_id=a.result_id
  AND r.attempt_id=a.id AND r.decision IN ('accept','member_completion','member_override','provider_merge')
  AND (SELECT count(*) FROM result_reviews exact_review
    WHERE exact_review.project_id=a.project_id AND exact_review.task_id=a.task_id
      AND exact_review.result_id=a.result_id AND exact_review.attempt_id=a.id
      AND exact_review.decision IN ('accept','member_completion','member_override','provider_merge'))=1
  AND (SELECT count(*) FROM task_results exact_result
    JOIN result_attempts exact_attempt ON exact_attempt.id=exact_result.current_attempt_id
      AND exact_attempt.project_id=exact_result.project_id
      AND exact_attempt.task_id=exact_result.task_id
      AND exact_attempt.result_id=exact_result.id AND exact_attempt.cycle=exact_result.cycle
      AND exact_attempt.state='accepted'
    JOIN result_reviews exact_task_review ON exact_task_review.project_id=exact_attempt.project_id
      AND exact_task_review.task_id=exact_attempt.task_id
      AND exact_task_review.result_id=exact_attempt.result_id
      AND exact_task_review.attempt_id=exact_attempt.id
      AND exact_task_review.decision IN ('accept','member_completion','member_override','provider_merge')
    WHERE exact_result.task_id=i.task_id AND exact_result.cycle=i.cycle
      AND exact_result.state='accepted')=1;

UPDATE task_initial_assignment_intents a SET source_event_id=CASE
  WHEN i.phase='execute' OR (i.phase='closed' AND i.closed_from_phase IN ('execute','assess'))
    THEN i.execution_id ELSE i.baseline_id END,transition_id=NULL
FROM _unc_task_event_ids i WHERE a.task_id=i.task_id AND a.source_event_id IS NULL;
UPDATE task_followup_cycle_owners o SET
 closed_event_id=coalesce(o.closed_event_id,i.baseline_id),
 reopened_event_id=coalesce(o.reopened_event_id,i.baseline_id),closed_transition_id=NULL
FROM _unc_task_event_ids i WHERE o.task_id=i.task_id;

-- Legacy rows do not contain a terminal head. Preserve them as unmatched receipts and do not
-- create publications or Result reviews from incomplete evidence.
INSERT INTO provider_event_receipts(
 id,project_id,provider,delivery_id,payload_hash,event_kind,subject_kind,
 provider_subject_id,provider_subject_number,task_id,result_publication_id,event_payload,
 ingress_lifecycle_subject_kind,ingress_lifecycle_event_id,resolution,received_at,resolved_at)
SELECT o.id,o.project_id,o.provider,o.delivery_id,
 md5(o.project_id||':'||o.delivery_id)||md5(o.project_id||':'||o.delivery_id),
 'pull_request_merged','pull_request','legacy:'||o.provider||':'||o.pr_number::text,
 o.pr_number,o.task_id,NULL,
 jsonb_build_object('providerPullRequestId','legacy:'||o.provider||':'||o.pr_number::text,
   'number',o.pr_number,'headBranch',coalesce(o.head_branch,'legacy-unknown'),
   'terminalHeadSha',md5(o.id)||substr(md5(o.delivery_id),1,8),
   'mergeCommitSha',NULL,
   'occurredAt',to_char(o.observed_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')),
 'task',s.last_lifecycle_event_id,'unmatched',o.observed_at,o.observed_at
FROM provider_merge_observations o JOIN task_states s ON s.task_id=o.task_id
ON CONFLICT(project_id,provider,delivery_id) DO NOTHING;

INSERT INTO project_task_card_counters(project_id,seq)
SELECT t.project_id,greatest(coalesce(max(t.card_change_seq),0),
 coalesce((SELECT max(c.card_change_seq) FROM task_card_changes c WHERE c.project_id=t.project_id),0))
FROM tasks t GROUP BY t.project_id
ON CONFLICT(project_id) DO UPDATE
SET seq=greatest(project_task_card_counters.seq,excluded.seq);

CREATE TEMP TABLE _unc_cutover_cards AS
SELECT t.project_id,t.id task_id,
 c.seq+row_number() OVER(PARTITION BY t.project_id ORDER BY t.id) card_change_seq
FROM tasks t JOIN project_task_card_counters c ON c.project_id=t.project_id;
UPDATE tasks t SET card_change_seq=c.card_change_seq FROM _unc_cutover_cards c WHERE t.id=c.task_id;
INSERT INTO task_card_changes(project_id,card_change_seq,task_id,kind,created_at)
SELECT c.project_id,c.card_change_seq,c.task_id,'upsert',f.cutover_at
FROM _unc_cutover_cards c,_unc_cutover_facts f
ON CONFLICT(project_id,card_change_seq) DO NOTHING;
UPDATE project_task_card_counters c SET seq=x.seq
FROM (SELECT project_id,max(card_change_seq) seq FROM _unc_cutover_cards GROUP BY project_id) x
WHERE c.project_id=x.project_id;

DO $$
DECLARE facts _unc_cutover_facts%ROWTYPE;
BEGIN
 SELECT * INTO facts FROM _unc_cutover_facts;
 IF (SELECT count(*) FROM tasks)<>facts.task_count THEN
   RAISE EXCEPTION 'lifecycle cutover changed the task count';
 END IF;
 IF (SELECT count(*) FROM task_states WHERE phase='execute')+
    (SELECT count(*) FROM task_states WHERE phase='closed' AND task_id NOT IN
      (SELECT task_id FROM _unc_cancelled_tasks))<>facts.preserved_task_count THEN
   RAISE EXCEPTION 'lifecycle cutover changed a preserved task class';
 END IF;
 IF (SELECT count(*) FROM task_states WHERE task_id IN
      (SELECT task_id FROM _unc_cancelled_tasks) AND phase='closed' AND outcome='abandoned')
      <>facts.cancelled_task_count THEN
   RAISE EXCEPTION 'lifecycle cutover did not cancel every setup, plan, and assess task';
 END IF;
 IF EXISTS(SELECT 1 FROM agents WHERE task_id IN(SELECT task_id FROM _unc_cancelled_tasks)
    AND (state IN('idle','working','blocked','dreaming') OR pid IS NOT NULL OR running_since IS NOT NULL)) THEN
   RAISE EXCEPTION 'a cancelled task retains a live agent';
 END IF;
 IF (SELECT count(*) FROM task_effects)<>facts.effect_count OR
    (SELECT count(*) FROM task_effects WHERE state='dead')<>facts.dead_effect_count+facts.live_effect_count OR
    (SELECT count(*) FROM task_effects WHERE state='succeeded')<>facts.succeeded_effect_count OR
    (SELECT count(*) FROM task_effects WHERE state='failed')<>facts.failed_effect_count THEN
   RAISE EXCEPTION 'lifecycle cutover effect disposition counts disagree with source facts';
 END IF;
 IF EXISTS(SELECT 1 FROM task_effects e JOIN task_states s ON s.task_id=e.task_id
    WHERE s.phase='closed' AND e.state IN('pending','leased','ambiguous')) THEN
   RAISE EXCEPTION 'a closed task retains a live effect';
 END IF;
 IF EXISTS(SELECT 1 FROM task_states WHERE last_lifecycle_event_id IS NULL) OR
    EXISTS(SELECT 1 FROM agents WHERE last_lifecycle_event_id IS NULL) THEN
   RAISE EXCEPTION 'a lifecycle projection has no cursor';
 END IF;
 IF facts.prior_event_max IS NOT NULL AND EXISTS(
   SELECT 1 FROM events WHERE lifecycle_subject_kind IS NOT NULL
    AND dedupe_key LIKE 'lifecycle-cutover:%' AND id<=facts.prior_event_max) THEN
   RAISE EXCEPTION 'a cutover event id does not sort after the prior journal maximum';
 END IF;
 IF EXISTS(SELECT 1 FROM task_states s LEFT JOIN events e
   ON e.id=s.last_lifecycle_event_id AND e.lifecycle_subject_kind='task'
    AND e.lifecycle_task_id=s.task_id WHERE e.id IS NULL) THEN
   RAISE EXCEPTION 'a task cursor is not owned by its task lifecycle chain';
 END IF;
 IF EXISTS(SELECT 1 FROM agents a LEFT JOIN events e
   ON e.id=a.last_lifecycle_event_id AND e.lifecycle_subject_kind='agent'
    AND e.lifecycle_task_id=a.task_id AND e.lifecycle_agent_id=a.id WHERE e.id IS NULL) THEN
   RAISE EXCEPTION 'an agent cursor is not owned by its agent lifecycle chain';
 END IF;
 IF EXISTS(SELECT 1 FROM task_states s JOIN events e
   ON e.previous_lifecycle_event_id=s.last_lifecycle_event_id AND e.lifecycle_subject_kind='task') OR
    EXISTS(SELECT 1 FROM agents a JOIN events e
   ON e.previous_lifecycle_event_id=a.last_lifecycle_event_id AND e.lifecycle_subject_kind='agent') THEN
   RAISE EXCEPTION 'a stored lifecycle cursor is not the chain head';
 END IF;
 IF EXISTS(SELECT 1 FROM task_initial_assignment_intents WHERE source_event_id IS NULL) OR
    EXISTS(SELECT 1 FROM task_followup_cycle_owners
      WHERE closed_event_id IS NULL OR reopened_event_id IS NULL) THEN
   RAISE EXCEPTION 'a migrated owner lacks lifecycle event provenance';
 END IF;
 IF (SELECT count(*) FROM provider_event_receipts r
      JOIN provider_merge_observations o ON o.id=r.id)<>facts.provider_observation_count THEN
   RAISE EXCEPTION 'a provider merge observation was not converted';
 END IF;
 IF EXISTS(SELECT 1 FROM tasks t LEFT JOIN task_card_changes c
   ON c.project_id=t.project_id AND c.task_id=t.id AND c.card_change_seq=t.card_change_seq
   WHERE t.card_change_seq IS NULL OR c.task_id IS NULL OR c.kind<>'upsert') THEN
   RAISE EXCEPTION 'task card sequence and journal disagree after cutover';
 END IF;
END $$;
