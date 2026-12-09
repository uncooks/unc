import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";

/**
 * Placeholder rows shaped like a diff while it loads. Each row has the
 * gutter and code columns of the real diff, so the content replaces the rows
 * without shifting the pane.
 */
export function DiffSkeleton() {
  // Line widths in percent of the pane. They differ row to row the way lines
  // of code do.
  const widths = [72, 45, 88, 60, 34, 79, 52, 66, 41, 84, 58, 70];
  return (
    <SkeletonStatus className="flex flex-1 flex-col gap-1.5 p-3" data-testid="diff-skeleton">
      {widths.map((w, i) => (
        <div key={i} className="flex items-center gap-3">
          {/* The gutter column, 2rem wide, where the diff's line numbers go. */}
          <Skeleton className="h-3 w-8 shrink-0" />
          <Skeleton className="h-3" style={{ width: `${String(w)}%` }} />
        </div>
      ))}
    </SkeletonStatus>
  );
}
