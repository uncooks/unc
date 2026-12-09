import { AppLoadingMark } from "@/components/app-loading-mark";

export default function DocumentLoading() {
  // On the page's own surface, so the wait and the page that replaces it are
  // one white column, and a selected sidebar tab joins it from the first frame.
  return (
    <div className="surface-page flex min-h-0 flex-1">
      <AppLoadingMark />
    </div>
  );
}
