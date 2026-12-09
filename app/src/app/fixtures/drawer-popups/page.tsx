import { notFound } from "next/navigation";
import { connection } from "next/server";
import { DrawerPopupsFixture } from "@/components/fixtures/drawer-popups-fixture";
import { fixturePageEnabled } from "@/lib/e2e-mode";

export default async function DrawerPopupsFixturePage() {
  await connection();
  if (!fixturePageEnabled(process.env)) notFound();

  return (
    <main className="min-h-screen px-4 py-8 sm:px-8 lg:px-10">
      <header className="mx-auto mb-8 max-w-7xl">
        <p className="sect">Fixture</p>
        <h1 className="mt-2 text-16 font-semibold text-t1">Popups over a drawer</h1>
        <p className="mt-2 max-w-2xl text-13 text-t3">
          Dialogs, popovers and sheets opened from inside a drawer keep keyboard and pointer input.
        </p>
      </header>
      <div className="mx-auto max-w-7xl">
        <DrawerPopupsFixture />
      </div>
    </main>
  );
}
