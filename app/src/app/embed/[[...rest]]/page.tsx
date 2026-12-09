import { notFound } from "next/navigation";

export const dynamic = "force-dynamic";

/**
 * Every `/embed` path without its own page. It renders the bare embed 404
 * (`embed/not-found.tsx`) under the embed headers, never the root not-found,
 * which redirects into the signed-in app.
 */
export default function EmbedNotFoundPage(): never {
  notFound();
}
