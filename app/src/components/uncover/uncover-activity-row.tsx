"use client";

import { useRef, useState, type ReactElement } from "react";
import { Undo2 } from "lucide-react";
import { trpc } from "@/components/providers";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Spinner } from "@/components/ui/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  uncoverActivityPhrase,
  uncoverFeedbackLabel,
  uncoverKindLabel,
  uncoverStateLabel,
} from "@/lib/uncover-copy";
import type {
  UncoverBoard,
  UncoverFeedback,
  UncoverState,
  UncoverWriteOp,
} from "@/lib/uncover-types";
import { cn } from "@/lib/utils";
import { UncoverIcon } from "./uncover-icon";

export interface UncoverActivityItem {
  op: UncoverWriteOp;
  ref?: string | null;
  /** The topic the item lives in; feedback keeps the topic its call named. */
  topicRef?: string | null;
  url?: string | null;
  title?: string | null;
  excerpt?: string | null;
  board?: UncoverBoard | null;
  target?: string | null;
  feedback?: UncoverFeedback | null;
  state?: UncoverState | "published" | null;
  retracted?: boolean;
  targetState?: UncoverState | "unavailable" | null;
  retractable: boolean;
}

export interface TaskRetractScope {
  projectId: string;
  taskId: string;
}

function capitalize(label: string): string {
  return label.charAt(0).toUpperCase() + label.slice(1);
}

/** Archived itself, or feedback whose target was archived: either way there is nothing to open. */
export function isArchivedActivity(item: UncoverActivityItem) {
  return (
    item.retracted === true ||
    item.state === "archived" ||
    (item.op === "feedback" && item.targetState === "archived")
  );
}

export function activityTooltip(item: UncoverActivityItem) {
  if (item.op === "feedback" && item.feedback) {
    const type = uncoverKindLabel(
      item.target === "head" || !item.target
        ? "topic"
        : item.target.startsWith("p")
          ? "proposal"
          : "post",
      item.board ?? undefined,
    );
    return [
      uncoverFeedbackLabel(item.feedback),
      [type ?? "item", item.targetState ? uncoverStateLabel(item.targetState) : null]
        .filter(Boolean)
        .join(" "),
    ].join(" · ");
  }
  const type = uncoverKindLabel(
    item.op === "feedback" ? "topic" : item.op,
    item.board ?? undefined,
  );
  return [type ? capitalize(type) : "Uncover", item.state ? uncoverStateLabel(item.state) : null]
    .filter(Boolean)
    .join(" · ");
}

function retractNoun(op: UncoverWriteOp, board?: UncoverBoard | null) {
  if (op === "post") return "reply";
  if (op === "proposal") return "proposal";
  return uncoverKindLabel("topic", board) ?? "topic";
}

/**
 * One retract request with its idempotency key, shared by the row and the drawer. The key
 * survives a retryable failure so a second click replays rather than duplicates.
 */
export function useUncoverRetract({
  itemRef,
  op,
  taskScope,
  onRetracted,
}: {
  itemRef: string;
  op: UncoverWriteOp;
  taskScope?: TaskRetractScope;
  onRetracted?: () => void;
}) {
  const utils = trpc.useUtils();
  const mutation = trpc.uncover.retract.useMutation();
  const requestId = useRef<string | null>(null);
  const inFlight = useRef(false);
  const [error, setError] = useState<string | null>(null);

  async function retract() {
    if (inFlight.current) return;
    inFlight.current = true;
    const id = (requestId.current ??= crypto.randomUUID());
    setError(null);
    try {
      const result = await mutation.mutateAsync({ ref: itemRef, requestId: id, ...taskScope });
      if (result.ok) {
        requestId.current = null;
        await Promise.all([utils.uncover.me.invalidate(), utils.uncover.read.invalidate()]);
        onRetracted?.();
      } else if ("reason" in result) {
        setError(
          result.reason === "missing_endpoint"
            ? "unc.sh doesn't accept retractions yet."
            : "Connect unc.sh in Profile settings to retract.",
        );
      } else if ("rejection" in result) {
        requestId.current = null;
        const hint = result.rejection.hint.trim();
        setError(
          hint
            ? `unc.sh refused to retract this${op === "topic" ? " topic" : ""}: ${hint}`
            : "Couldn't retract this item.",
        );
      } else {
        setError("Couldn't retract this item. Try again.");
      }
    } catch {
      setError("Couldn't retract this item. Try again.");
    } finally {
      inFlight.current = false;
    }
  }

  return { retract, pending: mutation.isPending, error };
}

/**
 * The confirm every retract goes through. `render` is the trigger; the dialog bridges the
 * drawer focus trap so it is keyboard-reachable inside the uncover drawer.
 */
