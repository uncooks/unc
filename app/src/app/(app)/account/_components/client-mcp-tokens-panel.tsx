"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { RefreshCw, Trash2 } from "lucide-react";

import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { formatDistanceToNow } from "date-fns";
import { toast } from "sonner";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectItemsSkeleton,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  SettingsAddButton,
  SettingsDetailRow,
  SettingsExpandChevron,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
  SettingsTable,
  rowActivation,
} from "@/components/ui/settings";
import { InlineEdit } from "@/components/ui/inline-edit";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { TableCell, TableRow } from "@/components/ui/table";
import { TokenSecretPanel } from "./token-secret-panel";

type TokenListRow = inferRouterOutputs<AppRouter>["tokens"]["list"][number];

/**
 * What a token IS at a glance — its label, whether it still works, and the two
 * irreversible actions on it. Project / account / the token fragment / created /
 * last-used moved into the expanded row: eight columns overflowed the settings
 * pane, and none of those is something you scan the list by.
 */
const COLUMNS = [
  // The expand chevron lives INSIDE the label cell, not a gutter column of its
  // own — as a separate column it pushed the label clear of the "Label" header.
  { key: "label", label: "Label" },
  { key: "status", label: "Status" },
  { key: "actions", label: "Actions", align: "end" as const },
];

/** Detail row spans every column — derived, never a literal. */
const COLUMN_COUNT = COLUMNS.length;

/**
 * Generate-token form. Label + project are required; the server pins the token
 * to that project with manager scope. Self-contained (owns its own `useState`
 * and queries `project.list`) because the settings shell snapshots a subview's
 * content as an element.
 */
function GenerateTokenForm({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (rawToken: string, keepDraft: boolean) => void;
}) {
  const utils = trpc.useUtils();
  const { data: projects, isLoading: projectsLoading } = trpc.project.list.useQuery();

  const [label, setLabel] = useState("");
  const [projectId, setProjectId] = useState("");
  const submission = useEditorSubmission("create-client-mcp-token");
  const pending = submission.asyncProps["data-async"] === "saving";

  const createMut = trpc.tokens.create.useMutation({
    onSuccess: (data) => {
      void utils.tokens.list.invalidate();
      const keepDraft = !submission.matches();
      if (!keepDraft) {
        setLabel("");
        setProjectId("");
      }
      onCreated(data.rawToken, keepDraft);
    },
    onError: (e) => toast.error(e.message),
  });

  function submit(e: React.SyntheticEvent<HTMLFormElement>): void {
    e.preventDefault();
    if (pending) return;
    const trimmed = label.trim();
    if (!trimmed) {
      toast.error("Label is required");
      return;
    }
    if (!projectId) {
      toast.error("Project is required");
      return;
    }
    submission.submit(() => createMut.mutateAsync({ label: trimmed, projectId }));
  }

  return (
    <form onSubmit={submit} className="settings-col flex flex-col">
      <SettingsRow label="Label" htmlFor="token-label" description="What this token is for.">
        <InlineEdit
          id="token-label"
          value={label}
          onChange={(value) => {
            submission.changed();
            setLabel(value);
          }}
          {...submission.asyncProps}
          placeholder="My laptop claude"
          ariaLabel="Label"
          data-testid="settings-token-label-input"
        />
      </SettingsRow>
      <SettingsRow label="Project" description="The project this token can act on.">
        <Select
          value={projectId}
          onValueChange={(v) => {
            if (typeof v === "string" && v !== projectId) {
              submission.changed();
              setProjectId(v);
            }
          }}
        >
          <SelectTrigger {...submission.asyncProps} data-testid="settings-token-project-trigger">
            <SelectValue>
              {() => (projects ?? []).find((p) => p.id === projectId)?.slug ?? "Select a project"}
            </SelectValue>
          </SelectTrigger>
          <SelectContent align="end">
            {projectsLoading ? (
              <SelectItemsSkeleton />
            ) : (projects ?? []).length === 0 ? (
              <div className="p-2 text-13 text-[var(--t3)]">No projects available.</div>
            ) : (
              (projects ?? []).map((p) => (
                <SelectItem key={p.id} value={p.id}>
                  {p.slug}
                </SelectItem>
              ))
            )}
          </SelectContent>
        </Select>
      </SettingsRow>
      <SettingsFormActions
        submitLabel="Generate"
        onCancel={onCancel}
        pending={pending}
        disabled={!label.trim() || !projectId}
        submitTestId="settings-token-submit"
      />
    </form>
  );
}

/** Two-phase generate flow (create → reveal-once), self-contained for the subview. */
function GenerateTokenFlow({ onDone }: { onDone: () => void }) {
  const [created, setCreated] = useState<{ rawToken: string; keepDraft: boolean } | null>(null);

  return (
    <div data-testid="settings-token-dialog">
      <div hidden={created !== null}>
        <GenerateTokenForm
          onCancel={onDone}
          onCreated={(rawToken, keepDraft) => {
            setCreated({ rawToken, keepDraft });
          }}
        />
      </div>
      {created && (
        <TokenSecretPanel
          rawToken={created.rawToken}
          onDone={() => {
            if (created.keepDraft) setCreated(null);
            else onDone();
          }}
        />
      )}
    </div>
  );
}

/** One fact in an expanded token: label above, value below. */
function TokenDetail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-0.5">
      <span className="text-12 text-[var(--t3)]">{label}</span>
      <span className="min-w-0 truncate text-[var(--t1)]">{children}</span>
    </div>
  );
}

