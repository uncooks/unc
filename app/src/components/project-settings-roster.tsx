"use client";

import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { errorText } from "@/lib/error-text";
import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SettingsAddButton,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
} from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import type { AppRouter } from "@/server/trpc/router";

/**
 * The project's people context: which organization members this project is
 * about, and what each of them is responsible for here.
 *
 * Curated metadata for prompts, so it belongs beside the project's description
 * on General — it is neither an integration nor Slack's. The Slack roster SCAN
 * is a separate thing sharing the word: that one checks workspace display names
 * against unc role names.
 */

type ProjectRosterMember = inferRouterOutputs<AppRouter>["directory"]["listProjectMembers"][number];

const ROSTER_COLUMNS = [
  { key: "member", label: "Project member" },
  { key: "responsibility", label: "Project responsibility" },
  { key: "title", label: "Organization title" },
  { key: "actions", label: "", align: "end" as const, className: "w-28" },
] as const;

function ProjectRosterEditor({
  projectId,
  accountId,
  row,
  onDone,
}: {
  projectId: string;
  accountId: string;
  row: ProjectRosterMember | null;
  onDone: () => void;
}) {
  const utils = trpc.useUtils();
  // Fetched here, not handed down: a subview's content is a node captured at
  // open time, so a list still in flight when the form opens would stay empty
  // in it forever.
  const { data: members } = trpc.member.list.useQuery({ accountId });
  const [savedUserId, setSavedUserId] = useState(row?.userId);
  const [wroteTitle, setWroteTitle] = useState(row != null);
  const [userId, setUserId] = useState(row?.userId ?? "");
  const [responsibility, setResponsibility] = useState(row?.responsibility ?? "");
  const [title, setTitle] = useState(row?.title ?? "");
  const upsert = trpc.directory.upsertProjectMember.useMutation();
  const setTitleMutation = trpc.directory.setMemberTitle.useMutation();
  const submission = useEditorSubmission(`roster:${projectId}:${row?.userId ?? "new"}`);
  const pending = submission.asyncProps["data-async"] === "saving";

  const save = async (): Promise<void> => {
    try {
      await upsert.mutateAsync({
        projectId,
        userId,
        responsibility: responsibility.trim() || null,
      });
      setSavedUserId(userId);
      if (wroteTitle || title.trim().length > 0) {
        await setTitleMutation.mutateAsync({
          accountId,
          userId,
          title: title.trim() || null,
        });
        setWroteTitle(true);
      }
      await Promise.all([
        utils.directory.listProjectMembers.invalidate({ projectId }),
        utils.member.list.invalidate({ accountId }),
      ]);
      if (!savedUserId) toast.success("Project roster member added");
      if (submission.matches()) onDone();
    } catch (error) {
      toast.error(errorText(error, "Could not update project roster"));
      throw error;
    }
  };

  return (
    <form
      className="settings-col flex flex-col"
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      onSubmit={(event) => {
        event.preventDefault();
        if (userId && !pending) submission.submit(save);
      }}
      data-testid="settings-project-roster-form"
    >
      <SettingsRow
        label="Organization member"
        description="Choose an existing unc organization member."
      >
        {row ? (
          <span>
            {row.name} ({row.email})
          </span>
        ) : (
          <Select
            value={savedUserId ?? userId}
            disabled={pending || savedUserId != null}
            onValueChange={(value) => {
              if (value) {
                submission.changed();
                setUserId(value);
              }
            }}
          >
            <SelectTrigger {...submission.asyncProps} data-testid="settings-project-roster-member">
              <SelectValue>
                {() => {
                  const selected = (members ?? []).find((member) => member.userId === userId);
                  return selected ? `${selected.name} (${selected.email})` : "Select a member";
                }}
              </SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              {(members ?? []).map((member) => (
                <SelectItem key={member.userId} value={member.userId}>
                  {member.name} ({member.email})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        )}
      </SettingsRow>
      <SettingsRow label="Project responsibility" description="What they do on this project.">
        <InlineEdit
          id="project-roster-responsibility"
          value={responsibility}
          onChange={setResponsibility}
          {...submission.asyncProps}
          placeholder="Owns launch communications"
          ariaLabel="Project responsibility"
          data-testid="settings-project-roster-responsibility"
        />
      </SettingsRow>
      <SettingsRow label="Organization title" description="Their title across the organization.">
        <InlineEdit
          id="project-roster-title"
          value={title}
          onChange={setTitle}
          {...submission.asyncProps}
          placeholder="Head of Product"
          ariaLabel="Organization title"
          data-testid="settings-project-roster-title"
        />
      </SettingsRow>
      <SettingsFormActions
        submitLabel={savedUserId ? "Save roster entry" : "Add to roster"}
        onCancel={onDone}
        pending={pending}
        disabled={!userId}
        submitTestId="settings-project-roster-submit"
      />
    </form>
  );
}

export function ProjectSettingsRoster({ projectId }: { projectId: string }) {
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const { data: capability } = trpc.directory.integrationCapabilities.useQuery({ projectId });
  const canManage = capability?.canManage === true;
  const {
    data: roster,
    isLoading,
    error,
  } = trpc.directory.listProjectMembers.useQuery({ projectId });
  const [removeUserId, setRemoveUserId] = useState<string | null>(null);
  const removeRow = (roster ?? []).find((member) => member.userId === removeUserId) ?? null;
  const remove = trpc.directory.removeProjectMember.useMutation({
    onSuccess: async () => {
      await utils.directory.listProjectMembers.invalidate({ projectId });
      toast.success("Member removed from the project roster");
      setRemoveUserId(null);
    },
    onError: (mutationError) => toast.error(mutationError.message),
  });

  // The editor opens as a settings subview rather than replacing the section in
  // place: this now sits between two other sections on the General tab, and
  // swapping one of them for a form left the surrounding headings framing it.
  const openEditor = (row: ProjectRosterMember | null): void => {
    if (!canManage || !project || !subview) return;
    subview.open({
      title: row ? `Edit ${row.name}` : "Add roster member",
      content: (
        <ProjectRosterEditor
          projectId={projectId}
          accountId={project.accountId}
          row={row}
          onDone={() => {
            subview.close();
          }}
        />
      ),
    });
  };

  return (
    <SettingsSection
      title="People"
      description="Who works on this project, as context for its agents. It grants no access."
      action={
        canManage ? (
          <SettingsAddButton
            label="Add roster member"
            onClick={() => {
              openEditor(null);
            }}
            data-testid="settings-project-roster-add"
          />
        ) : undefined
      }
      data-testid="settings-project-roster"
    >
      {isLoading ? (
        <SettingsLoading />
      ) : error ? (
        <p className="text-13 text-[var(--tone-error)]" role="alert">
          {error.message}
        </p>
      ) : !roster || roster.length === 0 ? null : (
        <SettingsTable columns={ROSTER_COLUMNS} className="min-w-[700px]">
          {roster.map((member) => (
            <TableRow key={member.userId} data-testid="settings-project-roster-row">
              <TableCell>
                <div className="flex min-w-0 flex-col">
                  <span className="name truncate">{member.name}</span>
                  <span className="truncate text-t3">{member.email}</span>
                </div>
              </TableCell>
              <TableCell>{member.responsibility ?? "—"}</TableCell>
              <TableCell>{member.title ?? "—"}</TableCell>
              <TableCell className="text-end">
                {canManage ? (
                  <div className="flex justify-end gap-1">
                    <button
                      type="button"
                      className="btn btn-ghost"
                      onClick={() => {
                        openEditor(member);
                      }}
                      data-testid="settings-project-roster-edit"
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger"
                      onClick={() => {
                        setRemoveUserId(member.userId);
                      }}
                      data-testid="settings-project-roster-remove"
                    >
                      Remove
                    </button>
                  </div>
                ) : null}
              </TableCell>
            </TableRow>
          ))}
        </SettingsTable>
      )}
      <AlertDialog
        open={removeRow != null}
        onOpenChange={(open) => {
          if (!open) setRemoveUserId(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove project roster entry?</AlertDialogTitle>
            <AlertDialogDescription>
              {removeRow
                ? `Remove ${removeRow.name} from this project's curated people context. Their unc organization membership and permissions do not change.`
                : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={remove.isPending}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!removeRow || remove.isPending}
              data-testid="settings-project-roster-remove-confirm"
              onClick={(event) => {
                event.preventDefault();
                if (removeRow) remove.mutate({ projectId, userId: removeRow.userId });
              }}
            >
              <PendingIcon pending={remove.isPending} icon={Trash2} />
              Remove from roster
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsSection>
  );
}
