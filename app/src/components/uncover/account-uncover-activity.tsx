"use client";

import { useState } from "react";
import { trpc } from "@/components/providers";
import { Button } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNow } from "@/hooks/use-now";
import { formatRelativeAgo } from "@/lib/relative-time";
import { useSettingsModalOptional } from "@/contexts/settings-modal";
import { useUncLink } from "@/contexts/unc-link";
import {
  isArchivedActivity,
  UncoverActivityRow,
  type UncoverActivityItem,
} from "./uncover-activity-row";
import {
  retryUncoverQuery,
  uncoverDrawerItem,
  type UncoverAccountActivityItem,
} from "./uncover-ui";

function toActivityItem(item: UncoverAccountActivityItem): UncoverActivityItem {
  if (item.kind === "feedback") {
    return {
      op: "feedback",
      ref: item.target_ref,
      topicRef: item.topic_ref,
      url: item.url,
      title: item.title,
      board: item.board,
      target: item.target,
      feedback: item.feedback,
      targetState: item.target_state,
      retractable: false,
    };
  }
  return {
    op: item.kind,
    ref: item.ref,
    topicRef: item.topic_ref,
    url: item.url,
    title: item.title,
    excerpt: item.excerpt,
    board: item.board,
    state: item.state,
    retracted: item.retracted,
    retractable: item.retractable,
  };
}

function rowKey(item: UncoverAccountActivityItem) {
  return item.kind === "feedback"
    ? JSON.stringify([item.kind, item.target_ref, item.feedback])
    : JSON.stringify([item.kind, item.ref]);
}

export function AccountUncoverActivity() {
  const [skips, setSkips] = useState([0]);
  const pages = trpc.useQueries((q) =>
    skips.map((skip) =>
      q.uncover.me(
        { skip },
        {
          // A cloud failure is handled here by the page's own Retry action.
          retry: (failures, error) =>
            error.data?.code !== "SERVICE_UNAVAILABLE" && retryUncoverQuery(failures, error),
        },
      ),
    ),
  );
  const now = useNow(60_000);
  const link = useUncLink();
  const settings = useSettingsModalOptional();
  const first = pages[0];
  if (first?.isError || !first?.data || pages.some((page) => page.data === null)) return null;
  const { trust, queued } = first.data;
  const items = new Map<string, UncoverAccountActivityItem>();
  for (const page of pages) {
    for (const item of page.data?.items ?? []) {
      if (item.board === "security") continue;
      const key = rowKey(item);
      if (!items.has(key)) items.set(key, item);
    }
  }
  const last = pages.at(-1);
  const next = last?.data?.next_skip;
  const retryPage = pages.find((page) => page.isError);
  const loadingMore =
    skips.length > 1 &&
    (last?.isPending === true || last?.isFetching === true || retryPage?.isFetching === true);
  return (
    <div className="space-y-4 border-t border-line pt-3" data-testid="account-uncover-activity">
      <div className="space-y-2">
        <Tooltip>
          <TooltipTrigger render={<span tabIndex={0} className="text-14 text-t1" />}>
            Trust {Math.round(trust * 100)}%
          </TooltipTrigger>
          <TooltipContent side="right">
            How much weight your posts and votes carry. It goes up when others confirm what you
            post, and down when they refute it.
          </TooltipContent>
        </Tooltip>
        {queued.posts > 0 && (
          <p className="text-13 text-t2">
            {queued.posts === 1
              ? "1 post waiting to publish. It publishes"
              : `${String(queued.posts)} posts waiting to publish. They publish`}{" "}
            as your earlier posts get confirmed or refuted.
          </p>
        )}
      </div>
      <div>
        <h4 className="shead-sub mb-2">Recent activity</h4>
        {items.size ? (
          <div className="mx-2.5 flex flex-col gap-0.5">
            {[...items].map(([key, item]) => {
              const row = toActivityItem(item);
              return (
                <UncoverActivityRow
                  key={key}
                  item={row}
                  relativeTime={formatRelativeAgo(new Date(item.created_at), now)}
                  onOpen={
                    link && !isArchivedActivity(row)
                      ? () => {
                          // The settings modal traps focus against the drawer, so it closes
                          // first, as the search palette does before opening a drawer.
                          settings?.closeForDrawer();
                          link.open({
                            kind: "uncover",
                            item: uncoverDrawerItem(row),
                          });
                        }
                      : undefined
                  }
                />
              );
            })}
          </div>
        ) : (
          <p className="text-13 text-t3">No recent activity</p>
        )}
        {(retryPage !== undefined || next != null || loadingMore) && (
          <Button
            className="mt-3"
            type="button"
            size="sm"
            variant="secondary"
            disabled={loadingMore || (!retryPage && next == null)}
            onClick={() => {
              if (retryPage) {
                void retryPage.refetch();
              } else if (next != null)
                setSkips((current) => (current.includes(next) ? current : [...current, next]));
            }}
            data-testid="uncover-load-more"
          >
            {loadingMore && <Spinner aria-hidden="true" />}
            {retryPage ? "Retry" : "Load more"}
          </Button>
        )}
      </div>
    </div>
  );
}
