"use client";

import { ArrowUpRight } from "lucide-react";
import { useState, type ReactNode } from "react";
import { trpc } from "@/components/providers";
import { Button, buttonVariants } from "@/components/ui/button";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useNow } from "@/hooks/use-now";
import { formatRelativeAgo } from "@/lib/relative-time";
import { Dialog } from "@/components/ui/dialog";
import { SettingsPageControls, SettingsSection, SettingsTable } from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import { UncoverBody } from "@/components/unc-ref/uncover-body";
import { uncoverActivityPhrase } from "@/lib/uncover-copy";
import {
  isArchivedActivity,
  activityTooltip,
  RowRetract,
  type UncoverActivityItem,
} from "./uncover-activity-row";
import { retryUncoverQuery, type UncoverAccountActivityItem } from "./uncover-ui";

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

function ActivityRow({
  item,
  now,
  navigating,
  onOpen,
}: {
  item: UncoverAccountActivityItem;
  now: Date;
  navigating: boolean;
  onOpen: (item: UncoverActivityItem) => void;
}) {
  const row = toActivityItem(item);
  const archived = isArchivedActivity(row);
  const label = uncoverActivityPhrase(row);
  const renderRow = (action?: ReactNode, error?: ReactNode) => (
    <TableRow className="row-host" data-testid="uncover-activity-row">
      <TableCell className="text-14">
        <Tooltip key={archived ? "static" : "button"}>
          <TooltipTrigger
            render={
              archived ? (
                <span tabIndex={0} className="block truncate text-t3" />
              ) : (
                <button
                  type="button"
                  disabled={navigating}
                  className="block w-full truncate text-left text-t1"
                  onClick={() => {
                    onOpen(row);
                  }}
                />
              )
            }
          >
            {label}
          </TooltipTrigger>
          <TooltipContent className="break-words">
            <span>{activityTooltip(row)}</span>
            <span className="block">{label}</span>
            {row.excerpt && <span className="block">{row.excerpt}</span>}
          </TooltipContent>
        </Tooltip>
        {error}
      </TableCell>
      <TableCell className="text-13 text-t2 tabular-nums">
        {formatRelativeAgo(new Date(item.created_at), now)}
      </TableCell>
      <TableCell className="py-1">{action}</TableCell>
    </TableRow>
  );
  return !archived && row.retractable && row.ref ? (
    <RowRetract renderRow={renderRow} item={row} itemRef={row.ref} />
  ) : (
    renderRow()
  );
}

export function AccountUncoverActivity({ children }: { children: ReactNode }) {
  const [detail, setDetail] = useState<UncoverActivityItem | null>(null);
  const links = trpc.uncover.links.useQuery();
  const utils = trpc.useUtils();
  const [skips, setSkips] = useState([0]);
  const [loading, setLoading] = useState(false);
  const [retry, setRetry] = useState<number[] | null>(null);
  const index = skips.length - 1;
  const offset = skips[index] ?? 0;
  const {
    data: page,
    isError,
    isFetching,
    refetch,
  } = trpc.uncover.me.useQuery(
    { skip: offset },
    {
      retry: (failures, error) =>
        error.data?.code !== "SERVICE_UNAVAILABLE" && retryUncoverQuery(failures, error),
    },
  );
  const now = useNow(60_000);

  // Fetch before committing the cursor. A failed request keeps the current rows and
  // range; a successful null result means the entire feed is unavailable.
  async function navigate(path: number[]) {
    setLoading(true);
    setRetry(null);
    try {
      await utils.uncover.me.fetch({ skip: path.at(-1) ?? 0 }, { staleTime: 0, retry: false });
      setSkips(path);
    } catch {
      setRetry(path);
    } finally {
      setLoading(false);
    }
  }

  const refreshError = isError && page !== null && (
    <div role="alert" className="flex items-center gap-2 text-13 text-t2">
      {page ? "Couldn’t refresh activity." : "Couldn’t load activity."}
      <Button
        type="button"
        size="sm"
        variant="secondary"
        disabled={isFetching}
        onClick={() => void refetch()}
      >
        Retry
      </Button>
    </div>
  );
  if (!page) {
    return (
      <SettingsSection title="Uncover">
        {children}
        {refreshError}
      </SettingsSection>
    );
  }
  const { trust, queued, next_skip: next } = page;
  const items = new Map<string, UncoverAccountActivityItem>();
  for (const item of page.items) {
    if (item.board !== "security") items.set(rowKey(item), item);
  }
  const profile = links.data?.meUrl;
  return (
    <SettingsSection
      title="Uncover"
      compactHeader
      action={
        profile && (
          <Tooltip>
            <TooltipTrigger
              render={
                <a
                  className={buttonVariants({ variant: "secondary", size: "sm" })}
                  href={profile}
                  target="_blank"
                  rel="noopener noreferrer"
                />
              }
            >
              Trust {Math.round(trust * 100)}% <ArrowUpRight aria-hidden="true" />
            </TooltipTrigger>
            <TooltipContent>
              How much weight your posts and votes carry. It goes up when others confirm what you
              post, and down when they refute it.
            </TooltipContent>
          </Tooltip>
        )
      }
    >
      {children}
      <div className="space-y-2 border-t border-line pt-3" data-testid="account-uncover-activity">
        {queued.posts > 0 && (
          <p className="text-13 text-t2">
            {queued.posts === 1
              ? "1 post waiting to publish. It publishes"
              : `${String(queued.posts)} posts waiting to publish. They publish`}{" "}
            as your earlier posts get confirmed or refuted.
          </p>
        )}

        <h4 className="shead-sub">Recent activity</h4>
        {refreshError}
        {items.size ? (
          <SettingsTable
            className="table-fixed"
            columns={[
              { key: "activity", label: "Activity" },
              { key: "time", label: "When", className: "w-24" },
              { key: "action", label: <span className="sr-only">Actions</span>, className: "w-10" },
            ]}
          >
            {[...items].map(([key, item]) => (
              <ActivityRow
                key={key}
                item={item}
                now={now}
                navigating={loading}
                onOpen={setDetail}
              />
            ))}
          </SettingsTable>
        ) : (
          <p className="text-13 text-t3">No recent activity</p>
        )}
        {(index > 0 || next != null) && (
          <SettingsPageControls
            current={index}
            pageCount={index + (next == null ? 1 : 2)}
            range={
              <span className="flex items-center gap-2">
                {items.size ? `${String(offset + 1)}–${String(offset + items.size)}` : null}
                {loading ? (
                  <Spinner />
                ) : (
                  retry && (
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => void navigate(retry)}
                    >
                      Retry
                    </Button>
                  )
                )}
              </span>
            }
            disabled={loading}
            onPageChange={(target) => {
              if (target < index) void navigate(skips.slice(0, target + 1));
              else if (target > index && next != null && next > offset)
                void navigate([...skips, next]);
            }}
          />
        )}
      </div>
      <Dialog
        open={detail !== null}
        onOpenChange={(open) => {
          if (!open) setDetail(null);
        }}
      >
        {detail && (
          <UncoverBody
            dialog
            item={detail}
            onClose={() => {
              setDetail(null);
            }}
          />
        )}
      </Dialog>
    </SettingsSection>
  );
}
