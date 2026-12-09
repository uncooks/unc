"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { toast } from "sonner";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { trpc } from "@/components/providers";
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

type Kind = inferRouterOutputs<AppRouter>["memory"]["kinds"][number];

/** The reserved kind created with every project — renameable by nobody, and
 *  the server rejects deleting it, so its edit subview hides Delete. */
const RESERVED_KIND_NAME = "unc";

const COLUMNS = [
  { key: "name", label: "Kind" },
  // Absorbs every pixel the kind column doesn't need, so the table fills the
  // panel instead of ending in dead space. The cell pairs it with `max-w-0`:
  // that drops the description out of the intrinsic width calculation, which
  // is what lets `width: 100%` resolve to "the rest" and gives `truncate` a
  // definite box to ellipse against.
  { key: "description", label: "Description", className: "w-full" },
];

/**
 * Memory kinds — the Memory tab's second collection, below Memories itself:
 * the memories are what the tab is for, and the kinds are the vocabulary they
 * are filed under.
 *
 * Same shape as the Integrations tab's collections: the section
 * header carries the add action, the kinds are a table whose rows open an edit
 * subview via `rowActivation()` (there is no Actions column — the row IS the
 * action), and both create and edit happen in one subview form.
 * Delete rides that form's `SettingsFormActions` left slot rather than a
 * per-row button, and its confirm dialog renders here at section scope, OUTSIDE
 * any `<TableRow>` (a portalled dialog nested in a row routes its own clicks
 * back through the row).
 */
