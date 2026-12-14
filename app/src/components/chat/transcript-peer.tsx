"use client";

import { RoleAvatar } from "@/components/role-avatar";
import { senderColorStyle, unknownSenderColor } from "@/components/agent-tag";
import type { AgentAvatarIdentity } from "@/lib/role-avatar";

/**
 * An agent named INSIDE a sentence — `asked ⬤ ts_2`.
 *
 * The face runs at half the transcript avatar, 14px against 28px. Initials are
 * dropped at that size: they would need a type step below 11, which the scale
 * does not have. The face and its colour carry the identity, and
 * the name is right beside it, so nothing is lost. Ordinals go too —
 * `RoleAvatar`'s badge geometry is calibrated for the 28px tile and collides at
 * half of it.
 *
 * Every agent in a task has a role face, so `identity` is effectively always
 * present. The neutral disc below is a structural guard for the one case that
 * is not an agent at all — a directed message from a person — and it uses a
 * constant rather than a palette: the fallback identifies no agent.
 */
export function TranscriptPeer({
  name,
  identity,
}: {
  name: string;
  identity?: AgentAvatarIdentity;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {identity ? (
        <RoleAvatar
          roleId={identity.roleId}
          avatarVariant={identity.avatarVariant}
          avatarImage={identity.avatarImage}
          name={name}
          className="size-3.5"
        />
      ) : (
        <span
          role="img"
          aria-label={`${name} agent`}
          style={senderColorStyle(unknownSenderColor)}
          className="size-3.5 shrink-0 rounded-full"
        />
      )}
      <span className="truncate">{name}</span>
    </span>
  );
}
