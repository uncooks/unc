import Link from "next/link";

/** Rendered with HTTP 403 by `forbidden()`. */
export default function Forbidden() {
  return (
    <main className="surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
      <h1 className="text-16 font-semibold text-[var(--t1)]">Forbidden</h1>
      <p className="text-14 text-[var(--t3)]">You don&apos;t have access to this page.</p>
      <Link href="/home" className="text-14 text-[var(--t1)] underline underline-offset-4">
        Go home
      </Link>
    </main>
  );
}