function TokenRow({ token }: { token: TokenListRow }) {
  const utils = trpc.useUtils();
  const subview = useSettingsSubview();

  const [expanded, setExpanded] = useState(false);
  const [refreshOpen, setRefreshOpen] = useState(false);
  const [revokeOpen, setRevokeOpen] = useState(false);

  const isRevoked = token.revokedAt != null;

  const refreshMut = trpc.tokens.refresh.useMutation({
    onSuccess: (data) => {
      void utils.tokens.list.invalidate();
      setRefreshOpen(false);
      subview?.open({
        title: "Refreshed token",
        content: (
          <TokenSecretPanel
            rawToken={data.rawToken}
            onDone={() => {
              subview.close();
            }}
          />
        ),
      });
      toast.success("Token refreshed");
    },
    onError: (e) => toast.error(e.message),
  });

  const revokeMut = trpc.tokens.revoke.useMutation({
    onSuccess: () => {
      void utils.tokens.list.invalidate();
      setRevokeOpen(false);
      toast.success("Token revoked");
    },
    onError: (e) => toast.error(e.message),
  });

  return (
    <>
      <TableRow
        data-testid="settings-token-row"
        aria-expanded={expanded}
        // Project / account / token fragment / timestamps live only in the
        // detail row, so expanding is the only way to reach them — it cannot be
        // mouse-only. The chevron is `aria-hidden`; the row owns the disclosure.
        className="cursor-pointer"
        {...rowActivation(() => {
          setExpanded((v) => !v);
        })}
      >
        <TableCell>
          <span className="inline-flex items-center gap-0.5">
            <SettingsExpandChevron expanded={expanded} data-testid="settings-token-expand" />
            <span className="name font-medium text-[var(--t1)]">{token.label}</span>
          </span>
        </TableCell>
        <TableCell>
          {isRevoked ? (
            <span className="chip inactive" data-testid="settings-token-revoked-badge">
              Revoked
            </span>
          ) : (
            <span className="chip solid">Active</span>
          )}
        </TableCell>
        <TableCell>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="btn btn-ghost"
              data-testid="settings-token-refresh"
              disabled={isRevoked || refreshMut.isPending}
              onClick={() => {
                setRefreshOpen(true);
              }}
            >
              <PendingIcon pending={refreshMut.isPending} icon={RefreshCw} />
              Refresh
            </button>
            <button
              type="button"
              className="btn btn-danger"
              data-testid="settings-token-revoke"
              disabled={isRevoked || revokeMut.isPending}
              onClick={() => {
                setRevokeOpen(true);
              }}
            >
              <PendingIcon pending={revokeMut.isPending} icon={Trash2} />
              Revoke
            </button>
          </div>
        </TableCell>
      </TableRow>

      {/* Both confirms live OUTSIDE the row: `AlertDialogContent` renders through
          a portal, and a portal still propagates synthetic events up the REACT
          tree — nested inside `<TableRow>`, every click in the dialog reached the
          row's expand handler and silently toggled it. */}
      <AlertDialog open={refreshOpen} onOpenChange={setRefreshOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Refresh token?</AlertDialogTitle>
            <AlertDialogDescription>
              Any existing clients using this token will stop working. A new token will be shown
              once.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={refreshMut.isPending}
              onClick={(e) => {
                e.preventDefault();
                refreshMut.mutate({ id: token.id });
              }}
            >
              <PendingIcon pending={refreshMut.isPending} icon={RefreshCw} />
              Refresh
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={revokeOpen} onOpenChange={setRevokeOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Revoke token?</AlertDialogTitle>
            <AlertDialogDescription>
              “{token.label}” will stop working immediately. This cannot be undone — generate a new
              token if you need to restore access.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={revokeMut.isPending}
              onClick={(e) => {
                e.preventDefault();
                revokeMut.mutate({ id: token.id });
              }}
            >
              <PendingIcon pending={revokeMut.isPending} icon={Trash2} />
              Revoke
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {expanded ? (
        <SettingsDetailRow colSpan={COLUMN_COUNT} data-testid="settings-token-detail-row">
          <div className="grid gap-x-8 gap-y-3 p-3 sm:grid-cols-2">
            <TokenDetail label="Project">
              <span className="mono text-[var(--t1)]">{token.projectSlug}</span>
            </TokenDetail>
            <TokenDetail label="Account">
              <span className="mono text-[var(--t1)]">{token.accountSlug}</span>
            </TokenDetail>
            <TokenDetail label="Token">
              <span className="mono text-[var(--t1)]">
                {token.tokenPrefix}•••{token.tokenLastFour}
              </span>
            </TokenDetail>
            <TokenDetail label="Created">
              {formatDistanceToNow(token.createdAt, { addSuffix: true })}
            </TokenDetail>
            <TokenDetail label="Last used">
              {token.lastUsedAt ? formatDistanceToNow(token.lastUsedAt, { addSuffix: true }) : "—"}
            </TokenDetail>
          </div>
        </SettingsDetailRow>
      ) : null}
    </>
  );
}

export function ClientMcpTokensPanel() {
  const { data: tokens, isLoading } = trpc.tokens.list.useQuery();
  const subview = useSettingsSubview();

  return (
    <SettingsSection
      title="Client MCP"
      description="Tokens that connect an agent CLI (claude, codex, opencode) to a project's MCP server."
      action={
        <SettingsAddButton
          label="Generate token"
          data-testid="settings-add-token"
          onClick={() => {
            subview?.open({
              title: "Generate token",
              content: (
                <GenerateTokenFlow
                  onDone={() => {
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
      ) : !tokens || tokens.length === 0 ? null : (
        <SettingsTable columns={COLUMNS}>
          {tokens.map((token) => (
            <TokenRow key={token.id} token={token} />
          ))}
        </SettingsTable>
      )}
    </SettingsSection>
  );
}
