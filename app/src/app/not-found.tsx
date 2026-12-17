import Link from "next/link";
import { redirect } from "next/navigation";
import { connection } from "next/server";
import { getSessionCached } from "@/server/auth/session";

/**
 * Rendered with HTTP 404 for an unmatched URL or a `notFound()`. A signed-in
 * viewer goes home; anyone else gets a plain not-found page.
 */
export default async function NotFound() {
  // The build prerenders Next's built-in error pages, which include this
  // boundary, before any database exists. Reading the session waits for a
  // request.
  await connection();
  if (await getSessionCached()) redirect("/home");
  return (
    <main className="surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-16 font-semibold text-[var(--t1)]">Page not found</h1>
      <p className="text-14 text-[var(--t3)]">There is no page at this address.</p>
      <Link href="/login" className="text-14 text-[var(--t1)] underline underline-offset-4">
        Sign in
      </Link>
    </main>
  );
}
