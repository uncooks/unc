import type { Client, QueryResult } from "pg";
import { extractDirectHumanDocumentRefs } from "../src/lib/document-ref-ingress";
import { setupMarkdownFields } from "../src/lib/task-setup-markdown";
import type { UrlPolicy } from "../src/lib/tenant-host";
import { extractWireframeReferences } from "../src/lib/wireframe-ref-ingress";

const BATCH_SIZE = 500;

interface PendingAttachment {
  id: string;
  task_id: string;
  kind: "document" | "wireframe";
  brief: string | null;
  content: string;
  account_slug: string;
  project_slug: string;
  target_seq: number;
}

type SetupRefs = Record<PendingAttachment["kind"], Map<string, Set<number | null>>>;

function targetKey(projectSlug: string, sequence: number): string {
  return `${projectSlug}/${String(sequence)}`;
}

function parseSetupRefs(row: PendingAttachment, urlPolicy: UrlPolicy): SetupRefs {
  const markdown = setupMarkdownFields(row);
  const refs: SetupRefs = { document: new Map(), wireframe: new Map() };
  const add = (kind: PendingAttachment["kind"], key: string, version: number | null) => {
    const versions = refs[kind].get(key);
    if (versions) versions.add(version);
    else refs[kind].set(key, new Set([version]));
  };
  for (const ref of extractDirectHumanDocumentRefs({
    kind: "direct_human_message",
    normalizedText: markdown,
    urlPolicy,
  })) {
    if (ref.accountSlug !== null && ref.accountSlug !== row.account_slug) continue;
    add("document", targetKey(ref.projectSlug, ref.documentSequence), ref.revision);
  }
  for (const ref of extractWireframeReferences({
    kind: "author_controlled_wireframe_text",
    markdown,
  })) {
    add("wireframe", targetKey(ref.projectSlug, ref.wireframeSequence), ref.revision);
  }
  return refs;
}

/**
 * Classify only persisted pending copies. SQL migrations, including the drop
 * of the legacy tables, commit before this work. A retry runs this transaction
 * even if Drizzle reports no pending migrations.
 *
 * The caller holds the session migration lock; application writers must be
 * stopped throughout the cutover.
 */
export async function finalizeTaskAttachmentOrigins(
  client: Client,
  readUrlPolicy: () => UrlPolicy,
): Promise<void> {
  const marker = await client.query(`
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'task_attachments'
      AND column_name = 'origin_pending'
  `);
  if (marker.rowCount === 0) return;

  const hasPending = async () =>
    (await client.query("SELECT 1 FROM public.task_attachments WHERE origin_pending LIMIT 1"))
      .rowCount !== 0;

  await client.query("BEGIN");
  try {
    // Fresh/SQL-only boots have no copies and need no public URL configuration.
    if (!(await hasPending())) {
      await client.query("COMMIT");
      return;
    }
    const urlPolicy = readUrlPolicy();
    let lastId: string | null = null;
    for (;;) {
      const { rows }: QueryResult<PendingAttachment> = await client.query<PendingAttachment>(
        `SELECT a.id, a.task_id, a.kind, t.brief, t.content,
                ac.slug AS account_slug, p.slug AS project_slug,
                coalesce(d.seq, w.seq) AS target_seq
         FROM public.task_attachments a
         JOIN public.tasks t ON (t.project_id, t.id) = (a.task_project_id, a.task_id)
         JOIN public.accounts ac ON ac.id = a.account_id
         JOIN public.projects p ON (p.account_id, p.id) = (a.account_id, a.source_project_id)
         LEFT JOIN public.documents d ON (d.project_id, d.id) = (a.source_project_id, a.document_id)
         LEFT JOIN public.wireframes w ON (w.project_id, w.id) = (a.source_project_id, a.wireframe_id)
         WHERE a.origin_pending AND ($1::text IS NULL OR a.id > $1)
         ORDER BY a.id
         LIMIT $2`,
        [lastId, BATCH_SIZE],
      );
      const last = rows.at(-1);
      if (!last) break;
      lastId = last.id;
      const refsByTask = new Map<string, SetupRefs>();
      const candidates = rows.map((row) => {
        let refs = refsByTask.get(row.task_id);
        if (!refs) {
          refs = parseSetupRefs(row, urlPolicy);
          refsByTask.set(row.task_id, refs);
        }
        const versions = refs[row.kind].get(targetKey(row.project_slug, row.target_seq));
        const bare = versions?.has(null) ?? false;
        return {
          id: row.id,
          bare,
          versions: bare ? [] : [...(versions ?? [])].filter((version) => version !== null),
        };
      });

      // The exact-version check prevents an unresolved ref from turning an
      // existing grant into a setup-only grant. Independent evidence is
      // specific to this document attachment or this local wireframe use:
      // distinct access/actor, a recorded delegated grant/access change, or
      // an agent presentation recorded during this wireframe association.
      const updated = await client.query(
        `WITH classification AS MATERIALIZED (
           SELECT a.id, c.bare OR CASE a.kind
             WHEN 'document' THEN EXISTS (
               SELECT 1 FROM public.document_revisions r
               WHERE r.project_id = a.source_project_id AND r.document_id = a.document_id
                 AND r.version = ANY(c.versions)
             )
             WHEN 'wireframe' THEN EXISTS (
               SELECT 1 FROM public.wireframe_revisions r
               WHERE r.project_id = a.source_project_id AND r.wireframe_id = a.wireframe_id
                 AND r.version = ANY(c.versions)
             )
             ELSE false
           END AS setup
           FROM jsonb_to_recordset($1::jsonb) AS c(id text, bare boolean, versions integer[])
           JOIN public.task_attachments a ON a.id = c.id
           WHERE a.origin_pending
         )
         UPDATE public.task_attachments a
         SET origin_pending = false, setup = c.setup,
             independent = CASE
               WHEN NOT c.setup THEN true
               WHEN a.kind = 'document' THEN
                 a.role <> 'reference' OR a.agent_access <> 'edit'
                 OR a.granted_by_agent_id IS NOT NULL
                 OR EXISTS (
                   SELECT 1 FROM public.events e
                   WHERE e.task_id = a.task_id AND e.event_type = 'TaskDocumentAttachmentChanged'
                     AND e.payload->>'attachmentId' = a.id
                     AND e.payload->>'documentId' = a.document_id
                     AND (e.payload->>'operation' = 'access'
                       OR (e.payload->>'operation' = 'grant'
                         AND e.payload->>'source' = 'parent_agent_reference'))
                 )
               WHEN a.kind = 'wireframe' THEN EXISTS (
                 SELECT 1 FROM public.wireframe_revisions r
                 WHERE r.project_id = a.source_project_id AND r.wireframe_id = a.wireframe_id
                   AND r.acting_task_id = a.task_id AND r.command_scope LIKE 'agent:%'
                   AND r.created_at >= a.created_at
               )
               ELSE false
             END
         FROM classification c
         WHERE a.id = c.id AND a.origin_pending`,
        [JSON.stringify(candidates)],
      );
      if (updated.rowCount !== rows.length) throw new Error("Attachment origin batch changed");
    }
    if (await hasPending()) throw new Error("Unclassified task attachment origins");
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}
