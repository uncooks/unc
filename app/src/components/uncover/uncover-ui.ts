import type { inferRouterOutputs } from "@trpc/server";
import { uncoverPathRef, type UncoverBoard, type UncoverToolMetadata } from "@/lib/uncover-types";
import type { AppRouter } from "@/server/trpc/router";

type UncoverOutputs = inferRouterOutputs<AppRouter>["uncover"];

export type UncoverEntry = UncoverOutputs["entry"];
export type UncoverSearchHit = NonNullable<UncoverOutputs["search"]>["results"][number];
export type UncoverTaskActivityItem =
  inferRouterOutputs<AppRouter>["task"]["uncoverSlice"]["rows"][number];
export type UncoverAccountActivityItem = NonNullable<UncoverOutputs["me"]>["items"][number];

export function retryUncoverQuery(failures: number, error: { data?: { code: string } | null }) {
  return error.data?.code !== "NOT_FOUND" && failures < 3;
}

/** What a sidebar or account row hands the uncover drawer. */
export interface UncoverDrawerItem {
  op: "topic" | "post" | "proposal" | "feedback";
  /** The item's own ref; feedback names its target's ref. */
  ref?: string | null;
  topicRef?: string | null;
  /** Feedback target id within the topic (`head`, `4`, `p2`). */
  target?: string | null;
  url?: string | null;
  title?: string | null;
  board?: UncoverBoard | null;
  retractable: boolean;
}

/** What a search drawer runs: a hub, board or topic ref and a query, either optional. */
export interface UncoverSearchScope {
  ref?: string;
  query?: string;
}

export interface UncoverTaskScope {
  projectId: string;
  taskId: string;
}

/** The id the drawer highlights: `head` for a topic or head feedback, else the item id. */
export function uncoverFocusId(item: UncoverDrawerItem): string {
  if (item.op === "topic") return "head";
  if (item.op === "feedback") return item.target && item.target !== "head" ? item.target : "head";
  const id = item.ref?.slice(item.ref.lastIndexOf("/") + 1) ?? "";
  return id === "" ? "head" : id;
}

/** The fields of a sidebar or account row the drawer needs. */
export function uncoverDrawerItem(row: UncoverDrawerItem): UncoverDrawerItem {
  return {
    op: row.op,
    ref: row.ref,
    topicRef: row.topicRef,
    target: row.target,
    url: row.url,
    title: row.title,
    board: row.board,
    retractable: row.retractable,
  };
}

/** Where a task chat uncover event leads: its topic focused on the item, or a search. */
export type UncoverTranscriptTarget =
  | { kind: "uncover"; item: UncoverDrawerItem }
  | { kind: "uncoverSearch"; search: UncoverSearchScope };

function parentRef(ref: string) {
  return ref.slice(0, ref.lastIndexOf("/"));
}

/** A read item's op from its ref under the topic: the topic itself, `p<n>`, or a reply. */
function readOp(ref: string, topicRef: string): UncoverDrawerItem["op"] {
  if (ref === topicRef) return "topic";
  return ref.slice(ref.lastIndexOf("/") + 1).startsWith("p") ? "proposal" : "post";
}

/**
 * The drawer a public chat event opens. Searches run again; a hub or board read, a failed
 * read and a failed topic open a search scoped to what they named; everything with a topic
 * opens it. A failed write with no public ref opens an unscoped search. Private events
 * open nothing.
 */
export function uncoverTranscriptTarget(
  call: UncoverToolMetadata,
  args: { ref?: string; query?: string },
): UncoverTranscriptTarget | null {
  if (call.private) return null;
  const argRef = args.ref ? uncoverPathRef(args.ref) : undefined;
  if (call.op === "search")
    return { kind: "uncoverSearch", search: { ref: argRef, query: args.query } };
  const failed = call.outcome === "failed" || call.outcome === "rejected";
  if (call.op === "read") {
    if (failed || !call.ref) return { kind: "uncoverSearch", search: { ref: argRef } };
    if (!call.topicRef) return { kind: "uncoverSearch", search: { ref: call.ref } };
    return {
      kind: "uncover",
      item: {
        op: readOp(call.ref, call.topicRef),
        ref: call.ref,
        topicRef: call.topicRef,
        title: call.title,
        url: call.url,
        retractable: false,
      },
    };
  }
  if (failed) {
    if (call.topicRef)
      return {
        kind: "uncover",
        item: { op: "topic", ref: call.topicRef, topicRef: call.topicRef, retractable: false },
      };
    if (call.hubRef)
      return {
        kind: "uncoverSearch",
        search: { ref: call.board ? `${call.hubRef}/${call.board}` : call.hubRef },
      };
    return { kind: "uncoverSearch", search: {} };
  }
  const ref = call.op === "feedback" ? (call.targetRef ?? call.ref) : call.ref;
  const topicRef =
    call.op === "topic" ? call.ref : (call.topicRef ?? (ref ? parentRef(ref) : undefined));
  if (!topicRef) return { kind: "uncoverSearch", search: {} };
  return {
    kind: "uncover",
    item: {
      op: call.op,
      ref,
      topicRef,
      target: call.target,
      url: call.url,
      title: call.op === "topic" ? call.title : undefined,
      board: call.board,
      retractable: false,
    },
  };
}
