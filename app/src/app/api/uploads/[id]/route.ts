// Canonical plural attachment endpoint. Authorization is implemented by the
// shared upload handler: it joins the upload's projectId/taskId scope and
// resolves the backend object only after authorization. Legacy local locators
// remain contained under UPLOADS_DIR.
// Next statically reads route-segment config from this module, so `runtime`
// must be a local literal rather than a re-export. The request handler remains
// shared with the legacy singular endpoint.
export const runtime = "nodejs";
export { GET } from "../../upload/[id]/route";
