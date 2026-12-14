"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { GripVertical } from "lucide-react";
import { toast } from "sonner";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { trpc } from "@/components/providers";
import { useDndReorder } from "@/hooks/use-dnd-reorder";
import { cn } from "@/lib/utils";
import type { AppRouter } from "@/server/trpc/router";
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
import { InlineEdit } from "@/components/ui/inline-edit";
import { Textarea } from "@/components/ui/textarea";
import {
  SettingsAddButton,
  SettingsField,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
  rowActivation,
} from "@/components/ui/settings";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { TableCell, TableRow } from "@/components/ui/table";

type Label = inferRouterOutputs<AppRouter>["taskLabel"]["list"][number];

const COLUMNS = [
  { key: "name", label: "Label" },
  { key: "description", label: "Description", className: "w-full" },
];

/**
 * Task labels: the groups a project's backlog drafts are filed under in the
 * Tasks pane. Rows drag to set the order the pane lists them in. Built like
 * `ProjectSettingsDocumentKinds`, with its own `settings-task-label-*` testids
 * and toasts so locators and text matchers stay unambiguous.
 */
export function ProjectSettingsTaskLabels({ projectId }: { projectId: string }) {
  const utils = trpc.useUtils();
  const { data, isLoading } = trpc.taskLabel.list.useQuery({ projectId });
  const labels = data ?? [];
  const subview = useSettingsSubview();
  const [deleteTarget, setDeleteTarget] = useState<Label | null>(null);

  const reorderMut = trpc.taskLabel.reorder.useMutation({
    onError: (e) => toast.error(e.message),
    onSettled: async () => {
      await utils.taskLabel.list.invalidate({ projectId });
    },
  });
  const dnd = useDndReorder({
    items: labels,
    getId: (label) => label.id,
    onReorder: (orderedIds) => {
      reorderMut.mutate({ projectId, orderedIds });
    },
  });
  const labelById = new Map(labels.map((label) => [label.id, label]));
  const ordered = dnd.order
    .map((id) => labelById.get(id))
    .filter((label): label is Label => label != null);

  function openForm(label: Label | null): void {
    subview?.open({
      title: label ? "Edit label" : "Add label",
      content: (
        <TaskLabelForm
          projectId={projectId}
          label={label}
          onClose={() => {
            subview.close();
          }}
          onDelete={
            label
              ? () => {
                  setDeleteTarget(label);
                }
              : undefined
          }
        />
      ),
    });
  }

  return (
    <SettingsSection
      title="Labels"
      description="Groups for backlog drafts in the Tasks pane. Drag a row to set the order they are listed in."
      action={
        <SettingsAddButton
          label="Add label"
          data-testid="settings-add-task-label"
          onClick={() => {
            openForm(null);
          }}
        />
      }
      data-testid="settings-task-labels-section"
    >
      {isLoading ? (
        <SettingsLoading />
      ) : ordered.length === 0 ? null : (
        <SettingsTable columns={COLUMNS} data-testid="settings-task-labels-table">
          {ordered.map((label) => (
            <TableRow
              key={label.id}
              {...rowActivation(() => {
                openForm(label);
              })}
              {...dnd.getItemProps(label.id)}
              className={cn("cursor-pointer", dnd.draggingId === label.id && "opacity-50")}
              data-testid="settings-task-label-row"
            >
              <TableCell className="whitespace-nowrap">
                <span className="flex items-center gap-1">
                  <span
                    className="cursor-grab text-[var(--t3)] active:cursor-grabbing"
                    title="Drag to reorder"
                    aria-hidden
                  >
                    <GripVertical className="size-4" />
                  </span>
                  <span className="name">{label.name}</span>
                </span>
              </TableCell>
              <TableCell
                className="w-full max-w-0 truncate text-[var(--t1)]"
                title={label.description}
              >
                {label.description}
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
      )}

      <DeleteLabelDialog
        projectId={projectId}
        label={deleteTarget}
        onCancel={() => {
          setDeleteTarget(null);
        }}
        onDeleted={() => {
          setDeleteTarget(null);
          subview?.close();
        }}
      />
    </SettingsSection>
  );
}

function TaskLabelForm({
  projectId,
  label,
  onClose,
  onDelete,
}: {
  projectId: string;
  label: Label | null;
  onClose: () => void;
  onDelete?: () => void;
}) {
  const utils = trpc.useUtils();
  const [savedId, setSavedId] = useState(label?.id);
  const [name, setName] = useState(label?.name ?? "");
  const [description, setDescription] = useState(label?.description ?? "");

  const submission = useEditorSubmission(`${projectId}:task-labels:${label?.id ?? "new"}`);
  const createMut = trpc.taskLabel.create.useMutation({
    onSuccess: async (created) => {
      setSavedId(created.id);
      await utils.taskLabel.list.invalidate({ projectId });
      toast.success("Task label created");
      if (submission.matches()) onClose();
    },
    onError: (e) => toast.error(e.message),
  });
  const updateMut = trpc.taskLabel.update.useMutation({
    onSuccess: async () => {
      await utils.taskLabel.list.invalidate({ projectId });
      if (submission.matches()) onClose();
    },
    onError: (e) => toast.error(e.message),
  });
  const pending = submission.asyncProps["data-async"] === "saving";

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    const trimmedName = name.trim();
    const desc = description.trim();
    if (!trimmedName) {
      toast.error("Name is required");
      return;
    }
    if (!desc) {
      toast.error("Description is required");
      return;
    }
    if (savedId) {
      submission.submit(() =>
        updateMut.mutateAsync({ projectId, id: savedId, name: trimmedName, description: desc }),
      );
    } else {
      submission.submit(() =>
        createMut.mutateAsync({ projectId, name: trimmedName, description: desc }),
      );
    }
  }

  return (
    <form
      onSubmit={submit}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="settings-task-label-dialog"
    >
      <SettingsRow label="Name" htmlFor="task-label-name">
        <InlineEdit
          id="task-label-name"
          value={name}
          onChange={setName}
          {...submission.asyncProps}
          placeholder="e.g. Infra, UI, Bugs"
          ariaLabel="Name"
          data-testid="settings-task-label-name"
        />
      </SettingsRow>
      <SettingsField label="Description" htmlFor="task-label-description">
        <Textarea
          id="task-label-description"
          value={description}
          onChange={(e) => {
            setDescription(e.target.value);
          }}
          {...submission.asyncProps}
          placeholder="Which drafts belong under this label"
          data-testid="settings-task-label-description"
        />
      </SettingsField>
      <SettingsFormActions
        submitLabel={savedId ? "Save" : "Create"}
        onCancel={onClose}
        pending={pending}
        submitTestId="settings-task-label-submit"
      >
        {onDelete ? (
          <button
            type="button"
            className="btn btn-danger"
            data-testid="settings-task-label-delete"
            disabled={pending}
            onClick={onDelete}
          >
            Remove
          </button>
        ) : null}
      </SettingsFormActions>
    </form>
  );
}

function DeleteLabelDialog({
  projectId,
  label,
  onCancel,
  onDeleted,
}: {
  projectId: string;
  label: Label | null;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const utils = trpc.useUtils();
  const deleteMut = trpc.taskLabel.delete.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.taskLabel.list.invalidate({ projectId }),
        utils.sidebarFold.list.invalidate({ projectId }),
      ]);
      toast.success("Task label removed");
      onDeleted();
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <AlertDialog
      open={label != null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove label?</AlertDialogTitle>
          <AlertDialogDescription>
            {label ? `Remove label "${label.name}". Its tasks stay, without a label.` : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleteMut.isPending}
            data-testid="settings-task-label-delete-confirm"
            onClick={(e) => {
              e.preventDefault();
              if (label) deleteMut.mutate({ projectId, id: label.id });
            }}
          >
            <PendingIcon pending={deleteMut.isPending} icon={Trash2} />
            Remove
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
