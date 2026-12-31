"use client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Play } from "lucide-react";

import { errorText } from "@/lib/error-text";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { actionSurfaceIsVisible } from "@/lib/action-surface";
import type { inferRouterOutputs } from "@trpc/server";
import { Check, X } from "lucide-react";
import { trpc } from "@/components/providers";
import type { AppRouter } from "@/server/trpc/router";
import type { PayloadSchema } from "@/server/db/json-types";
import { isJsonObject } from "@/lib/json-value";
import { parseMatchJson, sampleSchemaErrors } from "@/lib/loop-match-sample";
import { formatRelativeAgo } from "@/lib/relative-time";
import { useEntityUrls } from "@/contexts/tenant-host";
import {
  loopEventTypeLabel,
  loopDecisionLabel,
  loopPreviewVerdict,
  loopReasonLabel,
  loopWebhookErrorLabel,
  loopChannelKindLabel,
} from "@/lib/loop-labels";
import { useSettingsSubview } from "./settings-modal-shell";
import { cn } from "@/lib/utils";
import { useNow } from "@/hooks/use-now";
import { useTaskEntity } from "@/hooks/use-task-entity-cache";
import { useProjectSlugs } from "@/contexts/project-slugs";
import { useSettingsModal } from "@/contexts/settings-modal";
import { TaskLink } from "@/components/task-link";
import { TemplateFieldEditor } from "@/components/template-field-editor";
import { Button } from "@/components/ui/button";
import { DeliveryRepairActions } from "@/components/delivery-repair-actions";
import { Textarea } from "@/components/ui/textarea";
import { TableCell, TableRow } from "@/components/ui/table";
import {
  SettingsLoading,
  SettingsSection,
  SettingsTable,
  rowActivation,
} from "@/components/ui/settings";
import {
  Sheet,
  SheetContent,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";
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
import type { SettingsLoop } from "./project-settings-loops";
import {
  LOOP_CARD_TABLE,
  attributeLoopOperations,
  loopDeliveryState,
  loopRepairActions,
  type LoopRepairAction,
} from "./loop-events-model";

type Outputs = inferRouterOutputs<AppRouter>;
type LoopEvent =
  | Outputs["loop"]["listProjectForgeEvents"]["events"][number]
  | Outputs["loop"]["listEvents"]["events"][number];
type OutboundOperation = Outputs["integrationOutbox"]["listForLoop"][number];
type RepairSurface = { kind: "table" | "sheet"; eventId: string } | { kind: "confirm" };
interface RepairRefusal {
  surface: RepairSurface;
  operationId: string;
  action: LoopRepairAction;
  message: string;
}

type MatchResult = Outputs["loop"]["testMatch"];
const DECISIONS = [
  "created",
  "followup",
  "deduped",
  "action",
  "ignored",
  "refused",
  "awaiting_decision",
  "awaiting_identity",
] as const;
function DecisionBadge({
  decision,
  children,
}: {
  decision: string | null;
  children?: React.ReactNode;
}) {
  const label = children ?? loopDecisionLabel(decision);
  return (
    <span
      className={cn(
        "inline-block max-w-full truncate align-middle rounded border px-2 py-0.5 text-11",
        decision === "created" && "border-emerald-400/50 text-emerald-700 dark:text-emerald-400",
        decision === "refused" && "border-destructive/40 text-destructive",
        decision === "followup" && "bg-muted",
      )}
      title={typeof label === "string" ? label : undefined}
      data-testid="loop-event-decision"
    >
      {label}
    </span>
  );
}
export function LoopRoutingStatus({
  phase,
  trace,
  provider,
}: {
  phase?: string;
  trace: { step: string; reason: string }[];
  provider?: string | null;
}) {
  if (!phase && !trace.length) return null;
  return (
    <SettingsSection title="Routing status">
      {phase ? (
        <p className="text-13" data-testid="loop-decision-phase">
          {loopReasonLabel(`decision_${phase}`)}
        </p>
      ) : null}
      {trace.length ? (
        <ul className="list-disc space-y-1 pl-4 text-13" data-testid="loop-routing-trace">
          {trace.map((entry, index) => (
            <li key={`${String(index)}:${entry.step}`}>
              {loopReasonLabel(entry.reason, { provider })}
            </li>
          ))}
        </ul>
      ) : null}
    </SettingsSection>
  );
}

function JsonBlock({ value }: { value: object | string | number | boolean | null | undefined }) {
  return (
    <pre className="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border p-3 font-mono text-12">
      {JSON.stringify(value ?? null, null, 2)}
    </pre>
  );
}
function LoopTaskLink({ projectId, taskId }: { projectId: string; taskId: string }) {
  const { taskPath } = useEntityUrls();
  const task = useTaskEntity({ projectId, id: taskId });
  const slugs = useProjectSlugs().get(projectId);
  const settings = useSettingsModal();
  if (!task.data || !slugs)
    return (
      <span className="text-12 text-[var(--t3)]">{task.isError ? "Task unavailable" : "…"}</span>
    );
  return (
    <TaskLink
      href={taskPath(slugs.accountSlug, slugs.projectSlug, task.data.number)}
      prefetch={false}
      className="whitespace-nowrap text-12 font-medium hover:underline"
      onClick={(event) => {
        event.stopPropagation();
        settings.close();
      }}
    >
      #{task.data.number}
    </TaskLink>
  );
}
export function LoopRefusalNoticeDelivery({
  delivery,
}: {
  delivery: NonNullable<LoopEvent["refusalNoticeDelivery"]>;
}) {
  return (
    <div
      data-testid="loop-refusal-notice-delivery"
      data-state={delivery.status}
      className="min-w-24 text-12"
    >
      <span className={cn("capitalize", delivery.status === "failed" && "text-destructive")}>
        {delivery.status}
      </span>
      {delivery.lastErrorCode ? (
        <p className="mt-1 font-mono text-11 text-destructive">{delivery.lastErrorCode}</p>
      ) : null}
      {delivery.status === "failed" || delivery.status === "unconfirmed" ? (
        <p className="mt-1 text-[var(--t3)]">Re-send the DM to try again.</p>
      ) : null}
    </div>
  );
}

export function LoopDeliveryState({
  operations,
  canManage,
  pending,
  onAction,
  refusal,
}: {
  operations: OutboundOperation[];
  canManage: boolean;
  pending: boolean;
  onAction: (
    operation: OutboundOperation,
    action: LoopRepairAction,
    host: HTMLDivElement | null,
  ) => void;
  refusal?: RepairRefusal | null;
}) {
  const host = useRef<HTMLDivElement>(null);
  const state = loopDeliveryState(operations);
  const worst = operations.find(
    (operation) => operation.status === state && operation.resolution !== "dismissed",
  );
  return (
    <div
      ref={host}
      data-testid="loop-delivery-state"
      data-state={state ?? "none"}
      data-repair-operation={worst?.id}
      data-repair-actions={worst ? loopRepairActions(worst, canManage).join(" ") : undefined}
      className="min-w-24"
    >
      <span
        className={cn(
          "text-12 capitalize",
          state === "failed" && "text-destructive",
          state === "unconfirmed" && "text-attention",
        )}
      >
        {state ?? "—"}
      </span>
      {worst ? (
        <DeliveryRepairActions
          operation={worst}
          canManage={canManage}
          pending={pending}
          onAction={(operation, action) => {
            onAction(operation, action, host.current);
          }}
          testIdPrefix="loop-repair"
        />
      ) : null}
      {refusal && refusal.operationId === worst?.id ? (
        <p
          role="alert"
          className="mt-1 text-12 text-destructive wrap-anywhere"
          data-testid="loop-delivery-repair-error"
        >
          {refusal.message}
        </p>
      ) : null}
    </div>
  );
}
function ConditionPath({
  path,
  schema,
  eventSchema,
}: {
  path: string;
  schema: PayloadSchema;
  eventSchema?: PayloadSchema;
}) {
  return (
    <div className="inline-block max-w-full align-middle">
      <span className="sr-only">{path}</span>
      <div
        inert
        aria-hidden="true"
        aria-readonly="true"
        className="pointer-events-none block max-w-80"
      >
        <TemplateFieldEditor
          value={`{${path}}`}
          onChange={() => undefined}
          schema={schema}
          eventSchema={eventSchema}
          singleLine
        />
      </div>
    </div>
  );
}

function TestMatchView({ projectId, loop }: { projectId: string; loop: SettingsLoop }) {
  const types = loop.subscription?.eventTypes ?? [];
  const [eventType, setEventType] = useState(types[0] ?? "");
  const [payloadDraft, setPayload] = useState<string | null>(null);
  const [textDraft, setText] = useState<string | null>(null);
  const [commands, setCommands] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<MatchResult | null>(null);
  const runAsUserId = result?.runAsUserId ?? loop.revision?.runAsUserId;
  const match = trpc.loop.testMatch.useMutation();
  const catalog = trpc.loop.triggerCatalog.useQuery({ projectId, loopId: loop.id });
  const members = trpc.member.list.useQuery({ accountId: loop.accountId });
  const schema: PayloadSchema = loop.subscription?.payloadSchemas[eventType] ?? {
    type: "object",
  };
  const eventSchema = loop.subscription?.eventEnvelopeSchemas[eventType];
  const provider = catalog.data?.providers.find(
    (provider) => provider.id === loop.subscription?.provider,
  );
  const catalogType = provider?.types.find((type) => type.type === eventType);
  const hasCommand = catalogType?.carriesCommand ?? false;
  const sample = catalogType?.testMatchSample;
  const payload =
    payloadDraft ??
    JSON.stringify(loop.subscription?.samplePayload ?? sample?.payload ?? {}, null, 2);
  const text = textDraft ?? sample?.text ?? "";
  const command =
    commands[eventType] ?? (sample?.command ? JSON.stringify(sample.command, null, 2) : "");
  function setCommand(value: string) {
    setCommands((current) => ({ ...current, [eventType]: value }));
  }
  async function run() {
    setError(null);
    setResult(null);
    try {
      const parsed = parseMatchJson(payload, "Payload");
      const parsedCommand =
        hasCommand && command.trim()
          ? parseMatchJson(command, "Command (event.command)")
          : undefined;
      if (parsedCommand !== undefined && !isJsonObject(parsedCommand))
        throw new Error("Enter a JSON object for event.command.");
      if (parsedCommand !== undefined) {
        const errors = sampleSchemaErrors(
          parsedCommand,
          eventSchema?.properties?.command ?? { type: "object" },
        );
        if (errors.length) throw new Error(`Command: ${errors.join("; ")}`);
      }
      setResult(
        await match.mutateAsync({
          loopId: loop.id,
          eventType,
          payload: parsed,
          sample: {
            ...(text ? { text } : {}),
            ...(parsedCommand !== undefined && isJsonObject(parsedCommand)
              ? { command: parsedCommand }
              : {}),
          },
        }),
      );
    } catch (error) {
      setError(errorText(error, "Test match failed"));
    }
  }
  return (
    <div className="flex flex-col gap-5" data-testid="loop-test-match">
      {types.length > 0 ? (
        <label className="flex flex-col gap-1 text-13">
          Event type
          <select
            className="field"
            aria-label="Test match event type"
            data-testid="loop-test-event-type"
            value={eventType}
            onChange={(event) => {
              setEventType(event.target.value);
              setResult(null);
            }}
          >
            {types.map((type) => (
              <option key={type} value={type}>
                {loopEventTypeLabel(provider, type)}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      <label className="flex flex-col gap-1 text-13">
        Payload
        <Textarea
          rows={4}
          className="font-mono text-12"
          data-testid="loop-test-payload"
          spellCheck={false}
          value={payload}
          onChange={(event) => {
            setPayload(event.target.value);
            setResult(null);
          }}
        />
      </label>
      {catalogType?.previewLimitations ? (
        <p className="text-12 text-t3" data-testid="loop-test-limitations">
          {catalogType.previewLimitations}
        </p>
      ) : null}
      <fieldset
        className="min-w-0 w-full max-w-full space-y-3 rounded-lg border p-4"
        data-testid="loop-test-normalized"
      >
        <legend className="px-1 text-13 font-medium">Normalized event sample</legend>
        <p className="text-12 text-t3">
          Preview-only event fields, separate from the provider payload. No event is sent or saved.
        </p>
        <label className="flex flex-col gap-1 text-13">
          Text (event.text, optional)
          <Textarea
            rows={2}
            data-testid="loop-test-text"
            value={text}
            onChange={(event) => {
              setText(event.target.value);
              setResult(null);
            }}
          />
        </label>
        {hasCommand ? (
          <label className="flex flex-col gap-1 text-13">
            Command (event.command, optional JSON object)
            <span className="text-12 text-t3">
              Fields:{" "}
              {Object.entries(eventSchema?.properties?.command?.properties ?? {})
                .map(
                  ([key, shape]) =>
                    `${key} (${shape.type}${eventSchema?.properties?.command?.required?.includes(key) ? ", required" : ""})`,
                )
                .join(" · ")}
            </span>
            <Textarea
              rows={4}
              className="font-mono text-12"
              data-testid="loop-test-command"
              spellCheck={false}
              value={command}
              onChange={(event) => {
                setCommand(event.target.value);
                setResult(null);
              }}
            />
          </label>
        ) : null}
      </fieldset>
      <button
        type="button"
        className="btn btn-primary self-start"
        data-testid="loop-test-run"
        disabled={match.isPending || !eventType || catalog.isPending}
        onClick={() => {
          void run();
        }}
      >
        <PendingIcon pending={match.isPending} icon={Play} />

        {match.isPending ? "Running…" : "Dry run"}
      </button>
      {error ? (
        <p role="alert" className="text-13 text-destructive">
          {error}
        </p>
      ) : null}
      {result ? (
        <section
          className="mt-2 border-t pt-4"
          aria-live="polite"
          data-testid="loop-test-result"
          data-decision={result.decision}
        >
          <h4 className="mb-3 text-11 uppercase tracking-wider text-[var(--t3)]">Result</h4>
          <div className="rounded-lg border p-4">
            <div className="mb-3 flex items-center gap-2">
              <DecisionBadge decision={result.decision}>
                {loopPreviewVerdict(result.decision)}
              </DecisionBadge>
              {result.targetTaskId ? (
                <LoopTaskLink projectId={projectId} taskId={result.targetTaskId} />
              ) : null}
            </div>
            {result.reason ? (
              <p className="mb-3 text-12 text-[var(--t3)]">
                {loopReasonLabel(result.reason, { provider: loop.subscription?.provider })}
              </p>
            ) : null}
            {result.conditionResults.length ? (
              <ul className="mb-4 space-y-2">
                {result.conditionResults.map((condition, index) => (
                  <li
                    key={index}
                    className="flex flex-wrap items-center justify-between gap-2 text-12"
                  >
                    <div>
                      <ConditionPath
                        path={condition.condition.path}
                        schema={schema}
                        eventSchema={eventSchema}
                      />{" "}
                      <span>
                        {condition.condition.op} {JSON.stringify(condition.condition.value)}
                      </span>
                      <span className="ml-2 text-[var(--t3)]">
                        actual: {JSON.stringify(condition.actual)}
                      </span>
                    </div>
                    {condition.matched ? (
                      <Check aria-label="Matched" className="size-4 text-emerald-600" />
                    ) : (
                      <X aria-label="Did not match" className="size-4 text-destructive" />
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="mb-3 text-12 text-[var(--t3)]">No conditions.</p>
            )}
            {result.previousChannelContext ? (
              <pre
                className="mb-3 whitespace-pre-wrap break-words text-12"
                data-testid="loop-test-previous-channel-context"
              >
                {result.previousChannelContext.text}
              </pre>
            ) : null}
            <dl className="grid grid-cols-[5rem_minmax(0,1fr)] sm:grid-cols-[7rem_minmax(0,1fr)] gap-x-3 gap-y-3 border-t pt-4 text-13">
              <dt className="text-[var(--t3)]">Title</dt>
              <dd className="break-words">{result.renderedIntent?.title?.text ?? "—"}</dd>
              <dt className="text-[var(--t3)]">Dedupe key</dt>
              <dd className="break-words">
                {result.renderedIntent?.dedupeKey ?? "—"}
                {result.renderedIntent?.dedupeKey ? (
                  <span className="ml-1 text-12 text-[var(--t3)]">
                    {result.targetTaskId ? "— existing task matched" : "— no open task matched"}
                  </span>
                ) : null}
              </dd>
              <dt className="text-[var(--t3)]">Channels</dt>
              <dd>
                {result.channels.length ? (
                  <ul className="space-y-2">
                    {result.channels.map((channel, index) => (
                      <li key={index} data-testid="loop-test-channel">
                        {[
                          catalog.data?.providers.find(
                            (provider) => provider.id === channel.provider,
                          )?.label ?? loopChannelKindLabel(channel.kind),
                          channel.label,
                          ...(channel.triggerOrigin ? ["Where triggered"] : []),
                          `Result ${channel.result ? "on" : "off"}`,
                        ].join(" · ")}
                      </li>
                    ))}
                  </ul>
                ) : (
                  "—"
                )}
              </dd>
              <dt className="text-[var(--t3)]">Run as</dt>
              <dd>
                {members.data?.find((member) => member.userId === runAsUserId)?.name ??
                  (loop.action === "follow_up" ? "Owning task" : "—")}
              </dd>
              {result.renderedIntent?.message ? (
                <>
                  <dt className="text-[var(--t3)]">Message</dt>
                  <dd className="whitespace-pre-wrap">{result.renderedIntent.message.text}</dd>
                </>
              ) : null}
            </dl>
            {result.pending.includes("permission_witness") ? (
              <p role="status" className="mt-4 text-12 text-attention">
                Provider permission still needs to be verified before delivery.
              </p>
            ) : null}
            {result.winningLoopId && result.winningLoopId !== loop.id ? (
              <p className="mt-3 text-12 text-attention">A higher-priority loop wins this event.</p>
            ) : null}
          </div>
        </section>
      ) : null}
    </div>
  );
}

export function LoopEventsView({
  projectId,
  loop,
  onBack,
}: {
  projectId: string;
  loop?: SettingsLoop;
  /** Where Back leaves the events view; reapplied when Test match returns here. */
  onBack?: () => void;
}) {
  const subview = useSettingsSubview();
  const [decision, setDecision] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [confirmation, setConfirmation] = useState<{
    operation: OutboundOperation;
    action: "resend" | "dismiss";
  } | null>(null);
  const [refusal, setRefusal] = useState<RepairRefusal | null>(null);
  const confirmHost = useRef<HTMLDivElement>(null);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const capabilities = trpc.directory.integrationCapabilities.useQuery({ projectId });
  const catalog = trpc.loop.triggerCatalog.useQuery({ projectId, loopId: loop?.id });
  const canManage = capabilities.data?.canManage === true;
  const now = useNow(60000);
  const deliveries = trpc.loop.listEvents.useInfiniteQuery(
    { loopId: loop?.id ?? "" },
    {
      enabled: Boolean(loop),
      getNextPageParam: (page) => page.cursor ?? undefined,
      refetchInterval: 10000,
    },
  );
  const projectDeliveries = trpc.loop.listProjectForgeEvents.useInfiniteQuery(
    { projectId },
    {
      enabled: !loop,
      getNextPageParam: (page) => page.cursor ?? undefined,
      refetchInterval: 10000,
    },
  );
  const feed = loop ? deliveries : projectDeliveries;
  const outbox = trpc.integrationOutbox.listForLoop.useInfiniteQuery(
    { loopId: loop?.id ?? "", limit: 100 },
    {
      enabled: Boolean(loop),
      getNextPageParam: (page) => {
        const last = page[page.length - 1];
        return page.length === 100 && last ? { createdAt: last.createdAt, id: last.id } : undefined;
      },
      refetchInterval: 10000,
    },
  );
  const events = feed.data?.pages.flatMap((page) => page.events) ?? [];
  const operations = outbox.data?.pages.flat() ?? [];
  const attributed = attributeLoopOperations(events, operations);
  const selected = events.find((event) => event.id === selectedId);
  const selectedOps = selected ? (attributed.get(selected.id) ?? []) : [];
  const retry = trpc.integrationOutbox.retry.useMutation();
  const check = trpc.integrationOutbox.checkIfSent.useMutation();
  const resend = trpc.integrationOutbox.resend.useMutation();
  const dismiss = trpc.integrationOutbox.dismiss.useMutation();
  async function repair(
    operation: OutboundOperation,
    action: LoopRepairAction,
    surface: RepairSurface,
    host: HTMLDivElement | null,
  ) {
    if (pendingId !== null || !loopRepairActions(operation, canManage).includes(action)) return;
    setPendingId(operation.id);
    setRefusal(null);
    try {
      if (action === "retry") await retry.mutateAsync({ opId: operation.id });
      if (action === "checkIfSent") await check.mutateAsync({ opId: operation.id });
      if (action === "resend") await resend.mutateAsync({ opId: operation.id });
      if (action === "dismiss") await dismiss.mutateAsync({ opId: operation.id });
      await outbox.refetch();
      setConfirmation(null);
    } catch (error) {
      const message = errorText(error, "Repair failed");
      if (
        actionSurfaceIsVisible(host) &&
        (surface.kind === "confirm" ||
          (host?.dataset.repairOperation === operation.id &&
            host.dataset.repairActions?.split(" ").includes(action)))
      ) {
        setRefusal({ surface, operationId: operation.id, action, message });
      } else toast.error(message);
    } finally {
      setPendingId(null);
    }
  }
  function requestRepair(
    operation: OutboundOperation,
    action: LoopRepairAction,
    surface: RepairSurface,
    host: HTMLDivElement | null,
  ) {
    if (action === "resend" || action === "dismiss") {
      setRefusal(null);
      setConfirmation({ operation, action });
    } else void repair(operation, action, surface, host);
  }
  async function loadMore() {
    await Promise.all([
      feed.hasNextPage ? feed.fetchNextPage() : undefined,
      outbox.hasNextPage ? outbox.fetchNextPage() : undefined,
    ]);
  }
  const visible = events.filter((event) => !decision || event.decision === decision);
  function eventLabel(event: LoopEvent) {
    const provider = catalog.data?.providers.find(
      (provider) => provider.id === event.inbox.provider,
    );
    return `${provider?.label ?? "Unknown provider"} · ${loopEventTypeLabel(provider, event.inbox.type)}`;
  }
  return (
    <div className="flex flex-col gap-4" data-testid="loop-events-view">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <select
            aria-label="Event decision"
            className="field w-auto"
            value={decision}
            onChange={(event) => {
              setDecision(event.target.value);
            }}
          >
            <option value="">All decisions</option>
            {DECISIONS.map((decision) => (
              <option key={decision} value={decision}>
                {loopDecisionLabel(decision)}
              </option>
            ))}
          </select>
        </div>
        {loop ? (
          <Button
            type="button"
            variant="outline"
            className="border-[var(--line)]"
            size="sm"
            data-testid="loop-open-test-match"
            onClick={() => {
              const openEvents = () =>
                subview?.open({
                  title: `${loop.name} · Events`,
                  subtitle: "Every event routed to this loop · retained 30 days",
                  onBack,
                  content: <LoopEventsView projectId={projectId} loop={loop} onBack={onBack} />,
                });
              subview?.open({
                title: `${loop.name} · Test match`,
                subtitle: "Dry run against this loop — creates nothing, sends nothing.",
                onBack: openEvents,
                content: <TestMatchView projectId={projectId} loop={loop} />,
              });
            }}
          >
            Test match
          </Button>
        ) : null}
      </div>
      {outbox.error ? (
        <p role="alert" className="text-13 text-destructive">
          Delivery states could not be loaded: {outbox.error.message}
        </p>
      ) : null}
      {feed.isPending ? (
        <SettingsLoading />
      ) : feed.error ? (
        <p role="alert">{feed.error.message}</p>
      ) : (
        <SettingsTable
          className={LOOP_CARD_TABLE}
          columns={[
            { key: "when", label: "When", className: "w-20" },
            { key: "event", label: "Event" },
            { key: "decision", label: "Decision", className: "w-32" },
            { key: "reason", label: "Reason", className: "w-[25%]" },
            { key: "task", label: "Task", className: "w-14" },
            { key: "delivery", label: "Delivery", className: "w-[23%]" },
          ]}
        >
          {visible.map((event) => (
            <TableRow
              key={event.id}
              data-testid={`loop-event-${event.id}`}
              {...rowActivation(() => {
                setSelectedId(event.id);
              })}
              className="cursor-pointer"
            >
              <TableCell className="whitespace-nowrap text-12 text-[var(--t3)] @max-[51rem]/settings:order-2">
                <time
                  title={event.admittedAt.toLocaleString()}
                  dateTime={event.admittedAt.toISOString()}
                >
                  {formatRelativeAgo(event.admittedAt, now)}
                </time>
              </TableCell>
              <TableCell className="whitespace-normal break-words text-12 @max-[51rem]/settings:order-1 @max-[51rem]/settings:col-span-2">
                <span data-testid="loop-event-label" className="block">
                  {eventLabel(event)}
                </span>
              </TableCell>
              <TableCell className="@max-[51rem]/settings:order-3">
                <DecisionBadge decision={event.decision} />
              </TableCell>
              <TableCell className="@max-[51rem]/settings:col-span-2 @max-[51rem]/settings:order-4 whitespace-normal break-words text-12 text-[var(--t3)]">
                {loopReasonLabel(event.reason, {
                  provider: event.inbox.provider,
                  decision: event.decision,
                })}
              </TableCell>
              <TableCell className="@max-[51rem]/settings:order-5">
                <span className="text-12 text-[var(--t3)] @min-[51rem]/settings:hidden">Task </span>
                {event.taskId ? (
                  <LoopTaskLink
                    projectId={event.destinationProjectId ?? projectId}
                    taskId={event.taskId}
                  />
                ) : (
                  "—"
                )}
              </TableCell>
              <TableCell className="@max-[51rem]/settings:col-span-2 @max-[51rem]/settings:order-6 @max-[51rem]/settings:flex @max-[51rem]/settings:items-baseline @max-[51rem]/settings:gap-2">
                <span className="text-12 text-[var(--t3)] @min-[51rem]/settings:hidden">
                  Delivery
                </span>
                {event.refusalNoticeDelivery ? (
                  <LoopRefusalNoticeDelivery delivery={event.refusalNoticeDelivery} />
                ) : loop && outbox.isPending ? (
                  "…"
                ) : (
                  <LoopDeliveryState
                    operations={attributed.get(event.id) ?? []}
                    canManage={canManage}
                    pending={pendingId !== null}
                    onAction={(operation, action, host) => {
                      requestRepair(operation, action, { kind: "table", eventId: event.id }, host);
                    }}
                    refusal={
                      refusal?.surface.kind === "table" && refusal.surface.eventId === event.id
                        ? refusal
                        : null
                    }
                  />
                )}
              </TableCell>
            </TableRow>
          ))}
          {!visible.length ? (
            <TableRow>
              <TableCell colSpan={6} className="text-13 text-[var(--t3)]">
                {events.length
                  ? "No matching events in loaded range."
                  : loop
                    ? "No events yet. Send an event to this loop to see it here. Test match is a preview only."
                    : "No forge events yet. Events are retained for 30 days."}
              </TableCell>
            </TableRow>
          ) : null}
        </SettingsTable>
      )}
      {feed.hasNextPage || outbox.hasNextPage ? (
        <button
          type="button"
          className="btn btn-ghost self-start"
          data-testid="loop-events-load-more"
          disabled={feed.isFetchingNextPage || outbox.isFetchingNextPage}
          onClick={() => {
            void loadMore();
          }}
        >
          Load more
        </button>
      ) : null}
      <p className="text-12 text-[var(--t3)]">
        Select an event to inspect its normalized payload, rendered content and outbound delivery
        operations.
      </p>
      <Sheet
        open={selected !== undefined}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedId(null);
            setRefusal((current) => (current?.surface.kind === "sheet" ? null : current));
          }
        }}
      >
        <SheetContent
          className="w-full overflow-y-auto sm:max-w-xl"
          data-testid="loop-delivery-drawer"
        >
          <SheetHeader>
            <SheetTitle>Event details</SheetTitle>
            <SheetDescription>
              {selected ? eventLabel(selected) : "Normalized event and outbound operations"}
            </SheetDescription>
          </SheetHeader>
          {selected ? (
            <div className="flex flex-col gap-5 px-4 pb-6">
              <div className="flex items-center gap-3">
                <DecisionBadge decision={selected.decision} />
                {selected.taskId ? (
                  <LoopTaskLink
                    projectId={selected.destinationProjectId ?? projectId}
                    taskId={selected.taskId}
                  />
                ) : null}
              </div>
              <p className="text-13">
                {loopReasonLabel(selected.reason, {
                  provider: selected.inbox.provider,
                  decision: selected.decision,
                })}
              </p>
              <>
                <LoopRoutingStatus
                  phase={selected.decisionState?.phase}
                  trace={selected.routingTrace}
                  provider={selected.inbox.provider}
                />
                <SettingsSection title="Normalized event">
                  <JsonBlock value={selected.inbox} />
                </SettingsSection>
                <SettingsSection title="Rendered intent">
                  <JsonBlock value={selected.renderedIntent} />
                </SettingsSection>
                {selected.refusalNoticeDelivery ? (
                  <SettingsSection title="Refusal notice delivery">
                    <LoopRefusalNoticeDelivery delivery={selected.refusalNoticeDelivery} />
                  </SettingsSection>
                ) : null}
                <SettingsSection title="Outbound operations">
                  {selectedOps.length ? (
                    selectedOps.map((operation) => (
                      <div
                        key={operation.id}
                        className="mb-3 rounded-md border p-3"
                        data-testid={`loop-outbox-op-${operation.id}`}
                      >
                        <div className="mb-2 flex justify-between gap-3 text-13">
                          <span>
                            {operation.channelLabel} · {operation.op}
                          </span>
                          <span className="text-12 text-[var(--t3)]">
                            {formatRelativeAgo(operation.createdAt, now)}
                          </span>
                        </div>
                        <LoopDeliveryState
                          operations={[operation]}
                          canManage={canManage}
                          pending={pendingId !== null}
                          onAction={(operation, action, host) => {
                            requestRepair(
                              operation,
                              action,
                              { kind: "sheet", eventId: selected.id },
                              host,
                            );
                          }}
                          refusal={
                            refusal?.surface.kind === "sheet" &&
                            refusal.surface.eventId === selected.id
                              ? refusal
                              : null
                          }
                        />
                        {operation.lastErrorCode ? (
                          <p className="mt-2 font-mono text-11 text-destructive">
                            {loopWebhookErrorLabel(operation.lastErrorCode)}
                          </p>
                        ) : null}
                        {operation.reconcileLastErrorCode ? (
                          <p className="mt-1 font-mono text-11 text-[var(--t3)]">
                            Check: {loopWebhookErrorLabel(operation.reconcileLastErrorCode)}
                          </p>
                        ) : null}
                      </div>
                    ))
                  ) : (
                    <p className="shead-desc">No outbound operations in the loaded range.</p>
                  )}
                </SettingsSection>
              </>
            </div>
          ) : null}
        </SheetContent>
      </Sheet>
      <AlertDialog
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (open || pendingId !== null) return;
          setConfirmation(null);
          setRefusal(null);
        }}
      >
        <AlertDialogContent ref={confirmHost}>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {confirmation?.action === "resend" ? "Resend delivery?" : "Dismiss delivery?"}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {confirmation?.action === "resend"
                ? "This may post a duplicate; receivers dedupe by the same Idempotency-Key."
                : "Dismiss this operation without sending it. Its delivery state remains available for inspection."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {refusal?.surface.kind === "confirm" &&
          refusal.operationId === confirmation?.operation.id &&
          refusal.action === confirmation.action ? (
            <p
              role="alert"
              className="text-13 text-destructive"
              data-testid="loop-repair-confirm-error"
            >
              {refusal.message}
            </p>
          ) : null}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={pendingId !== null}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={pendingId !== null}
              data-testid="loop-repair-confirm"
              onClick={(event) => {
                event.preventDefault();
                if (confirmation)
                  void repair(
                    confirmation.operation,
                    confirmation.action,
                    { kind: "confirm" },
                    confirmHost.current,
                  );
              }}
            >
              {pendingId ? "Working…" : confirmation?.action === "resend" ? "Resend" : "Dismiss"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
