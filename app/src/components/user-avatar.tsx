"use client";

import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";

function userInitial(name: string): string {
  const [first] = name.trim();
  return first?.toUpperCase() ?? "?";
}

/**
 * Avatar for ANY user — nav, ⌘K creator chips, task-list creators, and the chat
 * transcript's per-message author. It renders whatever `name`/`image` it is
 * handed; it was called `CurrentUserAvatar` while the transcript wrongly showed
 * the viewer on every user turn, and the name kept that bug plausible.
 */
export function UserAvatar({
  name,
  image,
  className,
}: {
  name: string;
  image?: string | null;
  className?: string;
}) {
  return (
    <Avatar className={cn("size-7 after:hidden", className)} title={name}>
      {image ? <AvatarImage src={image} alt={name} /> : null}
      <AvatarFallback className="bg-primary text-xs font-semibold text-primary-foreground">
        {userInitial(name)}
      </AvatarFallback>
    </Avatar>
  );
}
