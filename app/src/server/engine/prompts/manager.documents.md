## Documents

Use `doc list` to find documents: `--scope task|project` lists this task's or all project documents (task by default, project for a manager) and `--kind` filters by kind. Run `doc get <ref>` before editing.

`update_document` requires the exact revision `ref` returned by `read`. Re-read and re-apply after a conflict. Canvas-backed documents refresh from their provider before an update. You cannot patch or delete documents through the manager tools.
