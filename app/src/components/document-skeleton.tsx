import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/** Ragged on purpose, so the column reads as prose rather than as a bar. */
const PROSE_WIDTHS = [92, 84, 96, 61, 88, 79, 94, 45];

/**
 * A document that is not loaded yet, on the revision view's own geometry: the
 * `px-5 py-4` title header over its border, then lines of prose. Used wherever
 * a document loads that is not the document page itself — a drawer, a revision
 * picked inside an already loaded page — since the page alone waits on the
 * brand mark.
 */
export function DocumentSkeleton({
  className,
  "data-testid": testId,
}: {
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <SkeletonStatus
      className={cn("flex min-h-0 min-w-0 flex-1 flex-col", className)}
      data-testid={testId}
    >
      {/* The zero-width space gives the row the title's own line box, so the
          header is exactly as tall as the one that replaces it. */}
      <div className="flex items-center border-b border-line px-5 py-4 text-16 font-semibold">
        {"​"}
        <Skeleton className="h-4 w-2/5" />
      </div>
      <div className="flex flex-col gap-3 px-5 py-5">
        {PROSE_WIDTHS.map((width, i) => (
          <Skeleton key={i} className="h-3" style={{ width: `${String(width)}%` }} />
        ))}
      </div>
    </SkeletonStatus>
  );
}
