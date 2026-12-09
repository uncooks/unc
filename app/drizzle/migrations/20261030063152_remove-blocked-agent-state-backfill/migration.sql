-- Map legacy `blocked` agent states, in rows and agent lifecycle payloads, to idle.
UPDATE agents SET state = 'idle' WHERE state = 'blocked';
--> statement-breakpoint
UPDATE agents SET runtime_observed_state = 'idle' WHERE runtime_observed_state = 'blocked';
--> statement-breakpoint
UPDATE events SET payload = jsonb_set(payload, '{state}', '"idle"')
WHERE lifecycle_subject_kind = 'agent' AND payload->>'state' = 'blocked';
--> statement-breakpoint
UPDATE events SET payload = jsonb_set(payload, '{priorState}', '"idle"')
WHERE lifecycle_subject_kind = 'agent' AND payload->>'priorState' = 'blocked';
--> statement-breakpoint
UPDATE events SET payload = jsonb_set(payload, '{runtimeObservedState}', '"idle"')
WHERE lifecycle_subject_kind = 'agent' AND payload->>'runtimeObservedState' = 'blocked';
