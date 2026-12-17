-- With writers stopped, require one original receipt per legacy timestamp-free tag.
select i.id, i.access_target#>>'{frozen,target,projectId}' as project_id
from integration_inbox i
where i.connection_key='forge_staged_fact:v1'
  and i.access_target#>'{frozen,legacy}' is null
  and i.event_type='gitlab.tag.state' and i.payload->>'providerTime' is null
  and (i.access_target#>>'{frozen,occurrence}')::jsonb->>3='pushed'
  and 1 <> (
    select count(*) from webhook_deliveries d
    where d.scope='remote' and d.status='done'
      and d.project_id=i.access_target#>>'{frozen,target,projectId}'
      and d.remote_id=i.access_target#>>'{frozen,target,remoteId}'
      and d.delivery_id=d.remote_retry->>'deliveryId'
      and d.remote_retry->'target'=i.access_target#>'{frozen,target}'
      and d.remote_retry#>>'{source,installedGeneration}'=i.access_target#>>'{frozen,source,installedGeneration}'
      and (d.remote_retry->>'receivedAt')::timestamptz=i.received_at
      and d.remote_retry#>>'{payload,ref}'='refs/tags/' || (i.payload->>'tag')
      and lower(d.remote_retry#>>'{payload,checkout_sha}')=i.payload->>'headSha'
  );
