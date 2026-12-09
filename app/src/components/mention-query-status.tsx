import { Skeleton } from "@/components/ui/skeleton";

/**
 * Uneven widths on purpose: a column of identical bars reads as a progress bar
 * rather than as names.
 */
const SKELETON_WIDTHS = [58, 72, 44];

/**
 * Placeholder rows on the popover's own row geometry, so results land where
 * the skeleton already put them. A section-label bar leads only when nothing
 * has rendered yet; under real rows the skeleton trails the list.
 */
function MentionSkeleton({ withLabel }: { withLabel: boolean }) {
  return (
    <div aria-hidden data-testid="mention-skeleton" className="not-first:mt-1">
      {withLabel && (
        <div className="flex h-[26px] items-center px-2.5">
          <Skeleton className="h-2 w-16" />
        </div>
      )}
      {SKELETON_WIDTHS.map((width) => (
        <div key={width} className="flex h-8 items-center gap-2 px-2.5">
          <Skeleton className="size-4 shrink-0" />
          <Skeleton className="h-3" style={{ width: `${String(width)}%` }} />
        </div>
      ))}
    </div>
  );
}

/** Status rows do not participate in mention keyboard navigation. */
export function MentionQueryStatus({
  isLoading,
  hasFilesError,
  hasRows,
}: {
  isLoading: boolean;
  hasFilesError: boolean;
  hasRows: boolean;
}) {
  return (
    <>
      {isLoading && (
        <div role="status">
          <span className="sr-only">Loading suggestions...</span>
          <MentionSkeleton withLabel={!hasRows} />
        </div>
      )}
      {hasFilesError && (
        <div role="status" className="px-2.5 py-1.5 text-13 text-t3">
          Could not load repository files
        </div>
      )}
    </>
  );
}
