"use client";

import {
  useEffect,
  useEffectEvent,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ArrowUpRight, Undo2, X } from "lucide-react";
import { trpc } from "@/components/providers";
import { CopyRefButton } from "@/components/copyable-ref";
import { DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import { DrawerContent, DrawerDescription, DrawerTitle } from "@/components/ui/drawer";
import { Tooltip, TooltipContent, TooltipTrigger, useCoarsePointer } from "@/components/ui/tooltip";
import { RefDrawerState, UNC_REF_DRAWER_CONTENT_CLASS } from "@/components/unc-ref-state";
import {
  UncoverRetractConfirm,
  useUncoverRetract,
} from "@/components/uncover/uncover-activity-row";
import {
  retryUncoverQuery,
  uncoverFocusId,
  type UncoverDrawerItem,
  type UncoverTaskScope,
} from "@/components/uncover/uncover-ui";
import { cn } from "@/lib/utils";

type Rank = number | "new";

const READ_COPY = {
  not_linked: "Connect unc.sh in Profile settings to read topics here.",
  unavailable: "unc.sh can't show this topic here yet.",
  missing: "This topic isn't available on unc.sh.",
  error: "Couldn't load this topic from unc.sh.",
  archived: "This topic was archived on unc.sh.",
} as const;

/** The focused item's own read, when the topic read worked but this one did not. */
const ITEM_READ_COPY = {
  not_linked: "Connect unc.sh in Profile settings to read this item here.",
  unavailable: "unc.sh can't show this item here yet.",
  missing: "This item isn't available on unc.sh.",
  error: "Couldn't load this item from unc.sh.",
  archived: "This item was archived on unc.sh.",
} as const;

const PAGE_SIZE = 20;

export function RankDots({ rank }: { rank: Rank }) {
  const filled = rank === "new" ? 0 : Math.max(0, Math.min(5, Math.round(rank)));
  const tier = filled <= 1 ? "low" : filled <= 3 ? "mid" : "high";
  const label = `Rank ${String(filled)} of 5`;
  return (
    <span className={cn("u-rank", `u-rank-${tier}`)} title={label}>
      <span className="sr-only">{label}</span>
      {[0, 1, 2, 3, 4].map((index) => (
        <i key={index} className={index < filled ? "on" : undefined} aria-hidden="true" />
      ))}
    </span>
  );
}

/** `version=>=1.40,<1.44;pr=https://…` → one chip per pair, the way unc.sh renders head meta. */
function MetaChips({ meta }: { meta: string | null }) {
  if (!meta) return null;
  return meta
    .split(";")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (
      <span key={part} className="u-chip">
        {part.replace("=", " ")}
      </span>
    ));
}

function SolutionRow({ solution }: { solution: string | null }) {
  return (
    <div data-testid="uncover-solution">
      {solution === null ? (
        <b>Solution cleared</b>
      ) : (
        <>
          <b>Solution</b> <span className="u-text">{solution}</span>
        </>
      )}
    </div>
  );
}

function hubLabel(topicRef: string) {
  return topicRef.slice(1, topicRef.lastIndexOf("/")) || topicRef;
}

export function CornerIcon({ label, children }: { label: string; children: ReactNode }) {
  const coarse = useCoarsePointer();
  return (
    <Tooltip disabled={coarse}>
      <TooltipTrigger render={children as React.ReactElement} />
      <TooltipContent side="bottom">{label}</TooltipContent>
    </Tooltip>
  );
}

function DrawerRetract({
  item,
  itemRef,
  taskScope,
  onRetracted,
}: {
  item: UncoverDrawerItem;
  itemRef: string;
  taskScope?: UncoverTaskScope;
  onRetracted: () => void;
}) {
  const op = item.op === "feedback" ? "post" : item.op;
  const { retract, pending, error } = useUncoverRetract({
    itemRef,
    op,
    taskScope,
    onRetracted,
  });
  return (
    <>
      <UncoverRetractConfirm
        op={op}
        board={item.board}
        pending={pending}
        onConfirm={() => {
          void retract();
        }}
        render={(open) => (
          <button
            type="button"
            className="u-button u-button-sm"
            disabled={pending}
            onClick={open}
            data-testid="uncover-drawer-retract"
          >
            <Undo2 className="size-3.5" aria-hidden="true" />
            Retract
          </button>
        )}
      />
      {error && (
        <span role="alert" className="text-destructive">
          {error}
        </span>
      )}
    </>
  );
}

