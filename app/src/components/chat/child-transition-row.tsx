"use client";

import Link from "next/link";
import { useSyncExternalStore, type CSSProperties } from "react";
import { trpc } from "@/components/providers";
import { useProjectSlugs } from "@/contexts/project-slugs";
import { useTaskEntityCache } from "@/contexts/task-entity-cache";
import type { ChatTranscriptEvent } from "@/lib/chat-transcript-events";
import { useEntityUrls } from "@/contexts/tenant-host";
import type { TaskEntity } from "@/lib/task-state/entity";

type Event = Extract<ChatTranscriptEvent, { kind: "child-transition" }>;
const styles: Record<Event["transition"], { tone: string; action: string }> = {
  started: { tone: "active", action: "started" },
  plan_submitted: { tone: "attention", action: "submitted a plan" },
  result_submitted: { tone: "attention", action: "submitted its result" },
  returned_to_work: { tone: "active", action: "was returned to work" },
  member_approved: { tone: "done", action: "was approved by members" },
  completed: { tone: "done", action: "completed" },
  failed: { tone: "error", action: "failed" },
  cancelled: { tone: "inactive", action: "was cancelled" },
  reopened: { tone: "active", action: "was reopened" },
  crashed: { tone: "error", action: "crashed" },
  asked_question: { tone: "attention", action: "asked a question" },
  escalated_finding: { tone: "attention", action: "escalated a finding" },
  backlog_added: { tone: "inactive", action: "was added for triage" },
  replacement_failed: { tone: "error", action: "failed to start" },
  retirement_failed: { tone: "error", action: "could not be retired" },
  validation_completed: { tone: "inactive", action: "completed" },
  validation_stopped: { tone: "inactive", action: "stopped" },
};

function taskLabel(task: { number: number; title: string }) {
  return `#${String(task.number)}${task.title ? ` ${task.title}` : ""}`;
}

function useAuthorizedTaskLabel(
  authorized: Pick<TaskEntity, "id" | "projectId" | "number" | "title" | "version"> | undefined,
) {
  const cache = useTaskEntityCache();
  // Only an authorized response can select an entity; the cache supplies freshness.
  const read = () => (authorized ? cache.get(authorized.id) : undefined);
  const resident = useSyncExternalStore(cache.subscribe, read, read);
  if (
    authorized &&
    resident?.projectId === authorized.projectId &&
    (authorized.version === null ||
      (resident.version !== null && resident.version >= authorized.version))
  )
    return resident;
  return authorized;
}

export function ChildTransitionRow({
  event,
  projectId,
  taskId,
}: {
  event: Event;
  projectId: string;
  taskId?: string;
}) {
  const { taskPath } = useEntityUrls();
  const projectSlugs = useProjectSlugs();
  const isBacklog = event.transition === "backlog_added";
  const { data: children } = trpc.task.childrenSlice.useQuery(
    { projectId, taskId: taskId ?? "" },
    { enabled: Boolean(taskId && event.childTaskId) },
  );
  // A backlog task and its provenance-only creator need not be goal children.
  // Resolve both through the same-project, viewer-authorized entity query.
  const { data: backlog } = trpc.task.entity.useQuery(
    { projectId, id: event.childTaskId ?? "" },
    { enabled: isBacklog && event.childTaskId !== null },
  );
  const { data: backlogCreator } = trpc.task.entity.useQuery(
    { projectId, id: event.relatedTaskId ?? "" },
    { enabled: isBacklog && event.childTaskId !== null && Boolean(event.relatedTaskId) },
  );
  const primary = useAuthorizedTaskLabel(
    isBacklog
      ? backlog?.projectId === projectId
        ? backlog
        : undefined
      : children?.taskEntities.find((task) => task.id === event.childTaskId),
  );
  const related = useAuthorizedTaskLabel(
    isBacklog
      ? backlogCreator?.projectId === projectId
        ? backlogCreator
        : undefined
      : children?.taskEntities.find((task) => task.id === event.relatedTaskId),
  );
  const destination = primary ? projectSlugs.get(primary.projectId) : undefined;
  const linkedSlug = primary?.projectId !== projectId ? destination?.projectSlug : undefined;
  const href =
    primary && destination
      ? taskPath(destination.accountSlug, destination.projectSlug, primary.number)
      : null;
  const { tone, action } = styles[event.transition];
  const relatedLabel = related ? taskLabel(related) : "a task";
  const label = (
    <strong>
      {primary ? taskLabel(primary) : "A linked task"}
      {linkedSlug ? ` · ${linkedSlug}` : ""}
    </strong>
  );
  let sentence = (
    <>
      {label} {action}
    </>
  );
  if (event.transition === "backlog_added" && primary)
    sentence = (
      <>
        {sentence} by {relatedLabel}
      </>
    );
  if (event.transition === "replacement_failed" && primary)
    sentence = (
      <>
        Replacement {label} for {relatedLabel} {action}
      </>
    );
  if (event.transition === "retirement_failed" && primary)
    sentence = (
      <>
        {sentence} after replacement by {relatedLabel}
      </>
    );
  if (event.transition === "validation_completed" || event.transition === "validation_stopped")
    sentence = primary ? (
      <>
        Validation of {label} {action}
      </>
    ) : (
      <>
        {label}&rsquo;s validation {action}
      </>
    );
  const props = {
    className: "chat-child-transition",
    style: { "--child-transition-tone": `var(--tone-${tone})` } as CSSProperties,
    "data-testid": "child-task-transition",
    "data-transition": event.transition,
  };
  return href ? (
    <Link {...props} href={href} prefetch={false}>
      {sentence}
    </Link>
  ) : (
    <div {...props}>{sentence}</div>
  );
}
