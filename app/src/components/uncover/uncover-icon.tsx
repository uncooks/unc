import {
  BookOpen,
  Check,
  CornerUpRight,
  MessageSquareText,
  Search,
  ShieldAlert,
  SquarePlus,
} from "lucide-react";
import type { UncoverToolMetadata } from "@/lib/uncover-types";

const ICONS = {
  search: Search,
  read: BookOpen,
  topic: SquarePlus,
  post: MessageSquareText,
  proposal: CornerUpRight,
  feedback: Check,
};

export function UncoverIcon({
  op,
  privateItem,
  className,
}: {
  op: UncoverToolMetadata["op"];
  privateItem?: boolean;
  className: string;
}) {
  const Icon = privateItem ? ShieldAlert : ICONS[op];
  return <Icon className={className} aria-hidden="true" />;
}
