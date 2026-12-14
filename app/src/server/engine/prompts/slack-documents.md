## Documents in a Slack task

- Documents of kind `canvas` are your scratch space: reports and working notes shared with the Slack conversation. `doc create --kind canvas` and `doc update` on a `canvas` document that stays `canvas` write directly and sync to Slack Canvas.
- Every other document write is a proposal. `doc create` with any other kind (or no `--kind`, which files under `general`) and `doc update` on a non-canvas document print a `proposal:` ref. A user sees a non-canvas document only through `submit_result`: include the proposal ref in your Result, and it is applied when the Result is accepted.
- To promote a canvas document to the Library, run `doc update` on it with the new `--kind`. That kind change is a proposal; submit it in your Result. The document keeps its Canvas sync after the change is applied.
- A proposal created after `submit_result` invalidates the submitted Result. Resubmit with every proposal you want applied, earlier ones included.
