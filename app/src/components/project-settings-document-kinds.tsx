"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { toast } from "sonner";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { trpc } from "@/components/providers";
import { RESERVED_DOCUMENT_KIND_NAMES } from "@/lib/document-markdown";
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

type Kind = inferRouterOutputs<AppRouter>["document"]["kinds"][number];

const COLUMNS = [
  { key: "name", label: "Kind" },
  // Absorbs every pixel the kind column doesn't need; the cell pairs it with
  // `max-w-0` so `truncate` has a definite box to ellipse against.
  { key: "description", label: "Description", className: "w-full" },
];

/**
 * Document kinds — the Documents tab's only collection: the vocabulary a
 * project files its documents under.
 *
 * Deliberately the same shape as `ProjectSettingsMemoryKinds`, down to the
 * portalled delete dialog living at section scope rather than inside a
 * `<TableRow>`. The testids differ (`settings-document-kind-*`)
 * so the memory-kind e2e locators keep matching exactly one thing, and so do
 * the toasts — Playwright's text matcher is substring, so a bare "Kind created"
 * here would make both helpers ambiguous.
 */
export function ProjectSettingsDocumentKinds({ projectId }: { projectId: string }) {
  const { data: kinds, isLoading } = trpc.document.kinds.useQuery({ projectId });
  const subview = useSettingsSubview();
  const [deleteTarget, setDeleteTarget] = useState<Kind | null>(null);

  function openEditSubview(kind: Kind): void {
    subview?.open({
      title: "Edit document kind",
      content: (
        <DocumentKindForm
          projectId={projectId}
          kind={kind}
          onClose={() => {
            subview.close();
          }}
          // Reserved kinds cannot be deleted (the server rejects them), so they
          // get no Delete button in their edit form.
          onDelete={
            RESERVED_DOCUMENT_KIND_NAMES.has(kind.name)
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
      title="Document kinds"
      description="Categories documents are filed under. Agents pick from these when they write a document."
      action={
        <SettingsAddButton
          label="Add kind"
          data-testid="settings-add-document-kind"
          onClick={() => {
            subview?.open({
              title: "Add document kind",
              content: (
                <DocumentKindForm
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
              data-testid="settings-document-kind-row"
              className="cursor-pointer"
              {...rowActivation(() => {
                openEditSubview(kind);
              })}
            >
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
 * Create/edit form, rendered as a modal subview. The name is only writable on
 * create: `documents.kind` stores the NAME and agents address kinds by name, so
 * a rename would rewrite the vocabulary every existing document was filed under
 * — through a foreign-key cascade that touches every document in the project in
 * one mutation and records none of it.
 */
function DocumentKindForm({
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
  const [name, setName] = useState("");
  const [description, setDescription] = useState(kind?.description ?? "");

  const submission = useEditorSubmission(`${projectId}:document-kinds:${kind?.id ?? "new"}`);
  const createMut = trpc.document.createKind.useMutation({
    onSuccess: async (created) => {
      setSavedKind(created);
      await utils.document.kinds.invalidate({ projectId });
      toast.success("Document kind created");
      if (submission.matches()) onClose();
    },
    onError: (e) => toast.error(e.message),
  });

  const updateMut = trpc.document.updateKind.useMutation({
    onSuccess: async () => {
      await utils.document.kinds.invalidate({ projectId });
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
      data-testid="settings-document-kind-dialog"
    >
      <SettingsRow
        label="Kind"
        htmlFor="document-kind-name"
        description={
          savedKind
            ? "Kinds cannot be renamed — documents and agents address them by name."
            : "Must start with a lowercase letter; lowercase letters and hyphens only."
        }
      >
        <InlineEdit
          id="document-kind-name"
          value={savedKind ? savedKind.name : name}
          onChange={setName}
          disabled={savedKind != null || pending}
          {...submission.asyncProps}
          placeholder="e.g. runbook, tech-spec, retro"
          ariaLabel="Kind"
          data-testid="settings-document-kind-name"
        />
      </SettingsRow>
      {/* Full-width: a description is a sentence or two, and a right-aligned
          `InlineEdit` gave it 20rem to say it in. */}
      <SettingsField label="Description" htmlFor="document-kind-description">
        <Textarea
          id="document-kind-description"
          value={description}
          onChange={(e) => {
            setDescription(e.target.value);
          }}
          {...submission.asyncProps}
          placeholder="What this kind represents"
          data-testid="settings-document-kind-description"
        />
      </SettingsField>
      <SettingsFormActions
        submitLabel={savedKind ? "Save" : "Create"}
        onCancel={onClose}
        pending={pending}
        submitTestId="settings-document-kind-submit"
      >
        {onDelete ? (
          <button
            type="button"
            className="btn btn-danger"
            data-testid="settings-document-kind-delete"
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
  const deleteMut = trpc.document.deleteKind.useMutation({
    onSuccess: async () => {
      await utils.document.kinds.invalidate({ projectId });
      toast.success("Document kind deleted");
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
              ? `Remove kind “${kind.name}”. This fails if documents are still filed under it — reassign those documents first.`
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
