import { sql } from "drizzle-orm";
import type { RemoteAnchor } from "@/server/git/remote-credential-contract";
import { hashTaskStatePayload } from "@/server/task-state/payload-hash";

/** Dispatch and recovery use the selected endpoint, including its effective port. */
export function pinnedPrCauseCoordinates(a: RemoteAnchor) {
  return {
    accountId: a.accountId,
    system: a.provider,
    scopeKey: JSON.stringify(["pinned-pr", a.projectId, a.remoteId, a.repoUrl, a.forgeRepoId]),
    credentialKey:
      "pinned-pr:" +
      hashTaskStatePayload([
        a.kind,
        a.integrationId,
        a.lifecycleRevision,
        a.accessRevision,
        a.slot,
      ]),
  };
}

export const PINNED_PR_PREFIX = "pinned-pr-v1:";
export function pinnedKey(phase: "reserved" | "possible" | "adopt", id: string) {
  return PINNED_PR_PREFIX + phase + ":" + id;
}
export function prMarker(id: string) {
  return "<!-- unc:pr:" + id + " -->\n";
}

/** Only the exact saved HTTP :80 pin loses its port in the scalar URL.host stamp. */
export function legacyGitlabHost(provider: string, repoUrl: string, effectiveHost: string) {
  return provider === "gitlab" &&
    effectiveHost.endsWith(":80") &&
    repoUrl.startsWith("http://" + effectiveHost + "/")
    ? effectiveHost.slice(0, -3)
    : null;
}

/** The retry row is not the lifetime of a possible remote write. Alias the journal as op. */
export function pinnedWritePendingSql() {
  return sql`(op.owner_key like ${PINNED_PR_PREFIX + "%"} and op.kind in ('pr_open','pr_adopt')
    and op.pr_evidence->>'knownUnsent' is distinct from 'true'
    and (op.pr_evidence->>'completedAt' is null or op.pr_evidence->'request'->>'id' is null or exists (
      select 1 from tasks t join task_states s on s.task_id=t.id
      where t.id=op.task_id and s.phase='closed' and
        (s.outcome='abandoned' or (s.outcome='error' and t.error_archived_at is not null))
        and not coalesce((
          op.pr_evidence#>>'{cleanup,cycle}'=s.cycle::text
          and op.pr_evidence#>>'{cleanup,kind}'=case when s.outcome='abandoned' then 'abandoned' else 'error_archived' end
          and op.pr_evidence#>>'{cleanup,disposition}' in ('terminal','shared')
          and op.pr_evidence#>>'{cleanup,stamp}'=to_char((case when s.outcome='abandoned' then s.phase_changed_at else t.error_archived_at end) at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
        ),false)
    )))`;
}
