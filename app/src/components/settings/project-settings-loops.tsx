"use client";

import { getQueryKey } from "@trpc/react-query";
import { useSettingSource } from "@/hooks/use-setting-source";
import { useAsyncControl } from "@/hooks/use-async-control";

import { loopEventTypeLabel, loopReasonLabel } from "@/lib/loop-labels";

import { useState } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { GripVertical } from "lucide-react";
import { trpc } from "@/components/providers";
import type { AppRouter } from "@/server/trpc/router";
import { useDndReorder } from "@/hooks/use-dnd-reorder";
import { cn } from "@/lib/utils";
import { LOOP_CARD_TABLE, loopChannelLabel } from "./loop-events-model";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { LoopEnabledSwitch } from "./loop-enabled-switch";
import { TableCell, TableRow } from "@/components/ui/table";
import {
  SettingsAttentionCallout,
  SettingsEmpty,
  SettingsLoading,
  SettingsSection,
  SettingsTable,
  rowActivation,
  type SettingsTableColumn,
} from "@/components/ui/settings";
import { useSettingsSubview } from "./settings-modal-shell";
import { LoopEditorView } from "./loop-editor";
import { RemoteSurfacesRetry } from "@/components/repository-cutover";
import { useRemoteSurfaces } from "@/hooks/use-remote-surfaces";
import { ForgeAutomationStatus, RemoteForge } from "./forge-automation";
import { LoopEventsView } from "./loop-events";

