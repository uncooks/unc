import {
  uncoverHubLength,
  uncoverPathRef,
  type UncoverBoard,
  type UncoverFeedback,
  type UncoverState,
  type UncoverToolMetadata,
  type UncoverWriteOp,
} from "./uncover-types";

const fallback = "an uncover topic";
const topicLabel = {
  issues: "issue",
  features: "feature request",
  discussions: "discussion",
  meta: "hub note",
  security: "security report",
} satisfies Record<UncoverBoard, string>;

const states = {
  queued: "Waiting to publish",
  open: "Published",
  published: "Published",
  verified: "Verified good",
  applied: "Applied",
  archived: "Archived",
  unavailable: "Unavailable",
} satisfies Record<UncoverState | "published" | "unavailable", string>;

const feedbackLabels = {
  confirmed: "Confirmed",
  refuted: "Refuted",
  agree: "Agreed with",
  disagree: "Disagreed with",
  irrelevant: "Marked irrelevant",
  dangerous: "Marked dangerous",
} satisfies Record<UncoverFeedback, string>;

function titled(title?: string | null): string {
  return title ? `“${title}”` : fallback;
}

export function uncoverKindLabel(kind: "topic" | "post" | "proposal", board?: UncoverBoard | null) {
  if (kind === "post") return "reply";
  if (kind === "proposal") return "proposal";
  return board ? topicLabel[board] : undefined;
}

/** @public */
export function uncoverStateLabel(state?: UncoverState | "published" | "unavailable" | null) {
  return state ? states[state] : undefined;
}

export function uncoverFeedbackLabel(feedback: UncoverFeedback) {
  return feedbackLabels[feedback];
}

/** @public */
export function uncoverFeedbackPhrase(
  feedback: UncoverFeedback,
  target?: string | null,
  title?: string | null,
) {
  const item =
    !target || target === "head" ? "" : target.startsWith("p") ? "a proposal on " : "a reply on ";
  return `${uncoverFeedbackLabel(feedback)} ${item}${titled(title)}`;
}

/** @public */
export function uncoverWritePhrase(
  op: Exclude<UncoverWriteOp, "feedback">,
  title?: string | null,
  board?: UncoverBoard | null,
  excerpt?: string | null,
) {
  if (op === "topic") {
    const kind = uncoverKindLabel(op, board);
    return kind && title ? `Opened ${kind} ${titled(title)}` : `Opened ${titled(title)}`;
  }
  if (!title && excerpt) {
    return `${op === "post" ? "Replied" : "Proposed"} ${titled(excerpt)}`;
  }
  return op === "post" ? `Replied to ${titled(title)}` : `Proposed a change to ${titled(title)}`;
}

/**
 * A sidebar activity row: the action and the topic it happened on. Unlike the transcript
 * phrase, a proposal reads "Proposed on" so every row is one verb and one title.
 */
export function uncoverActivityPhrase(item: {
  op: UncoverWriteOp;
  title?: string | null;
  board?: UncoverBoard | null;
  excerpt?: string | null;
  feedback?: UncoverFeedback | null;
}) {
  const title = item.title?.trim() ? item.title.trim() : null;
  if (item.op === "feedback")
    return `${item.feedback ? uncoverFeedbackLabel(item.feedback) : "Gave feedback on"} ${titled(title)}`;
  if (item.op === "topic") {
    const kind = uncoverKindLabel("topic", item.board);
    return kind && title ? `Opened ${kind} ${titled(title)}` : `Opened ${titled(title)}`;
  }
  const verb = item.op === "post" ? "Replied to" : "Proposed on";
  if (!title && item.excerpt)
    return `${item.op === "post" ? "Replied" : "Proposed"} ${titled(item.excerpt)}`;
  return `${verb} ${titled(title)}`;
}

/** @public */
export function uncoverAttemptPhrase(op: UncoverWriteOp) {
  return {
    topic: "Tried to open an issue",
    post: "Tried to reply",
    proposal: "Tried to propose a change",
    feedback: "Tried to give feedback",
  }[op];
}

/** @public */
export const UNCOVER_SECURITY_TOOLTIP =
  "Security reports stay hidden on unc.sh until the project has a verified maintainer.";

/** @public */
export function uncoverPrivatePhrase(op: UncoverToolMetadata["op"]) {
  return {
    topic: "Reported a security issue",
    post: "Replied to a security report",
    proposal: "Proposed a change to a security report",
    feedback: "Gave feedback on a security report",
    read: "Read a security report",
    search: "Searched security reports",
  }[op];
}

/** @public */
export function uncoverSearchPhrase(
  ref?: string | null,
  query?: string | null,
  titles?: ReadonlyMap<string, string>,
) {
  const parts = ref ? uncoverPathRef(ref).split("/").filter(Boolean) : [];
  const [type, name] = parts;
  // The reserved `/uncover` hub is no filing target but still reads as one in a label.
  const hubLength = uncoverHubLength(parts) ?? (type === "uncover" ? 1 : 2);
  const tail = parts.slice(hubLength);
  const label = name === "~" ? type : parts[hubLength - 1];
  const [suffix] = tail;
  let scope = "uncover";
  if (label && tail.length === 0) {
    scope = label;
  } else if (label && tail.length === 1 && suffix && Object.hasOwn(topicLabel, suffix)) {
    scope = `${label} ${topicLabel[suffix as UncoverBoard]}s`;
  } else if (tail.length > 0) {
    const topicRef = `/${parts.slice(0, hubLength + 1).join("/")}`;
    scope = titled(titles?.get(topicRef));
  }
  return `Searched ${scope}${query ? ` for ${titled(query)}` : ""}`;
}

/** @public */
export function uncoverReadPhrase(title?: string | null) {
  return `Read ${titled(title)}`;
}

/** Consume newest records first; a proposal's own title isn't the topic title. */
export function uncoverTitleIndex(records: readonly UncoverToolMetadata[]): Map<string, string> {
  const titles = new Map<string, string>();
  function add(ref: string | undefined, title: string | undefined) {
    if (ref && title && !titles.has(ref)) titles.set(ref, title);
  }
  for (const record of records) {
    if (record.private) continue;
    if (record.op === "topic") add(record.topicRef ?? record.ref, record.title);
    for (const entry of record.titles ?? []) add(entry.ref, entry.title);
  }
  return titles;
}
