"use client";

import { useRef, useState } from "react";
import { trpc } from "@/components/providers";
import { RefDrawerContent } from "@/components/ref-header/ref-drawer-content";
import { RefHeader } from "@/components/ref-header/ref-header";
import { RankDots } from "@/components/unc-ref/uncover-body";
import { RefDrawerState, UNC_REF_DRAWER_CONTENT_CLASS } from "@/components/unc-ref-state";
import {
  retryUncoverQuery,
  type UncoverSearchScope,
  type UncoverTaskScope,
} from "@/components/uncover/uncover-ui";
import { useUncLink } from "@/contexts/unc-link";
import { uncoverKindLabel } from "@/lib/uncover-copy";

const SEARCH_COPY = {
  not_linked: "Connect unc.sh in Profile settings to search uncover here.",
  unavailable: "unc.sh can't search here yet.",
  missing: "unc.sh doesn't know this hub or topic.",
  error: "Couldn't search unc.sh.",
} as const;

const PAGE_SIZE = 20;

/**
 * An uncover search, run again with the viewer's own unc.sh link: the search a task chat
 * event named, or a hub or board an agent read. Hits page twenty at a time; each opens
 * the topic drawer focused on that hit, stacked over this one.
 */
export function UncoverSearchBody({
  search,
  taskScope,
}: {
  search: UncoverSearchScope;
  taskScope?: UncoverTaskScope;
}) {
  const link = useUncLink();
  const [skip, setSkip] = useState(0);
  const ref = search.ref === "" ? undefined : search.ref;
  const query = search.query === "" ? undefined : search.query;
  const browse = trpc.uncover.browse.useQuery(
    { ref, query, skip },
    // Paging back to a page that failed is the only retry, so it always refetches.
    { retry: retryUncoverQuery, placeholderData: (previous) => previous, staleTime: 0 },
  );
  const status = browse.isError ? "error" : browse.data?.status;
  const page = browse.data?.status === "ok" ? browse.data : null;
  const listHeading = useRef<HTMLHeadingElement | null>(null);
  const turn = (next: number) => {
    setSkip(next);
    listHeading.current?.scrollIntoView({ block: "start" });
  };

  return (
    <RefDrawerContent
      className={UNC_REF_DRAWER_CONTENT_CLASS}
      expandable={false}
      data-testid="uncover-search-drawer"
      header={
        <RefHeader
          surface="drawer"
          kind="search"
          kindLabel="Uncover search"
          title={query ? `“${query}”` : "Top results"}
          refValue={ref ?? null}
        />
      }
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="uncover-page">
          {status === undefined ? (
            <RefDrawerState state="loading" label={query ?? ref ?? "uncover"} />
          ) : !page ? (
            <>
              <p className="u-notice" data-testid="uncover-search-notice">
                {SEARCH_COPY[status === "ok" ? "missing" : status]}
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
            <section className="u-block mt-0">
              <h3 ref={listHeading}>
                Results <span className="u-n">by rank</span>
              </h3>
              {page.results.length === 0 ? (
                <p className="u-empty">No results.</p>
              ) : (
                <ol className="u-items">
                  {page.results.map((hit) => (
                    <li key={hit.ref}>
                      <button
                        type="button"
                        className="u-item u-result"
                        data-testid="uncover-search-result"
                        disabled={!link}
                        onClick={() => {
                          link?.open({
                            kind: "uncover",
                            item: {
                              op: hit.kind,
                              ref: hit.ref,
                              topicRef: hit.topicRef,
                              title: hit.kind === "topic" ? hit.title : null,
                              board: hit.board,
                              retractable: false,
                            },
                            taskScope,
                          });
                        }}
                      >
                        <span className="u-side">
                          <RankDots rank={hit.rank} />
                        </span>
                        <span className="min-w-0">
                          <span className="u-result-kind">
                            {uncoverKindLabel(hit.kind, hit.board) ?? hit.kind}
                          </span>
                          <span className="u-result-title">{hit.title}</span>
                          {typeof hit.solution === "string" && (
                            <span className="u-text line-clamp-2" data-testid="uncover-solution">
                              <b>Solution:</b> {hit.solution}
                            </span>
                          )}
                          {hit.snippet && (
                            <span className="u-text line-clamp-3">{hit.snippet}</span>
                          )}
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              )}
              <nav className="u-pager" aria-label="Pages">
                <button
                  type="button"
                  className="u-button"
                  disabled={skip === 0}
                  onClick={() => {
                    turn(Math.max(0, skip - PAGE_SIZE));
                  }}
                >
                  ← Previous
                </button>
                <button
                  type="button"
                  className="u-button"
                  disabled={page.next_skip === null}
                  onClick={() => {
                    if (page.next_skip !== null) turn(page.next_skip);
                  }}
                >
                  Next →
                </button>
              </nav>
            </section>
          )}
        </div>
      </div>
    </RefDrawerContent>
  );
}