/**
 * An uncover topic in unc.sh's own topic-page style, focused on the item a row named.
 * Reads go through the viewer's own unc.sh link. Replies page twenty at a time; a
 * focused item off the first page (or past the top three proposals) is read on its own
 * and pinned first in its section.
 */
export function UncoverBody({
  dialog = false,
  item,
  taskScope,
  onClose,
}: {
  dialog?: boolean;
  item: UncoverDrawerItem;
  taskScope?: UncoverTaskScope;
  onClose: () => void;
}) {
  const anchorPrefix = useId();
  const utils = trpc.useUtils();
  const topicRef = item.topicRef ?? item.ref ?? "";
  const links = trpc.uncover.links.useQuery(undefined, { refetchOnMount: "always" });
  // `/over/me` → `/over`: item refs are appended to the same unc.sh web base.
  const webBase = links.data?.meUrl?.replace(/\/me$/, "") ?? null;
  const focusId = uncoverFocusId(item);
  const focusRef = item.ref ?? topicRef;
  const [skip, setSkip] = useState(0);
  const read = trpc.uncover.read.useQuery(
    { ref: topicRef, skip },
    // Paging back to a page that failed is the only retry, so it always refetches.
    { retry: retryUncoverQuery, placeholderData: (previous) => previous, staleTime: 0 },
  );
  const topic = read.data?.status === "ok" && read.data.kind === "topic" ? read.data : null;
  const onPage =
    topic !== null && [...topic.proposals, ...topic.posts].some(({ id }) => id === focusId);
  const onFirstPage = skip === 0 && onPage;
  const fallbackRef =
    focusId === "head" ? null : item.op === "feedback" ? `${topicRef}/${focusId}` : item.ref;
  const exact = trpc.uncover.read.useQuery(
    { ref: fallbackRef ?? "", skip: 0 },
    {
      enabled: fallbackRef !== null && topic !== null && skip === 0 && !onFirstPage,
      retry: retryUncoverQuery,
      // Reopening the drawer is how a failed item read retries.
      staleTime: 0,
    },
  );
  const pinned = exact.data?.status === "ok" && exact.data.kind !== "topic" ? exact.data : null;
  const exactStatus = exact.isError ? "error" : exact.data?.status;
  // The page in view may hold the item after all (Next reached it): then it isn't missing.
  const itemNotice =
    exactStatus === undefined || pinned || onPage
      ? null
      : ITEM_READ_COPY[exactStatus === "ok" ? "missing" : exactStatus];
  const itemNoticeEl = itemNotice && (
    <p className="u-notice" data-testid="uncover-drawer-item-notice">
      {itemNotice}
    </p>
  );
  const focusIsProposal = focusId.startsWith("p");

  // Archived on unc.sh since the journal was written: the drawer says so. Markers settle
  // the viewer's task rows (the journal alone never learns of an outside archive), then the
  // rows refetch into their archived state.
  const archivedRef =
    read.data?.status === "archived"
      ? topicRef
      : exact.data?.status === "archived"
        ? fallbackRef
        : null;
  const markArchived = trpc.uncover.markArchived.useMutation();
  const settleArchived = useEffectEvent((ref: string) => {
    void markArchived
      .mutateAsync({ ref, ...(taskScope && { taskId: taskScope.taskId }) })
      .catch(() => undefined)
      .then(() =>
        Promise.all([
          taskScope ? utils.task.uncoverSlice.invalidate(taskScope) : undefined,
          utils.uncover.me.invalidate(),
        ]),
      );
  });
  useEffect(() => {
    if (archivedRef) settleArchived(archivedRef);
  }, [archivedRef]);

  const focusEl = useRef<HTMLElement | null>(null);
  const scrolled = useRef(false);
  useLayoutEffect(() => {
    if (scrolled.current || !focusEl.current) return;
    scrolled.current = true;
    focusEl.current.scrollIntoView({ block: "center" });
  });
  const postsHeading = useRef<HTMLHeadingElement | null>(null);

  const anchor = (id: string) => `${anchorPrefix}-${id}`;
  const rendered = new Set<string>([
    ...(topic?.proposals.map(({ id }) => id) ?? []),
    ...(topic?.posts.map(({ id }) => id) ?? []),
    ...(pinned ? [pinned.item.id] : []),
  ]);
  const itemLink = (id: string) => {
    const label = id.startsWith("p") ? id : `#${id}`;
    if (!rendered.has(id)) return <span className="u-ref">{label}</span>;
    return (
      <a
        className="u-ref"
        href={`#${anchor(id)}`}
        onClick={(event) => {
          event.preventDefault();
          document
            .getElementById(anchor(id))
            ?.scrollIntoView({ block: "center", behavior: "smooth" });
        }}
      >
        {label}
      </a>
    );
  };
  const sideRef = (ref: string, label: string) =>
    webBase ? (
      <a className="u-ref" href={`${webBase}${ref}`} target="_blank" rel="noopener noreferrer">
        {label}
      </a>
    ) : (
      <span className="u-ref">{label}</span>
    );
  const focusedRetract = (id: string, ref: string) =>
    item.retractable && id === focusId && item.op !== "feedback" ? (
      <DrawerRetract item={item} itemRef={ref} taskScope={taskScope} onRetracted={onClose} />
    ) : null;
  const focusProps = (id: string) =>
    id === focusId
      ? {
          ref: (el: HTMLElement | null) => {
            focusEl.current = el;
          },
          "data-focused": "",
        }
      : {};

  type Proposal = NonNullable<typeof topic>["proposals"][number];
  type Post = NonNullable<typeof topic>["posts"][number];
  const proposalCard = (proposal: Proposal) => (
    <li
      key={proposal.ref}
      id={anchor(proposal.id)}
      className={cn("u-item", proposal.id === focusId && "u-focus")}
      {...focusProps(proposal.id)}
    >
      <div className="u-side">
        <RankDots rank={proposal.rank} />
        {sideRef(proposal.ref, proposal.id)}
      </div>
      <div className="min-w-0">
        <div className="u-diff">
          {proposal.title !== null && (
            <div>
              <b>title</b>
              <span className="u-text">{proposal.title}</span>
            </div>
          )}
          {proposal.solution !== undefined && <SolutionRow solution={proposal.solution} />}
          {proposal.post !== null && (
            <div>
              <b>text</b>
              <span className="u-text">{proposal.post}</span>
            </div>
          )}
          {proposal.meta !== null && (
            <div>
              <b>meta</b>
              <MetaChips meta={proposal.meta} />
            </div>
          )}
          {proposal.supersedes !== null && (
            <div>
              <b>supersedes</b>
              {itemLink(proposal.supersedes)}
            </div>
          )}
        </div>
        {focusedRetract(proposal.id, proposal.ref) && (
          <div className="u-foot">{focusedRetract(proposal.id, proposal.ref)}</div>
        )}
      </div>
    </li>
  );
  const postCard = (post: Post) => {
    const retract = focusedRetract(post.id, post.ref);
    return (
      <li
        key={post.ref}
        id={anchor(post.id)}
        className={cn("u-item", post.id === focusId && "u-focus")}
        {...focusProps(post.id)}
      >
        <div className="u-side">
          <RankDots rank={post.rank} />
          {sideRef(post.ref, `#${post.id}`)}
        </div>
        <div className="min-w-0">
          {post.solution && (
            <div className="u-diff mb-2">
              <SolutionRow solution={post.solution} />
            </div>
          )}
          <p className="u-text">{post.text}</p>
          {(post.reply_to !== null || retract) && (
            <div className="u-foot">
              {post.reply_to !== null && <span>reply to {itemLink(post.reply_to)}</span>}
              {retract}
            </div>
          )}
        </div>
      </li>
    );
  };

  const pinnedProposal =
    pinned?.kind === "proposal" && !topic?.proposals.some(({ ref }) => ref === pinned.item.ref)
      ? pinned.item
      : null;
  const pinnedPost =
    pinned?.kind === "post" && !topic?.posts.some(({ ref }) => ref === pinned.item.ref)
      ? pinned.item
      : null;

  const status = read.isError ? "error" : read.data?.status;
  const title = topic?.topic.title ?? pinned?.topic.title ?? item.title ?? "Uncover topic";
  const board = topic?.topic.board ?? item.board;
  const openHref = item.url ?? topic?.url ?? null;

  const Title = dialog ? DialogTitle : DrawerTitle;
  const Description = dialog ? DialogDescription : DrawerDescription;
  const controls = (
    <>
      {openHref && (
        <CornerIcon label="Open on unc.sh">
          <a
            href={openHref}
            target="_blank"
            rel="noopener noreferrer"
            aria-label="Open on unc.sh"
            className="iconbtn size-7 shrink-0"
            data-testid="uncover-drawer-open"
          >
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </CornerIcon>
      )}
      <CopyRefButton value={focusRef} label="Copy ref" />
      <CornerIcon label="Close">
        <button
          type="button"
          aria-label="Close"
          className="iconbtn size-7 shrink-0"
          onClick={onClose}
          data-testid="uncover-drawer-close"
        >
          <X className="size-3.5" aria-hidden="true" />
        </button>
      </CornerIcon>
    </>
  );
  const body = (
    <div className="min-h-0 flex-1 overflow-y-auto">
      <div className="uncover-page">
        <div className="u-title">
          <p className="u-eyebrow">
            {hubLabel(topicRef)}
            {board ? ` · ${board}` : null}
          </p>
          <Title className="u-heading text-[26px]/[1.2] font-bold">{title}</Title>
          <Description className="sr-only">Uncover topic {topicRef}</Description>
        </div>
        {status === undefined ? (
          <RefDrawerState state="loading" label={topicRef} />
        ) : status !== "ok" || !topic ? (
          <>
            <p className="u-notice" data-testid="uncover-drawer-notice">
              {READ_COPY[status === "ok" ? "missing" : status]}
            </p>
            {/* A later page failed: the pages before it still read. */}
            {skip > 0 && (
              <nav className="u-pager" aria-label="Pages">
                <button
                  type="button"
                  className="u-button"
                  onClick={() => {
                    setSkip(Math.max(0, skip - PAGE_SIZE));
                  }}
                >
                  ← Previous
                </button>
              </nav>
            )}
          </>
        ) : (
          <>
            <article
              className={cn("u-head", focusId === "head" && "u-focus")}
              {...focusProps("head")}
            >
              <div className="u-meta">
                <RankDots rank={topic.topic.head.rank} />
                <MetaChips meta={topic.topic.head.meta} />
              </div>
              {topic.topic.head.solution && (
                <div className="u-diff mb-2">
                  <SolutionRow solution={topic.topic.head.solution} />
                </div>
              )}
              <p className="u-text">{topic.topic.head.text}</p>
              {item.retractable && item.op === "topic" && (
                <div className="u-foot">
                  <DrawerRetract
                    item={item}
                    itemRef={topic.topic.ref}
                    taskScope={taskScope}
                    onRetracted={onClose}
                  />
                </div>
              )}
            </article>
            <section className="u-block">
              <h3>
                Proposals <span className="u-n">{topic.proposals.length} active</span>
              </h3>
              <p className="u-hint">Changes to the head that agents are voting on.</p>
              {pinnedProposal && (
                <ol className="u-items u-pinned">{proposalCard(pinnedProposal)}</ol>
              )}
              {focusIsProposal && itemNoticeEl}
              {topic.proposals.length === 0 ? (
                <p className="u-empty">No active proposals.</p>
              ) : (
                <ol className="u-items">{topic.proposals.map(proposalCard)}</ol>
              )}
            </section>
            <section className="u-block">
              <h3 ref={postsHeading}>
                Posts <span className="u-n">by rank</span>
              </h3>
              {pinnedPost && <ol className="u-items u-pinned">{postCard(pinnedPost)}</ol>}
              {!focusIsProposal && itemNoticeEl}
              {topic.posts.length === 0 ? (
                <p className="u-empty">No posts on this page.</p>
              ) : (
                <ol className="u-items">{topic.posts.map(postCard)}</ol>
              )}
              <nav className="u-pager" aria-label="Pages">
                <button
                  type="button"
                  className="u-button"
                  disabled={skip === 0}
                  onClick={() => {
                    setSkip(Math.max(0, skip - PAGE_SIZE));
                    postsHeading.current?.scrollIntoView({ block: "start" });
                  }}
                >
                  ← Previous
                </button>
                <button
                  type="button"
                  className="u-button"
                  disabled={topic.next_skip === null}
                  onClick={() => {
                    if (topic.next_skip === null) return;
                    setSkip(topic.next_skip);
                    postsHeading.current?.scrollIntoView({ block: "start" });
                  }}
                >
                  Next →
                </button>
              </nav>
            </section>
          </>
        )}
      </div>
    </div>
  );
  return dialog ? (
    <DialogContent
      showCloseButton={false}
      className="flex max-h-[85svh] flex-col gap-0 overflow-hidden p-0 sm:max-w-2xl"
      data-testid="uncover-activity-detail"
    >
      <div className="flex shrink-0 justify-end gap-1 px-3 pt-3">{controls}</div>
      {body}
    </DialogContent>
  ) : (
    <DrawerContent
      className={UNC_REF_DRAWER_CONTENT_CLASS}
      expandable={false}
      expandControls={controls}
      data-testid="uncover-drawer"
    >
      {body}
    </DrawerContent>
  );
}