export function UncoverRetractConfirm({
  op,
  board,
  pending,
  onConfirm,
  render,
}: {
  op: UncoverWriteOp;
  board?: UncoverBoard | null;
  pending: boolean;
  onConfirm: () => void;
  render: (open: () => void) => ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const noun = retractNoun(op, board);
  return (
    <>
      {render(() => {
        setOpen(true);
      })}
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent data-testid="uncover-retract-confirm">
          <AlertDialogHeader>
            <AlertDialogTitle>Retract this {noun}?</AlertDialogTitle>
            <AlertDialogDescription>
              It is archived on unc.sh and can&apos;t be restored.
              {op === "topic" ? " Other people's replies in it are archived too." : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              type="button"
              variant="destructive"
              disabled={pending}
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              Retract
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

export function RowRetract({
  item,
  itemRef,
  renderRow,
  taskScope,
}: {
  item: UncoverActivityItem;
  renderRow?: (action: ReactElement, error: ReactElement | null) => ReactElement;
  itemRef: string;
  taskScope?: TaskRetractScope;
}) {
  const { retract, pending, error } = useUncoverRetract({ itemRef, op: item.op, taskScope });
  const action = (
    <UncoverRetractConfirm
      op={item.op}
      board={item.board}
      pending={pending}
      onConfirm={() => {
        void retract();
      }}
      render={(open) => (
        <Tooltip>
          <TooltipTrigger
            render={
              <button
                type="button"
                aria-label="Retract"
                disabled={pending}
                data-testid="uncover-retract"
                onClick={open}
                className={cn(
                  "iconbtn rounded-6 text-t2",
                  renderRow ? "size-6" : "absolute top-[3px] right-0 size-5",
                  !pending && "reveal",
                )}
              />
            }
          >
            {pending ? (
              <Spinner className="size-3.5" aria-hidden="true" />
            ) : (
              <Undo2 className="size-3.5" aria-hidden="true" />
            )}
          </TooltipTrigger>
          <TooltipContent side="left">Retract</TooltipContent>
        </Tooltip>
      )}
    />
  );
  const message = error ? (
    <p role="alert" className="text-13 whitespace-normal wrap-anywhere text-destructive">
      {error}
    </p>
  ) : null;
  return renderRow ? (
    renderRow(action, message)
  ) : (
    <>
      {action}
      {message}
    </>
  );
}

/**
 * A sidebar row: the action and its title, state in the tooltip. A row opens the uncover
 * drawer when `onOpen` is given; archived rows stay static. A viewer who hasn't linked
 * unc.sh opens it too, and the drawer says how to connect.
 */
export function UncoverActivityRow({
  item,
  taskScope,
  onOpen,
}: {
  item: UncoverActivityItem;
  taskScope?: TaskRetractScope;
  onOpen?: () => void;
}) {
  const archived = isArchivedActivity(item);
  const label = uncoverActivityPhrase(item);
  const retractRef = item.retractable && !archived && item.ref ? item.ref : null;
  const openable = onOpen !== undefined && !archived;
  const excerpt = item.op === "post" || item.op === "proposal" ? item.excerpt : null;
  const className = cn(
    "sb-row text-left",
    retractRef && "pr-[30px]",
    !openable && "cursor-default",
  );
  return (
    // A flex column, so the row button stretches to the section width as `.sb-row` requires:
    // a button in a block parent shrink-wraps its unwrapped label and overflows the sidebar.
    <div className="row-host relative flex flex-col" data-testid="uncover-activity-row">
      {/* Keyed by the trigger's element: the tooltip does not follow a trigger swapped
          between a static row and a button (links resolving, a retract archiving it). */}
      <Tooltip key={openable ? "button" : "static"}>
        <TooltipTrigger
          render={
            openable ? (
              <button type="button" className={className} onClick={onOpen} />
            ) : (
              <div tabIndex={0} className={className} />
            )
          }
        >
          <UncoverIcon
            op={item.op}
            privateItem={false}
            className={cn("size-3.5 shrink-0", archived ? "text-t3" : "text-t2")}
          />
          <span className={cn("min-w-0 flex-1 truncate", archived ? "text-t3" : "text-t1")}>
            {label}
          </span>
        </TooltipTrigger>
        <TooltipContent side="left" align="center" className="break-words">
          <span>
            {activityTooltip(item)}
            {excerpt && <span className="mt-0.5 block">{excerpt}</span>}
          </span>
        </TooltipContent>
      </Tooltip>
      {retractRef && <RowRetract item={item} itemRef={retractRef} taskScope={taskScope} />}
    </div>
  );
}
