"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { useRef, useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { toast } from "sonner";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { errorText } from "@/lib/error-text";
import { trpc } from "@/components/providers";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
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
  SettingsRow,
  SettingsSection,
  SettingsTable,
} from "@/components/ui/settings";
import { TableCell, TableRow } from "@/components/ui/table";
import type { AppRouter } from "@/server/trpc/router";

type LinkData = inferRouterOutputs<AppRouter>["project"]["listLinks"];

function ProjectLinkGrantForm({
  projectId,
  sourceSlug,
  targets,
  onDone,
}: {
  projectId: string;
  sourceSlug: string;
  targets: LinkData["availableTargets"];
  onDone: () => void;
}) {
  const utils = trpc.useUtils();
  const [targetProjectId, setTargetProjectId] = useState("");
  const submission = useEditorSubmission(`project-link:${projectId}`);
  const pending = submission.asyncProps["data-async"] === "saving";
  const add = trpc.project.addLink.useMutation({
    onSuccess: async () => {
      await utils.project.listLinks.invalidate({ projectId });
      toast.success("Readable project added");
      if (submission.matches()) onDone();
    },
    onError: (error) => toast.error(error.message),
  });

  const target = targets.find((project) => project.id === targetProjectId);

  return (
    <form
      className="settings-col flex flex-col"
      data-testid="settings-project-link-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (pending) return;
        if (!targetProjectId) {
          toast.error("Select a project");
          return;
        }
        submission.submit(() => add.mutateAsync({ projectId, targetProjectId }));
      }}
    >
      <SettingsRow
        label="Readable project"
        description={`Agents in ${sourceSlug} will be able to read ${target?.slug ?? "this project"}'s global memory.`}
      >
        <Select
          value={targetProjectId}
          disabled={pending}
          onValueChange={(value) => {
            if (typeof value === "string") {
              submission.changed();
              setTargetProjectId(value);
            }
          }}
        >
          <SelectTrigger data-testid="settings-project-link-target">
            <SelectValue>{() => target?.slug ?? "Select a project"}</SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {targets.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.slug}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsFormActions
        submitLabel="Add"
        submitTestId="settings-project-link-submit"
        onCancel={onDone}
        pending={pending}
        disabled={!targetProjectId}
      />
    </form>
  );
}

function RemoveProjectLink({
  targetProjectId,
  pending,
  onRemove,
}: {
  targetProjectId: string;
  pending: boolean;
  onRemove: (targetProjectId: string) => Promise<void>;
}) {
  return (
    <button
      type="button"
      className="btn btn-danger self-start"
      disabled={pending}
      onClick={() => {
        void onRemove(targetProjectId);
      }}
      data-testid="settings-project-link-remove"
    >
      <PendingIcon pending={pending} icon={Trash2} />
      Remove
    </button>
  );
}

export function ProjectSettingsLinks({ projectId }: { projectId: string }) {
  const subview = useSettingsSubview();
  const { data } = trpc.project.listLinks.useQuery({ projectId });

  const utils = trpc.useUtils();
  const remove = trpc.project.removeLink.useMutation();
  const removalKey = (targetId: string) => `${projectId}:${targetId}`;
  const inFlight = useRef(new Set<string>());
  const [pendingRemovals, setPendingRemovals] = useState<ReadonlySet<string>>(new Set());

  async function removeLink(targetProjectId: string): Promise<void> {
    const key = removalKey(targetProjectId);
    if (inFlight.current.has(key)) return;
    inFlight.current.add(key);
    setPendingRemovals(new Set(inFlight.current));
    try {
      await remove.mutateAsync({ projectId, targetProjectId });
      await utils.project.listLinks.invalidate({ projectId });
      toast.success("Readable project removed");
    } catch (error) {
      toast.error(errorText(error, "Could not remove readable project"));
    } finally {
      inFlight.current.delete(key);
      setPendingRemovals(new Set(inFlight.current));
    }
  }

  const openGrantForm = (): void => {
    if (!data || !subview) return;
    subview.open({
      title: "Add readable project",
      content: (
        <ProjectLinkGrantForm
          projectId={projectId}
          sourceSlug={data.source.slug}
          targets={data.availableTargets}
          onDone={() => {
            subview.close();
          }}
        />
      ),
    });
  };

  const columns = [
    { key: "target", label: "Readable project", className: "w-full whitespace-normal" },
    { key: "access", label: "Access" },
    ...(data?.canManage ? [{ key: "actions", label: "Actions", align: "end" as const }] : []),
  ] as const;

  const canGrant = data?.canManage === true && data.availableTargets.length > 0;
  // Nothing to list and nothing to grant is a heading, a paragraph and a dead
  // button — an account with one project hit exactly that. Existing links still
  // render when there is no target left to add, and the section reappears the
  // moment a second project exists. Absent while loading rather than a spinner
  // that resolves to nothing, which is the same heading with extra steps.
  if (!data || (data.links.length === 0 && !canGrant)) return null;

  return (
    <SettingsSection
      title={
        <>
          {/* `{" "}` because JSX strips the leading space of a multi-line text
              node — without it the slug runs into the next word. Named from
              the reader's side: this project is the link's source, and its
              agents read the listed targets, never the other way round. */}
          Projects <strong>{data.source.slug}</strong> can read
        </>
      }
      description={
        <>
          Agents in <strong>{data.source.slug}</strong> can read these projects&apos; global memory
          (read-only).
          {!data.canManage ? " Only organization owners and admins can change this." : null}
        </>
      }
      action={
        canGrant ? (
          <SettingsAddButton
            label="Add readable project"
            onClick={openGrantForm}
            data-testid="settings-project-link-add"
          />
        ) : undefined
      }
      data-testid="settings-project-links"
    >
      {data.links.length === 0 ? null : (
        <>
          <div
            className="flex flex-col gap-2 md:hidden"
            data-testid="settings-project-links-mobile"
          >
            {data.links.map((link) => (
              <div
                key={link.id}
                className="flex min-w-0 flex-col gap-3 rounded-lg border border-line p-3 text-13"
                data-testid="settings-project-link-row"
              >
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-11 font-semibold uppercase tracking-wide text-t3">
                    Readable project
                  </span>
                  <span
                    className="break-all font-medium"
                    data-testid="settings-project-link-target-name"
                  >
                    {link.slug}
                  </span>
                </div>
                <div className="text-t2">Global context · read-only</div>
                {data.canManage ? (
                  <RemoveProjectLink
                    targetProjectId={link.id}
                    pending={pendingRemovals.has(removalKey(link.id))}
                    onRemove={removeLink}
                  />
                ) : null}
              </div>
            ))}
          </div>
          <div className="hidden md:block">
            <SettingsTable columns={columns} data-testid="settings-project-links-table">
              {data.links.map((link) => (
                <TableRow key={link.id} data-testid="settings-project-link-row">
                  <TableCell
                    className="name break-all whitespace-normal"
                    data-testid="settings-project-link-target-name"
                  >
                    {link.slug}
                  </TableCell>
                  <TableCell>Global context · read-only</TableCell>
                  {data.canManage ? (
                    <TableCell className="text-end">
                      <RemoveProjectLink
                        targetProjectId={link.id}
                        pending={pendingRemovals.has(removalKey(link.id))}
                        onRemove={removeLink}
                      />
                    </TableCell>
                  ) : null}
                </TableRow>
              ))}
            </SettingsTable>
          </div>
        </>
      )}
    </SettingsSection>
  );
}
