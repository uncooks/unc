import { notFound } from "next/navigation";
import { connection } from "next/server";
import { TaskStateDot } from "@/components/task-state/task-state-dot";
import { taskStateCompactLabel } from "@/lib/task-state/presentation";
import {
  TASK_STATE_GALLERY_CASES,
  type TaskStateGalleryCase,
} from "@/components/task-state/fixtures/gallery-cases";
import { isTaskStateFixturePageEnabled } from "@/components/task-state/fixtures/gate";

function GalleryCard({
  galleryCase,
  anchor,
}: {
  galleryCase: TaskStateGalleryCase;
  anchor: boolean;
}) {
  return (
    <article
      id={anchor ? galleryCase.id : undefined}
      className="min-w-0 rounded-12 border border-line bg-content p-5"
    >
      <header className="mb-4 flex flex-col gap-1">
        <h3 className="text-14 font-semibold text-t1">{galleryCase.title}</h3>
        <p className="text-13 text-t3">{galleryCase.description}</p>
      </header>
      <div className="flex min-w-0 items-center gap-2 text-13 text-t2">
        <TaskStateDot state={galleryCase.state} facts={galleryCase.presentationFacts} />
        <span className="[overflow-wrap:anywhere]">
          {taskStateCompactLabel(galleryCase.state, galleryCase.presentationFacts)}
        </span>
      </div>
    </article>
  );
}

function GallerySection({
  title,
  description,
  constrained = false,
}: {
  title: string;
  description: string;
  constrained?: boolean;
}) {
  const headingId = constrained ? "constrained-gallery-heading" : "gallery-heading";

  return (
    <section
      aria-labelledby={headingId}
      className={constrained ? "min-w-0 max-w-[380px]" : "min-w-0"}
    >
      <header className="mb-4">
        <h2 id={headingId} className="text-16 font-semibold text-t1">
          {title}
        </h2>
        <p className="mt-1 text-13 text-t3">{description}</p>
      </header>
      <div className="flex min-w-0 flex-col gap-4">
        {TASK_STATE_GALLERY_CASES.map((galleryCase) => (
          <GalleryCard key={galleryCase.id} galleryCase={galleryCase} anchor={!constrained} />
        ))}
      </div>
    </section>
  );
}

export default async function TaskStateFixturePage() {
  await connection();
  if (!isTaskStateFixturePageEnabled(process.env)) notFound();

  return (
    <main className="min-h-screen px-4 py-8 sm:px-8 lg:px-10">
      <header className="mx-auto mb-8 max-w-7xl">
        <p className="sect">Fixture gallery</p>
        <h1 className="mt-2 text-16 font-semibold text-t1">Composite task states</h1>
        <p className="mt-2 max-w-2xl text-13 text-t3">
          Frozen legal states rendered through the shared task-state presentation contract.
        </p>
      </header>

      <div className="mx-auto grid max-w-7xl items-start gap-8 lg:grid-cols-[minmax(0,1fr)_380px]">
        <GallerySection
          title="Standard width"
          description="Every catalog case in its normal responsive container."
        />
        <GallerySection
          title="Constrained width"
          description="The same ordered catalog in a 380px column to exercise wrapping."
          constrained
        />
      </div>
    </main>
  );
}
