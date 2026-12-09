LOCK TABLE "memories" IN SHARE ROW EXCLUSIVE MODE;--> statement-breakpoint
WITH wireframe_guidance AS (
  SELECT
    kinds.project_id,
    kinds.id AS kind_id,
    COALESCE((SELECT MAX(existing.seq) + 1 FROM memories existing WHERE existing.project_id = kinds.project_id), 1) AS seq
  FROM memory_kinds kinds
  WHERE kinds.name = 'unc'
    AND NOT EXISTS (
      SELECT 1
      FROM memories existing
      WHERE existing.project_id = kinds.project_id
        AND existing.kind_id = kinds.id
        AND existing.description = 'Wireframes — editable UI proposals, exact revision refs, styling, reads, and linked-project scope'
    )
)
INSERT INTO memories (
  id,
  project_id,
  seq,
  description,
  kind_id,
  content,
  read_only,
  visibility
)
SELECT
  'memory_' || md5(project_id || ':unc:wireframes'),
  project_id,
  seq,
  'Wireframes — editable UI proposals, exact revision refs, styling, reads, and linked-project scope',
  kind_id,
  $wireframes$## Wireframes and presented files

- Use `present_wireframe` for an editable product UI proposal. Write the wireframe document to a JSON file, present that file, and keep the exact revision ref it returns, for example `unc://project/wireframe/3-2`. Cite exact revision refs in plans, assignments, decisions, and findings. A floating ref such as `unc://project/wireframe/3` may resolve to different revisions over time.
- Use `read` on a wireframe ref before revising or reviewing it. The read gives you the canonical JSON and a rendered PNG. Use the JSON as the revision source and the PNG to check the rendered result. Base every revision on the exact current revision ref.
- The first agent-created revision must be fully styled. This includes an agent creating a wireframe and the first agent revising a neutral human draft. Inspect the actual application UI first: read its code, then use `run_dev_server` and `playwright-cli` when available. Match its colors, typography, spacing, borders, and components. Supply complete theme tokens and every appearance target used by the document. Do not substitute a generic design system.
- `read` may open a directly linked project's wireframes, read-only. `present_wireframe` always writes to your host project. Linked access covers one project-link hop and ends when the link is revoked.
- Use `present_file` for screenshots, arbitrary files, diffs, and self-contained interactive HTML. Use `present_wireframe` when the user needs an editable structural UI proposal.
$wireframes$,
  false,
  15
FROM wireframe_guidance;