export function ProjectSettingsMemoryKinds({ projectId }: { projectId: string }) {
  const { data: kinds, isLoading } = trpc.memory.kinds.useQuery({ projectId });
  const subview = useSettingsSubview();
  const [deleteTarget, setDeleteTarget] = useState<Kind | null>(null);

  function openEditSubview(kind: Kind): void {
    subview?.open({
      title: "Edit memory kind",
      content: (
        <MemoryKindForm
          projectId={projectId}
          kind={kind}
          onClose={() => {
            subview.close();
          }}
          // The reserved kind cannot be deleted (the server rejects it), so it
          // gets no Delete button in its edit form.
          onDelete={
            kind.name === RESERVED_KIND_NAME
              ? undefined
              : () => {
                  setDeleteTarget(kind);
                }
          }
        />
      ),
    });
  }

  return (
    <SettingsSection
      title="Memory kinds"
      description="Categories memories are filed under. Kinds guide how agents organize what they learn."
      action={
        <SettingsAddButton
          label="Add kind"
          data-testid="settings-add-kind"
          onClick={() => {
            subview?.open({
              title: "Add memory kind",
              content: (
                <MemoryKindForm
                  projectId={projectId}
                  kind={null}
                  onClose={() => {
                    subview.close();
                  }}
                />
              ),
            });
          }}
        />
      }
    >
      {isLoading ? (
        <SettingsLoading />
      ) : (kinds ?? []).length === 0 ? null : (
        <SettingsTable columns={COLUMNS}>
          {(kinds ?? []).map((kind) => (
            <TableRow
              key={kind.id}
              data-testid="settings-kind-row"
              // The row IS the edit action — pointer + Enter/Space, with
              // `isRowControlTarget` baked into `rowActivation`. No
              // `role="button"` on a `<tr>` (it drops the table out of the
              // a11y tree).
              className="cursor-pointer"
              {...rowActivation(() => {
                openEditSubview(kind);
              })}
            >
              {/* `name` — the row's identity column, which the table primitive
                  already weights (and steps to 600 for mono). */}
              <TableCell className="mono name whitespace-nowrap">{kind.name}</TableCell>
              <TableCell
                className="w-full max-w-0 truncate text-[var(--t1)]"
                title={kind.description}
              >
                {kind.description}
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
      )}

      <DeleteKindDialog
        projectId={projectId}
        kind={deleteTarget}
        onCancel={() => {
          setDeleteTarget(null);
        }}
        onDeleted={() => {
          setDeleteTarget(null);
          // The kind was being edited in the subview — tear it down now that it
          // no longer exists.
          subview?.close();
        }}
      />
    </SettingsSection>
  );
}

/**
 * Create/edit form, rendered as a modal subview (not a nested dialog). The name
 * is only writable on create — `updateKind` takes a description alone, because
 * memories reference their kind by id but agents address it by name, so a
 * rename would silently rewrite the vocabulary every existing memory was filed
 * under.
 *
 * `onDelete`, when passed, adds a Delete button to the left slot of
 * `SettingsFormActions` (the same slot the workflow form uses for Archive). It
 * is omitted on create and for the reserved kind.
 */
function MemoryKindForm({
  projectId,
  kind,
  onClose,
  onDelete,
}: {
  projectId: string;
  kind: Kind | null;
  onClose: () => void;
  onDelete?: () => void;
}) {
  const utils = trpc.useUtils();
  const [savedKind, setSavedKind] = useState(kind);
  const [name, setName] = useState(kind?.name ?? "");
  const [description, setDescription] = useState(kind?.description ?? "");

  const submission = useEditorSubmission(`${projectId}:memory-kinds:${kind?.id ?? "new"}`);
  const createMut = trpc.memory.createKind.useMutation({
    onSuccess: async (created) => {
      if (created) setSavedKind(created);
      await utils.memory.kinds.invalidate({ projectId });
      toast.success("Kind created");
      if (submission.matches()) onClose();
    },
    onError: (e) => toast.error(e.message),
  });

  const updateMut = trpc.memory.updateKind.useMutation({
    onSuccess: async () => {
      await utils.memory.kinds.invalidate({ projectId });
      if (submission.matches()) onClose();
    },
    onError: (e) => toast.error(e.message),
  });

  const pending = submission.asyncProps["data-async"] === "saving";

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    const desc = description.trim();
    if (!desc) {
      toast.error("Description is required");
      return;
    }
    if (savedKind) {
      submission.submit(() =>
        updateMut.mutateAsync({ projectId, id: savedKind.id, description: desc }),
      );
      return;
    }
    const trimmedName = name.trim();
    if (!trimmedName) {
      toast.error("Kind is required");
      return;
    }
    if (!/^[a-z][a-z-]*$/.test(trimmedName)) {
      toast.error(
        "Kind name must start with a lowercase letter and contain only lowercase letters and hyphens",
      );
      return;
    }
    submission.submit(() =>
      createMut.mutateAsync({ projectId, name: trimmedName, description: desc }),
    );
  }

  return (
    <form
      onSubmit={submit}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="settings-kind-dialog"
    >
      <SettingsRow
        label="Kind"
        htmlFor="kind-name"
        description={
          savedKind
            ? "Kinds cannot be renamed — memories and agents address them by name."
            : "Must start with a lowercase letter; lowercase letters and hyphens only."
        }
      >
        <InlineEdit
          id="kind-name"
          value={savedKind?.name ?? name}
          onChange={setName}
          disabled={savedKind != null || pending}
          {...submission.asyncProps}
          placeholder="e.g. component, endpoint, design-decision"
          ariaLabel="Kind"
          data-testid="settings-kind-name"
        />
      </SettingsRow>
      {/* Full-width: a description is a sentence or two, and a right-aligned
          `InlineEdit` gave it 20rem to say it in. */}
      <SettingsField label="Description" htmlFor="kind-description">
        <Textarea
          id="kind-description"
          value={description}
          onChange={(e) => {
            setDescription(e.target.value);
          }}
          {...submission.asyncProps}
          placeholder="What this kind represents"
          data-testid="settings-kind-description"
        />
      </SettingsField>
      <SettingsFormActions
        submitLabel={savedKind ? "Save" : "Create"}
        onCancel={onClose}
        pending={pending}
        submitTestId="settings-kind-submit"
      >
        {onDelete ? (
          <button
            type="button"
            className="btn btn-danger"
            data-testid="settings-kind-delete"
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

function DeleteKindDialog({
  projectId,
  kind,
  onCancel,
  onDeleted,
}: {
  projectId: string;
  kind: Kind | null;
  /** Confirm dismissed without deleting — leave the edit form open. */
  onCancel: () => void;
  /** Delete succeeded — clear the target AND close the edit subview. */
  onDeleted: () => void;
}) {
  const utils = trpc.useUtils();
  const deleteMut = trpc.memory.deleteKind.useMutation({
    onSuccess: async () => {
      await utils.memory.kinds.invalidate({ projectId });
      toast.success("Kind deleted");
      onDeleted();
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <AlertDialog
      open={kind != null}
      onOpenChange={(open) => {
        if (!open) onCancel();
      }}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Remove kind?</AlertDialogTitle>
          <AlertDialogDescription>
            {kind
              ? `Remove kind “${kind.name}”. This fails if memories still reference it — remove or reassign those memories first.`
              : null}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={deleteMut.isPending}
            onClick={(e) => {
              e.preventDefault();
              if (kind) deleteMut.mutate({ projectId, id: kind.id });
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
