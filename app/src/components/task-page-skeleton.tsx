import { Skeleton, SkeletonStatus } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

/**
 * A task page before its data arrives: the route's `loading.tsx`, and the
 * chat and setup views' own hydration windows. Drawn on the page that replaces
 * it, on the same `.surface-page`, so the selected sidebar row's carve-out tab
 * joins a white page from the first frame and the content lands where the bars
 * already were.
 *
 * - `chat`: the transcript column of `chat-transcript.tsx` (`max-w-4xl`, 24px
 *   left / 48px right gutter) with the `task-chat-header.tsx` document header,
 *   two message rows, and the composer strip of `chat-composer.tsx` under its
 *   hairline.
 * - `setup`: the column of `task-setup-view.tsx`: title, slug, content field
 *   and the label/control rows of its settings sections.
 *
 * Holds no editor: the chat's hydration gate promises no composer exists
 * before the data does.
 */
export function TaskPageSkeleton({
  variant = "chat",
  className,
  "data-testid": testId,
}: {
  variant?: "chat" | "setup";
  className?: string;
  "data-testid"?: string;
}) {
  return (
    <SkeletonStatus
      className={cn(
        "surface-page flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden",
        className,
      )}
      data-testid={testId}
      data-variant={variant}
    >
      {variant === "chat" ? <ChatBody /> : <SetupBody />}
    </SkeletonStatus>
  );
}

/** The zero-width space gives a row the text's own line box, so a bar row is
 *  exactly as tall as the line that replaces it. */
const LINE_BOX = "​";

function ChatBody() {
  return (
    <>
      <div className="min-h-0 flex-1 overflow-hidden">
        <div className="mx-auto flex w-full max-w-4xl flex-col gap-3 pt-4 pr-12 pl-6 text-15">
          <div className="flex flex-col gap-2 border-b border-line pb-2">
            <div className="flex items-center gap-2 text-16 font-semibold">
              {LINE_BOX}
              <Skeleton className="h-3.5 w-8 shrink-0" />
              <Skeleton className="h-4 w-2/5" />
            </div>
          </div>
          <MessageRow avatar lines={[72, 58]} />
          <MessageRow lines={[80, 46]} />
        </div>
      </div>
      <div className="border-t border-line">
        <div className="mx-auto w-full max-w-4xl py-2 pr-12 pl-6">
          <div className="flex h-8 items-center">
            <Skeleton className="h-3.5 w-2/5" />
          </div>
        </div>
      </div>
    </>
  );
}

/** One transcript row: the 28px sender track, then the message column. */
function MessageRow({ avatar = false, lines }: { avatar?: boolean; lines: readonly number[] }) {
  return (
    <div className="grid grid-cols-[1.75rem_minmax(0,1fr)] items-start gap-x-2">
      <div>{avatar ? <Skeleton className="size-7 rounded-full" /> : null}</div>
      <div className="flex flex-col gap-2 pt-1">
        {avatar ? <Skeleton className="h-3 w-24" /> : null}
        {lines.map((width, i) => (
          <Skeleton key={i} className="h-3.5" style={{ width: `${String(width)}%` }} />
        ))}
      </div>
    </div>
  );
}

const SETTING_SECTIONS = [
  { label: "w-16", rows: [56, 64, 48] },
  { label: "w-20", rows: [40, 52, 44] },
];

function SetupBody() {
  return (
    <div className="flex flex-1 items-start overflow-hidden">
      <div className="mx-auto flex w-full min-w-0 max-w-4xl flex-col gap-5 py-8 pr-12 pl-6 max-sm:px-4">
        <div className="flex flex-col gap-1">
          <div className="flex items-center gap-2 text-16 font-semibold">
            {LINE_BOX}
            <Skeleton className="h-3.5 w-7 shrink-0" />
            <Skeleton className="h-4 w-1/3" />
          </div>
          <div className="flex h-4 items-center">
            <Skeleton className="h-3 w-1/5" />
          </div>
        </div>
        <Skeleton className="h-10 w-full" />
        {SETTING_SECTIONS.map((section, si) => (
          <div key={si} className="flex flex-col gap-3">
            <Skeleton className={cn("h-3", section.label)} />
            {section.rows.map((width, ri) => (
              <div key={ri} className="flex items-center justify-between gap-4">
                <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                  <Skeleton className="h-3.5 w-28" />
                  <Skeleton className="h-3" style={{ width: `${String(width)}%` }} />
                </div>
                <Skeleton className="h-7 w-24 shrink-0" />
              </div>
            ))}
          </div>
        ))}
      </div>
    </div>
  );
}
