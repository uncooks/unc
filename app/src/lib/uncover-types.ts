import { z } from "zod";

export const UNCOVER_BOARDS = ["issues", "features", "discussions", "meta", "security"] as const;
export const UNCOVER_FEEDBACK_KINDS = [
  "confirmed",
  "refuted",
  "agree",
  "disagree",
  "irrelevant",
  "dangerous",
] as const;
export const UNCOVER_ITEM_STATES = ["queued", "open", "verified", "applied", "archived"] as const;
export const UNCOVER_WRITE_OPS = ["topic", "post", "proposal", "feedback"] as const;

export type UncoverBoard = (typeof UNCOVER_BOARDS)[number];
export type UncoverFeedback = (typeof UNCOVER_FEEDBACK_KINDS)[number];
export type UncoverState = (typeof UNCOVER_ITEM_STATES)[number];
export type UncoverWriteOp = (typeof UNCOVER_WRITE_OPS)[number];

export const uncoverToolMetadataSchema = z.object({
  op: z.enum(["search", "read", ...UNCOVER_WRITE_OPS]),
  outcome: z.enum(["published", "queued", "ok", "rejected", "failed"]),
  private: z.boolean().optional(),
  rule: z.string().optional(),
  hint: z.string().optional(),
  ref: z.string().optional(),
  topicRef: z.string().optional(),
  targetRef: z.string().optional(),
  /** A failed or rejected topic's hub, kept so the row can open a search scoped to it. */
  hubRef: z.string().optional(),
  url: z.string().optional(),
  board: z.enum(UNCOVER_BOARDS).optional(),
  title: z.string().optional(),
  excerpt: z.string().max(127).optional(),
  target: z.string().optional(),
  feedback: z.enum(UNCOVER_FEEDBACK_KINDS).optional(),
  titles: z
    .array(z.object({ ref: z.string(), title: z.string() }))
    .max(10)
    .optional(),
});

export type UncoverToolMetadata = z.infer<typeof uncoverToolMetadataSchema>;

export function isPrivateUncoverRef(ref: string): boolean {
  return ref.split("/").some((segment) => /^s[a-z2-7]{26}$/.test(segment));
}

/** Hub segments per documented package type; `npm` grows to 3 with an `@scope`. */
const HUB_ARITY: Record<string, number> = {
  cargo: 2,
  pypi: 2,
  gem: 2,
  nuget: 2,
  generic: 2,
  gitlab: 2,
  golang: 2,
  npm: 2,
  maven: 3,
  github: 3,
};
/** GitLab and Go join their path segments with `:`. */
const REF_SEGMENT = /^[A-Za-z0-9@._~:+-]+$/;
const MAX_REF_LENGTH = 256;

/**
 * How many leading segments name the hub: `/unc`, `/<type>/<name>`, `/npm/@scope/name`,
 * `/maven/<group>/<artifact>`, `/github/<org>/<repo>`, or an ecosystem `/<type>/~`. Null when
 * the first segment is no documented hub, which includes the reserved `uncover`.
 */
export function uncoverHubLength(segments: readonly string[]): number | null {
  const [type, name] = segments;
  if (type === "unc") return 1;
  const arity = type !== undefined && Object.hasOwn(HUB_ARITY, type) ? HUB_ARITY[type] : undefined;
  if (arity === undefined) return null;
  if (name === "~") return 2;
  return type === "npm" && name?.startsWith("@") ? 3 : arity;
}

function publicRefSegments(ref: string): string[] | null {
  if (ref.length > MAX_REF_LENGTH || !ref.startsWith("/") || isPrivateUncoverRef(ref)) return null;
  const segments = ref.slice(1).split("/");
  return segments.every((segment) => REF_SEGMENT.test(segment)) ? segments : null;
}

/** A public hub ref in the documented grammar, nothing more. */
export function isUncoverHubRef(ref: string): boolean {
  const segments = publicRefSegments(ref);
  return segments !== null && uncoverHubLength(segments) === segments.length;
}

/** A public hub ref followed by one numeric topic id. */
export function isUncoverTopicRef(ref: string): boolean {
  const segments = publicRefSegments(ref);
  const hubLength = segments && uncoverHubLength(segments);
  return (
    segments !== null &&
    hubLength != null &&
    segments.length === hubLength + 1 &&
    /^[1-9]\d*$/.test(segments[hubLength] ?? "")
  );
}

/** The server's path ref for a host-qualified one (`[https://]unc.sh/over/npm/x` → `/npm/x`). */
export function uncoverPathRef(ref: string): string {
  return ref.replace(/^(?:https:\/\/)?[^/]+\/over(?=\/)/, "");
}
