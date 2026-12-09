import {
  Bot,
  UserRound,
  BookOpen,
  ClipboardCheck,
  ClipboardList,
  Eye,
  File,
  FileText,
  Link,
  ListChecks,
  ListTodo,
  Package,
  PanelsTopLeft,
  Paperclip,
  ShieldCheck,
  type LucideIcon,
} from "lucide-react";
import { parseCustomLink } from "@/lib/custom-link";
import type { UncRef } from "@/lib/unc-ref";

/**
 * The fixed set of kinds a ref pill can show. Every value is safe to write
 * into an attribute or an element id as is: `data-ref-kind` and the sprite
 * symbol id `ref-icon-<kind>` are built from it, never from the href.
 *
 * `link` is the fallback for an href that matches `CUSTOM_LINK_PROTOCOL_RE`
 * but does not parse. It still renders as a pill, and a click on it reports
 * the malformed ref.
 */
export const REF_KINDS = [
  "task",
  "todo",
  "document",
  "wireframe",
  "plan",
  "result",
  "validation",
  "memory",
  "agent",
  "user",
  "upload",
  "file",
  "artifact",
  "observation",
  "link",
] as const;

export type RefKind = (typeof REF_KINDS)[number];

/** One icon per kind. Mention rows and pills both read this map. */
export const REF_KIND_ICON: Record<RefKind, LucideIcon> = {
  task: ListChecks,
  todo: ListTodo,
  document: FileText,
  wireframe: PanelsTopLeft,
  plan: ClipboardList,
  result: ClipboardCheck,
  validation: ShieldCheck,
  memory: BookOpen,
  agent: Bot,
  user: UserRound,
  upload: Paperclip,
  file: File,
  artifact: Package,
  observation: Eye,
  link: Link,
};

/**
 * Optical vertical offset of a pill icon, in the icon's 24-unit viewBox.
 * `RefIconSprite` writes it as the symbol's viewBox `y`, so a positive value
 * moves the drawing up. Listed kinds have ink whose weighted center sits off
 * the box center: Bot's head carries its weight below a thin antenna,
 * ListTodo's rows sit high. Values are tuned by eye on that measurement.
 */
export const REF_KIND_ICON_NUDGE: Partial<Record<RefKind, number>> = {
  agent: 0.5,
  todo: -1,
  memory: -0.5,
};

function uncRefKind(ref: UncRef): RefKind {
  switch (ref.kind) {
    case "task":
      return "task";
    case "todo":
      return "todo";
    case "document":
    case "documentRevision":
      return "document";
    case "wireframe":
    case "wireframeRevision":
      return "wireframe";
    case "artifact":
      return "artifact";
    case "plan":
    case "planRevision":
      return "plan";
    case "result":
    case "resultAttempt":
    case "resultItem":
      return "result";
    case "validation":
    case "validationFinding":
      return "validation";
    case "observation":
      return "observation";
  }
}

/** The pill kind of a custom-protocol href; `link` when it does not parse. */
export function refKindOf(href: string): RefKind {
  const link = parseCustomLink(href);
  if (!link) return "link";
  switch (link.kind) {
    case "memory":
      return "memory";
    case "agent":
      return "agent";
    case "upload":
      return "upload";
    case "user":
      return "user";
    case "file":
      return "file";
    case "documentProposal":
      return "document";
    case "unc":
      return uncRefKind(link.ref);
  }
}
