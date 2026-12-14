"use client";

import { useTranscriptDisclosure } from "@/contexts/transcript-row-state";
import { Activity } from "lucide-react";
import type { AgentAvatarIdentity } from "@/lib/role-avatar";
import {
  dedupeConsecutiveLabels,
  firstEventOfDisplayItem,
  type AtomicDisplayItem,
} from "@/lib/chat-transcript-groups";
import { TranscriptMetaRow } from "@/components/chat/transcript-meta-row";
import { TranscriptTime } from "@/components/chat/transcript-time";
import { SystemInputGroup } from "@/components/chat/system-input-rows";
import { taskLifecyclePresentation } from "@/components/chat/tool-rows";
import { ChatTranscriptEventRow } from "@/components/chat/transcript-event-row";

/**
 * Verbose-only. Concise passes `cluster: false` to `groupTranscriptDisplayItems`,
 * so no `activity-group` item is ever produced — clustering exists to hide
 * machine-facing noise behind a disclosure, and concise has already dropped that
 * noise server-side.
 */

function activityEventCount(item: AtomicDisplayItem): number {
  switch (item.type) {
    case "system-group":
      return item.events.length;
    case "event":
      return 1;
  }
}

export function activityItemSummary(item: AtomicDisplayItem): string {
  switch (item.type) {
    case "system-group":
      return `${String(item.events.length)} system notices`;
    case "event":
      switch (item.ev.kind) {
        case "tool": {
          const taskLifecycle = taskLifecyclePresentation(item.ev);
          return taskLifecycle?.summary ?? "tool call";
        }
        case "system":
          return "system notice";
        // Never actually reached — a directed message is not passive, so it
        // cannot be clustered. Spelled out anyway so it can't silently inherit
        // the `"event"` default if that ever changes.
        case "directed":
          return "message";
        // Also unreachable: a rail row is never passive, so it cannot cluster.
        case "rail":
          return "outcome";
        case "external-mcp-call":
          return "MCP call";
        // Also unreachable: a check run sits on the rail and never clusters.
        case "check":
          return "checks passed";
        case "artifact":
          if (item.ev.artifactType === "task") return "task created";
          return item.ev.artifactType === "commit" ||
            item.ev.artifactType === "branch-pushed" ||
            item.ev.artifactType === "pr"
            ? "git update"
            : "artifact";
        case "dreaming":
          return "dreaming";
        case "document":
          return "document update";
        default:
          return "event";
      }
  }
}

export function activitySummary(items: AtomicDisplayItem[]): { label: string; detail: string } {
  const eventCount = items.reduce((count, item) => count + activityEventCount(item), 0);
  const descriptions = dedupeConsecutiveLabels(items.map(activityItemSummary));
  return {
    label: `${String(eventCount)} events`,
    detail: `· ${descriptions}`,
  };
}

export function ActivityClusterItem({
  item,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  agentRoleMap,
  agentAvatarMap,
}: {
  item: AtomicDisplayItem;
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  agentRoleMap?: Map<number, string>;
  agentAvatarMap?: ReadonlyMap<number, AgentAvatarIdentity>;
}) {
  switch (item.type) {
    case "system-group":
      return (
        <SystemInputGroup
          events={item.events}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
        />
      );
    case "event":
      return (
        <ChatTranscriptEventRow
          ev={item.ev}
          projectId={projectId}
          taskId={taskId}
          repoUrl={repoUrl}
          defaultBranch={defaultBranch}
          agentRoleMap={agentRoleMap}
          agentAvatarMap={agentAvatarMap}
        />
      );
  }
}

export function ActivityCluster({
  items,
  projectId,
  taskId,
  repoUrl,
  defaultBranch,
  agentRoleMap,
  agentAvatarMap,
}: {
  items: AtomicDisplayItem[];
  projectId: string;
  taskId?: string;
  repoUrl?: string | null;
  defaultBranch?: string | null;
  agentRoleMap?: Map<number, string>;
  agentAvatarMap?: ReadonlyMap<number, AgentAvatarIdentity>;
}) {
  const [expanded, setExpanded] = useTranscriptDisclosure("activity");
  const summary = activitySummary(items);

  return (
    <div className="chat-meta-stack">
      <TranscriptMetaRow
        icon={<Activity className="size-3" />}
        label={summary.label}
        detail={summary.detail}
        expanded={expanded}
        expandable
        onClick={() => {
          setExpanded((previous) => !previous);
        }}
        className="w-full"
      />
      {expanded ? (
        <div className="chat-meta-expanded flex min-w-0 flex-col pl-2">
          {items.map((item, i) => {
            const first = firstEventOfDisplayItem(item);
            if (!first) return null;
            // Its own gap, not the cluster's: these are separate events that
            // happened at separate moments, and the row above is stamped with
            // only the first of them. Which is also why the first item carries
            // no chip — that IS the row above's, and repeating it here would
            // stamp one instant twice.
            const previous = i > 0 ? items[i - 1] : undefined;
            const previousAt = previous
              ? (firstEventOfDisplayItem(previous)?.createdAt ?? null)
              : null;
            return (
              // Its own anchor, so the chip hangs in the same gutter as the
              // rows outside the cluster and reveals for the item under the
              // pointer rather than for all of them at once.
              <div key={first.id} className="chat-row-anchor min-w-0">
                <ActivityClusterItem
                  item={item}
                  projectId={projectId}
                  taskId={taskId}
                  repoUrl={repoUrl}
                  defaultBranch={defaultBranch}
                  agentRoleMap={agentRoleMap}
                  agentAvatarMap={agentAvatarMap}
                />
                <TranscriptTime createdAt={first.createdAt} previousAt={previousAt} />
              </div>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Session divider (lazy-load toggle for previous session events)
// ---------------------------------------------------------------------------
