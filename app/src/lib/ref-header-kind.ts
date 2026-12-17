import {
  Bot,
  BotMessageSquare,
  GitBranch,
  GitCommitHorizontal,
  Globe,
  Search,
  Waypoints,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import { REF_KIND_ICON, type RefKind } from "@/lib/ref-kind";

/**
 * What a ref drawer or dialog header can name in its strip.
 *
 * A superset of the ref-pill kinds: headers also front surfaces that no pill
 * ever links to (a commit, a search, a diagram). Kept apart from `REF_KINDS`
 * because that list is the pill vocabulary and builds the icon sprite.
 */
export type RefHeaderKind =
  | RefKind
  | "role"
  | "commit"
  | "branch"
  | "diagram"
  | "search"
  | "workflow"
  | "subagent"
  | "uncover";

/** Index it directly in render: a component looked up through a call reads as one created there. */
export const REF_HEADER_KIND_ICON: Record<RefHeaderKind, LucideIcon> = {
  ...REF_KIND_ICON,
  role: Bot,
  commit: GitCommitHorizontal,
  branch: GitBranch,
  // The glyph the diagram dialog already titles itself with.
  diagram: Workflow,
  search: Search,
  workflow: Waypoints,
  subagent: BotMessageSquare,
  uncover: Globe,
};
