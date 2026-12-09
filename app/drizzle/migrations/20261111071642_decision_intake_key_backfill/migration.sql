-- Stamp the conversation's intake key on unjoined, unsettled DM deliveries that lack one, so
-- each keeps its place ahead of later messages of its conversation. Mirrors
-- slackDmGroupKey (src/server/integrations/slack/dm-chooser.ts) and scopedKey
-- (src/server/integrations/routing/registry.ts) byte for byte: JSON arrays without spaces.
-- Slack DMs are the only event type with a decision group.
UPDATE "integration_inbox_deliveries" AS d
SET "decision_intake_key" = '['
  || to_json(i."account_id")::text || ','
  || to_json(i."provider")::text || ','
  || to_json(i."connection_key")::text || ','
  || '"dm-group",'
  || to_json(
    '[' || to_json(i."payload"->>'channelId')::text || ','
    || to_json(i."actor"->>'providerUserId')::text || ']'
  )::text
  || ']'
FROM "integration_inbox" AS i
WHERE i."id" = d."inbox_id"
  AND d."decision_intake_key" IS NULL
  AND d."decision_sequence" IS NULL
  AND d."status" <> 'settled'
  AND i."event_class" = 'fresh'
  AND i."event_type" = 'slack.dm_message'
  AND i."parent_subject_key" IS NULL
  AND NOT (
    coalesce((i."actor"->>'isBot')::boolean, false)
    AND NOT coalesce((i."actor"->>'machine')::boolean, false)
  )
  AND jsonb_typeof(i."actor"->'providerUserId') = 'string'
  AND jsonb_typeof(i."payload") = 'object'
  AND jsonb_typeof(i."payload"->'channelId') = 'string'
  AND i."payload"->>'channelId' <> ''
  AND jsonb_typeof(i."payload"->'ts') = 'string'
  AND i."payload"->>'ts' <> ''
  AND (
    i."payload"->'threadTs' IS NULL
    OR (
      jsonb_typeof(i."payload"->'threadTs') = 'string'
      AND (i."payload"->>'threadTs' = '' OR i."payload"->>'threadTs' = i."payload"->>'ts')
    )
  )
  AND (i."payload"->'channelType' IS NULL OR jsonb_typeof(i."payload"->'channelType') = 'string')
  AND (
    i."payload"->'authenticatedActorProviderUserId' IS NULL
    OR (
      jsonb_typeof(i."payload"->'authenticatedActorProviderUserId') = 'string'
      AND i."payload"->>'authenticatedActorProviderUserId' <> ''
    )
  );
