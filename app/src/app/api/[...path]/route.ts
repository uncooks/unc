/** Unmatched API paths answer a JSON 404 instead of the page fallback's redirect to /home. */
function notFound(): Response {
  return Response.json({ error: "not_found" }, { status: 404 });
}

export const GET = notFound;
export const HEAD = notFound;
export const POST = notFound;
export const PUT = notFound;
export const DELETE = notFound;
export const PATCH = notFound;
export const OPTIONS = notFound;