export type SettingsLoop = inferRouterOutputs<AppRouter>["loop"]["get"];
// Table-fixed: the name column takes whatever the sized columns leave.
const LOOP_COLUMNS: SettingsTableColumn[] = [
  { key: "drag", label: "", className: "w-8" },
  { key: "name", label: "Loop" },
  { key: "runsAs", label: "Runs as", className: "w-32" },
  { key: "channels", label: "Attaches channels", className: "w-44" },
  { key: "enabled", label: "On", align: "end", className: "w-14" },
];
export function LoopListLoadError({ onRetry }: { onRetry: () => void }) {
  return (
    <div
      role="alert"
      className="flex items-center gap-3 text-13 text-destructive"
      data-testid="loops-load-error"
    >
      <span>Couldn&apos;t load loops</span>
      <Button
        type="button"
        variant="outline"
        className="border-[var(--line)]"
        size="sm"
        onClick={onRetry}
      >
        Retry
      </Button>
    </div>
  );
}
const ANTHROPIC_LEGAL_URL = "https://www.anthropic.com/legal";
export function LoopSubscriptionAutomationWarning() {
  return (
    <SettingsAttentionCallout
      role="note"
      className="text-13"
      data-testid="loops-subscription-warning"
    >
      Automating Claude is explicitly prohibited under Anthropic subscriptions — see{" "}
      <strong>§3, &quot;Use of our Services&quot;</strong> of the Consumer Terms of Service at{" "}
      <a
        href={ANTHROPIC_LEGAL_URL}
        target="_blank"
        rel="noreferrer"
        className="underline underline-offset-2"
      >
        anthropic.com/legal
      </a>
      . Use other agents for automation, or a runtime with an Anthropic API key.
    </SettingsAttentionCallout>
  );
}
export function ProjectSettingsLoops({ projectId }: { projectId: string }) {
  const loops = trpc.loop.list.useQuery({ projectId });
  const setup = useRemoteSurfaces();
  const { surfaces } = setup;
  const project = trpc.project.get.useQuery({ id: projectId }, { enabled: !!surfaces?.remotes });
  const accountId = project.data?.accountId ?? "";
  const remotes = trpc.projectRemotes.get.useQuery(
    { accountId, projectId },
    { enabled: !!surfaces?.remotes && !!accountId },
  );
  const failedSetup = setup.error
    ? setup.retry
    : surfaces?.remotes && project.error
      ? () => {
          void project.refetch();
        }
      : surfaces?.remotes && remotes.error
        ? () => {
            void remotes.refetch();
          }
        : null;
  const attached = remotes.data?.remotes.filter((r) => r.state === "attached") ?? [];
  const automation = trpc.project.forgeAutomation.useQuery(
    { projectId },
    { enabled: surfaces?.remotes === false },
  );
  const catalog = trpc.loop.triggerCatalog.useQuery({ projectId });
  const destinations = trpc.loop.listDestinations.useQuery({ projectId });
  const workflows = trpc.workflow.list.useQuery({ projectId });
  const capabilities = trpc.directory.integrationCapabilities.useQuery({ projectId });
  const canManage = capabilities.data?.canManage === true;
  const subview = useSettingsSubview();
  const utils = trpc.useUtils();
  const [search, setSearch] = useState("");
  const [source, setSource] = useState("");
  const [announcement, setAnnouncement] = useState("");
  const [error, setError] = useState<string | null>(null);
  const refresh = () => utils.loop.list.invalidate({ projectId });
  const reorder = trpc.loop.reorder.useMutation({
    onSuccess: async (_result, { orderedLoopIds }) => {
      await Promise.all([
        refresh(),
        ...orderedLoopIds.map((loopId) => utils.loop.get.invalidate({ loopId })),
      ]);
    },
    onError: (error) => {
      setError(error.message);
      void refresh();
    },
  });
  const rows = loops.data ?? [];
  const showReorder = canManage && !search && !source;
  const canReorder = showReorder && !reorder.isPending;
  function saveOrder(orderedLoopIds: string[]) {
    if (!canReorder) return;
    setError(null);
    reorder.mutate({ projectId, orderedLoopIds });
  }
  const dnd = useDndReorder({ items: rows, getId: (row) => row.id, onReorder: saveOrder });
  const rowById = new Map(rows.map((row) => [row.id, row]));
  const orderedRows = dnd.order
    .map((id) => rowById.get(id))
    .filter((row): row is SettingsLoop => row !== undefined);
  const providers = catalog.data?.providers ?? [];
  function openLoopEditor(loop: SettingsLoop | null, action: "create" | "follow_up") {
    if (!subview) return;
    subview.open({
      title: loop?.name ?? (action === "create" ? "New loop" : "New follow-up loop"),
      content: (
        <LoopEditorView
          projectId={projectId}
          loopId={loop?.id ?? null}
          action={action}
          onDone={() => {
            void refresh();
            subview.close();
          }}
        />
      ),
    });
  }
  function sourceLabel(loop: SettingsLoop) {
    const provider = providers.find((provider) => provider.id === loop.subscription?.provider);
    return `${provider?.label ?? "Unknown source"} · ${loop.subscription?.eventTypes.map((type) => loopEventTypeLabel(provider, type)).join(" / ") ?? ""}`;
  }
  function runsAs(loop: SettingsLoop) {
    if (loop.action === "follow_up") return "Follow-up";
    return (
      workflows.data?.find((workflow) => workflow.id === loop.revision?.workflowId)?.name ?? "—"
    );
  }
  function channelSummary(loop: SettingsLoop) {
    const config = loop.revision?.config;
    if (!config) return ["—"];
    const origin = providers.find((provider) => provider.id === loop.subscription?.provider);
    const types =
      origin?.types.filter((type) => loop.subscription?.eventTypes.includes(type.type)) ?? [];
    const thread = `${origin?.label ?? "Source"} issue/MR`;
    if (config.action === "follow_up") return [config.attachAsChannel ? thread : "—"];
    const labels = config.channels.flatMap((channel) => {
      if (!("provider" in channel)) return [];
      return [loopChannelLabel(channel, destinations.data ?? [])];
    });
    if (types.some((type) => type.hasTriggerChannel)) labels.unshift(thread);
    return labels.length ? labels : ["—"];
  }
  const filtered = orderedRows.filter(
    (row) =>
      (!source || row.subscription?.provider === source) &&
      `${row.name} ${sourceLabel(row)}`.toLowerCase().includes(search.toLowerCase()),
  );
  return (
    <SettingsSection
      title={
        <span className="inline-flex items-center gap-2">
          Loops{" "}
          <span className="chip" data-testid="loops-early-access">
            Early access
          </span>
        </span>
      }
      data-testid="project-settings-loops"
      description={
        <>
          Turn events into tasks or follow-ups.
          <br />
          Order sets match priority — first matching loop wins.
        </>
      }
      action={
        <div className="flex flex-wrap gap-2">
          {(surfaces?.remotes ? attached.length > 0 : surfaces && automation.data?.status) ? (
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() =>
                subview?.open({
                  title: "Forge events",
                  subtitle: "Project forge events · retained 30 days",
                  content: <LoopEventsView projectId={projectId} />,
                })
              }
            >
              Forge events
            </button>
          ) : null}
          {canManage && !loops.error ? (
            <button
              type="button"
              className="btn btn-primary"
              data-testid="loops-create"
              onClick={() => {
                openLoopEditor(null, "create");
              }}
            >
              New loop
            </button>
          ) : null}
        </div>
      }
    >
      <LoopSubscriptionAutomationWarning />
      {failedSetup ? <RemoteSurfacesRetry onRetry={failedSetup} /> : null}
      {surfaces?.remotes === false ? (
        <ForgeAutomationStatus projectId={projectId} notice />
      ) : surfaces?.remotes && surfaces.forge ? (
        attached.map((remote) => (
          <RemoteForge
            key={remote.id}
            target={{ projectId, accountId, remoteId: remote.id }}
            notice={remote.name}
          />
        ))
      ) : null}
      <div className="my-3 flex flex-wrap gap-2">
        <Input
          aria-label="Search loops"
          placeholder="Search loops"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
          }}
          className="max-w-64"
        />
        <select
          aria-label="Loop source"
          className="field w-auto"
          value={source}
          onChange={(event) => {
            setSource(event.target.value);
          }}
        >
          <option value="">All sources</option>
          {[
            ...new Set(
              rows
                .map((row) => row.subscription?.provider)
                .filter((provider): provider is string => Boolean(provider)),
            ),
          ].map((provider) => (
            <option key={provider} value={provider}>
              {providers.find((entry) => entry.id === provider)?.label ?? provider}
            </option>
          ))}
        </select>
      </div>
      {error ? (
        <p role="alert" className="mb-3 text-13 text-destructive">
          {error}
        </p>
      ) : null}
      {loops.isPending ? (
        <SettingsLoading />
      ) : loops.error ? (
        <LoopListLoadError
          onRetry={() => {
            void loops.refetch();
          }}
        />
      ) : !rows.length ? (
        <SettingsEmpty
          title="No loops yet"
          description="Create a loop to route an event into a task."
        />
      ) : (
        <SettingsTable className={LOOP_CARD_TABLE} columns={LOOP_COLUMNS}>
          {filtered.map((loop, index) => (
            <TableRow
              key={loop.id}
              data-testid={`loop-row-${loop.id}`}
              data-loop-id={loop.id}
              {...rowActivation(() => {
                openLoopEditor(loop, loop.action);
              })}
              {...(canReorder ? dnd.getItemProps(loop.id) : {})}
              className={cn("cursor-pointer", dnd.draggingId === loop.id && "opacity-50")}
            >
              <TableCell className="@max-[51rem]/settings:col-span-2">
                {showReorder ? (
                  <button
                    type="button"
                    {...dnd.getItemProps(loop.id)}
                    className="iconbtn cursor-grab"
                    aria-label={`Reorder ${loop.name}; use Arrow Up or Arrow Down`}
                    data-testid="loop-reorder-handle"
                    onClick={(event) => {
                      event.stopPropagation();
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
                      event.preventDefault();
                      event.stopPropagation();
                      const target = index + (event.key === "ArrowUp" ? -1 : 1);
                      if (target < 0 || target >= rows.length) return;
                      const ids = orderedRows.map((row) => row.id);
                      ids.splice(target, 0, ...ids.splice(index, 1));
                      const grip = event.currentTarget;
                      if (!canReorder) return;
                      setError(null);
                      reorder.mutate(
                        { projectId, orderedLoopIds: ids },
                        {
                          onSuccess: () => {
                            grip.focus({ preventScroll: true });
                            setAnnouncement(
                              `Moved to position ${String(target + 1)} of ${String(rows.length)}`,
                            );
                          },
                        },
                      );
                    }}
                  >
                    <GripVertical className="size-3 text-[var(--t3)]" />
                  </button>
                ) : null}
              </TableCell>
              <TableCell className="@max-[51rem]/settings:col-span-2">
                <div className="truncate text-13 font-medium" title={loop.name}>
                  {loop.name}
                </div>
                <div className="mt-0.5 truncate text-12 text-[var(--t3)]">
                  {sourceLabel(loop)}
                  {!loop.deletable ? " · Built-in" : ""}
                </div>
                {loop.invalidReason ? (
                  <div className="mt-0.5 text-12 text-destructive" data-testid="loop-invalid">
                    Invalid · {loopReasonLabel(loop.invalidReason)}
                  </div>
                ) : !loop.currentRevisionId ? (
                  <div
                    className="mt-0.5 text-12 text-[var(--t2)]"
                    data-testid="loop-needs-configuration"
                  >
                    Needs configuration
                  </div>
                ) : null}
              </TableCell>
              <TableCell className="truncate text-13">
                <span className="mr-1 text-12 text-[var(--t3)] @min-[51rem]/settings:hidden">
                  Runs as
                </span>
                {runsAs(loop)}
              </TableCell>
              <TableCell className="min-w-0 text-13">
                <span className="mr-1 text-12 text-[var(--t3)] @min-[51rem]/settings:hidden">
                  Attaches channels
                </span>
                {channelSummary(loop).length > 1 ? (
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <span
                          tabIndex={0}
                          className="inline-flex min-w-0 max-w-full items-center gap-1 align-middle"
                        />
                      }
                    >
                      <span className="truncate">{channelSummary(loop)[0]}</span>
                      <span className="shrink-0 text-[var(--t3)]">
                        +{channelSummary(loop).length - 1}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>{channelSummary(loop).join(" · ")}</TooltipContent>
                  </Tooltip>
                ) : (
                  <span className="truncate">{channelSummary(loop)[0]}</span>
                )}
              </TableCell>
              <TableCell
                className="pr-4 @max-[51rem]/settings:col-span-2 @max-[51rem]/settings:flex @max-[51rem]/settings:items-center @max-[51rem]/settings:justify-end @max-[51rem]/settings:gap-2"
                onClick={(event) => {
                  event.stopPropagation();
                }}
              >
                <span className="text-12 text-[var(--t3)] @min-[51rem]/settings:hidden">
                  Enabled
                </span>
                <LoopEnabled projectId={projectId} loop={loop} disabled={!canManage} />
              </TableCell>
            </TableRow>
          ))}
          {!filtered.length ? (
            <TableRow>
              <TableCell colSpan={LOOP_COLUMNS.length} className="text-[var(--t3)]">
                No loops match these filters.
              </TableCell>
            </TableRow>
          ) : null}
        </SettingsTable>
      )}
      <p
        role="status"
        aria-live="polite"
        className="sr-only"
        data-testid="loops-reorder-announcement"
      >
        {announcement}
      </p>
      {!loops.error ? (
        <p className="mt-3 text-12 text-[var(--t3)]">
          Built-in loops can be edited or disabled, not deleted. Disabling stops new tasks; existing
          tasks keep receiving follow-ups.
          {canManage
            ? " Drag rows to change priority, or focus a grip and use arrow keys."
            : " Only administrators can change loops."}
          {canManage && (search || source) ? " Clear filters to reorder." : ""}
        </p>
      ) : null}
    </SettingsSection>
  );
}

function LoopEnabled({
  projectId,
  loop,
  disabled,
}: {
  projectId: string;
  loop: SettingsLoop;
  disabled: boolean;
}) {
  const utils = trpc.useUtils();
  const input = { projectId };
  const mutation = trpc.loop.setEnabled.useMutation({
    onSuccess: (_data, { loopId }) => {
      void utils.loop.get.invalidate({ loopId }, { refetchType: "all" });
    },
  });
  const source = useSettingSource(
    getQueryKey(trpc.loop.list, input, "query"),
    () => utils.loop.list.getData(input)?.find((row) => row.id === loop.id)?.enabled,
  );
  const enabled = useAsyncControl({
    key: `${projectId}:${loop.id}:enabled`,
    value: loop.enabled,
    ...source,
    commit: (next) => mutation.mutateAsync({ loopId: loop.id, enabled: next }),
  });
  return (
    <LoopEnabledSwitch
      checked={enabled.value}
      unsupportedReason={loop.unsupportedReason}
      provider={loop.subscription?.provider}
      {...enabled.asyncProps}
      disabled={disabled}
      aria-label={`Enable ${loop.name}`}
      data-testid={`loop-enabled-${loop.id}`}
      onCheckedChange={(value) => {
        void enabled.set(value);
      }}
    />
  );
}
