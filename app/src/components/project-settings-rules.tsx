"use client";

import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { errorText } from "@/lib/error-text";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useSettingSource } from "@/hooks/use-setting-source";
import { getQueryKey } from "@trpc/react-query";
import { TRPCClientError } from "@trpc/client";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Trash2 } from "lucide-react";

import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { SyntheticEvent } from "react";
import type { inferRouterOutputs } from "@trpc/server";
import { GripVertical } from "lucide-react";
import { toast } from "sonner";

import { trpc } from "@/components/providers";
import { ModelMatchDescription } from "@/components/model-match-description";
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
import { Checkbox } from "@/components/ui/checkbox";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { InlineEdit } from "@/components/ui/inline-edit";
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
import { Switch } from "@/components/ui/switch";
import { TableCell, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { useDndReorder } from "@/hooks/use-dnd-reorder";
import {
  AGENT_RULE_CONTENT_MAX,
  AGENT_RULE_NAME_MAX,
  COMMAND_GUARDRAIL_NAME_MAX,
  COMMAND_GUARDRAIL_REASON_MAX,
  COMMAND_PREFIX_TOKEN_LENGTH_MAX,
  COMMAND_PREFIX_TOKEN_MAX,
  MODEL_MATCH_MAX,
} from "@/lib/agent-rules";
import {
  AGENT_AUDIENCES,
  AGENT_AUDIENCE_ALL,
  AGENT_AUDIENCE_BITS,
  POLL_GUARDRAIL_LIMITS,
  audienceNamesFromMask,
  type AgentAudience,
} from "@/lib/guardrails";
import { AsyncWriteQueue, type AsyncWriteResult } from "@/lib/async-write-queue";
import type { AsyncValueSource } from "@/lib/async-value-core";
import { parseNumericSetting } from "@/lib/settings-numeric-value";
import { cn } from "@/lib/utils";
import type { AppRouter } from "@/server/trpc/router";

type RouterOutput = inferRouterOutputs<AppRouter>;
type PromptRule = RouterOutput["rules"]["listPromptRules"][number];
type CommandDenial = RouterOutput["rules"]["listCommandDenials"][number];
type PollSettings = RouterOutput["rules"]["getPollSettings"];
const EMPTY_PROMPT_RULES: PromptRule[] = [];
const EMPTY_COMMAND_DENIALS: CommandDenial[] = [];

/** Trigger labels for the poll-guardrail mode; must match the SelectItem text. */
const POLL_MODE_LABELS: Record<string, string> = {
  off: "Off",
  nudge: "Nudge",
  nudge_then_interrupt: "Nudge, then interrupt",
};

const RULE_COLUMNS = [
  { key: "name", label: "Name", className: "w-full" },
  { key: "audiences", label: "Audience" },
  { key: "model", label: "Model" },
  { key: "enabled", label: "Enabled" },
];

const AUDIENCE_LABELS: Record<AgentAudience, string> = {
  manager: "Manager",
  coordinator: "Coordinator",
  worker: "Worker",
  validator: "Validator",
  goalie: "Goalie",
  collab: "Collab",
};

function AudienceSelector({
  value,
  onChange,
  allowEmpty = false,
  idPrefix,
  asyncState,
}: {
  value: number;
  onChange: (value: number) => void;
  allowEmpty?: boolean;
  idPrefix: string;
  asyncState?: string;
}) {
  return (
    <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
      {AGENT_AUDIENCES.map((audience) => {
        const bit = AGENT_AUDIENCE_BITS[audience];
        const checked = (value & bit) !== 0;
        const id = `${idPrefix}-${audience}`;
        return (
          <label
            key={audience}
            htmlFor={id}
            className="flex cursor-pointer items-center gap-2 text-13"
          >
            <Checkbox
              data-async={asyncState}
              id={id}
              checked={checked}
              onCheckedChange={(next) => {
                const nextMask = next ? value | bit : value & ~bit;
                if (nextMask !== 0 || allowEmpty) onChange(nextMask);
              }}
            />
            {AUDIENCE_LABELS[audience]}
          </label>
        );
      })}
    </div>
  );
}

function audienceSummary(mask: number): string {
  if (mask === AGENT_AUDIENCE_ALL) return "All";
  return audienceNamesFromMask(mask)
    .map((name) => AUDIENCE_LABELS[name])
    .join(", ");
}

function PromptRuleForm({
  projectId,
  rule,
  onDone,
  onCancel,
  onDelete,
}: {
  projectId: string;
  rule: PromptRule | null;
  onDone: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const utils = trpc.useUtils();
  const [savedId, setSavedId] = useState(rule?.id);
  const [name, setName] = useState(rule?.name ?? "");
  const [content, setContent] = useState(rule?.content ?? "");
  const [modelMatch, setModelMatch] = useState(rule?.modelMatch ?? "");
  const [audienceMask, setAudienceMask] = useState(rule?.audienceMask ?? AGENT_AUDIENCE_ALL);
  const submission = useEditorSubmission(`PromptRuleForm:${projectId}:${rule?.id ?? "new"}`);
  const create = trpc.rules.createPromptRule.useMutation();
  const update = trpc.rules.updatePromptRule.useMutation();
  const pending = submission.asyncProps["data-async"] === "saving";

  function submit(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (pending) return;
    const values = { projectId, name, content, modelMatch, audienceMask };
    submission.submit(async () => {
      try {
        if (savedId) await update.mutateAsync({ ...values, id: savedId });
        else {
          const created = await create.mutateAsync(values);
          setSavedId(created.id);
        }
        await utils.rules.listPromptRules.invalidate({ projectId });
        if (submission.matches()) onDone();
      } catch (error) {
        toast.error(errorText(error, "Could not save rule"));
        throw error;
      }
    });
  }

  return (
    <form
      onSubmit={submit}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="prompt-rule-form"
    >
      <SettingsRow label="Name" htmlFor="prompt-rule-name">
        <InlineEdit
          id="prompt-rule-name"
          value={name}
          onChange={(next) => {
            setName(next.slice(0, AGENT_RULE_NAME_MAX));
          }}
          {...submission.asyncProps}
          placeholder="e.g. Review carefully"
          ariaLabel="Name"
        />
      </SettingsRow>
      <SettingsRow
        label="Model contains"
        htmlFor="prompt-rule-model"
        description={<ModelMatchDescription projectId={projectId} value={modelMatch} />}
      >
        <InlineEdit
          id="prompt-rule-model"
          value={modelMatch}
          onChange={(next) => {
            setModelMatch(next.slice(0, MODEL_MATCH_MAX));
          }}
          {...submission.asyncProps}
          placeholder="All models"
          ariaLabel="Model contains"
        />
      </SettingsRow>
      <SettingsField label="Audience">
        <AudienceSelector
          idPrefix="prompt-rule-audience"
          value={audienceMask}
          asyncState={submission.asyncProps["data-async"]}
          onChange={(next) => {
            submission.changed();
            setAudienceMask(next);
          }}
        />
      </SettingsField>
      <SettingsField label="Prompt rule" htmlFor="prompt-rule-content">
        <Textarea
          id="prompt-rule-content"
          value={content}
          onChange={(event) => {
            setContent(event.target.value);
          }}
          maxLength={AGENT_RULE_CONTENT_MAX}
          rows={8}
          {...submission.asyncProps}
          placeholder="Instruction added to matching agents' prompts"
        />
      </SettingsField>
      <SettingsFormActions
        submitLabel={savedId ? "Save" : "Create"}
        submitTestId="prompt-rule-submit"
        pending={pending}
        disabled={!name.trim() || !content.trim() || audienceMask === 0}
        onCancel={onCancel}
      >
        {onDelete ? (
          <button
            type="button"
            className="btn btn-danger"
            data-testid="prompt-rule-delete"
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

function CommandDenialForm({
  projectId,
  denial,
  onDone,
  onCancel,
  onDelete,
}: {
  projectId: string;
  denial: CommandDenial | null;
  onDone: () => void;
  onCancel: () => void;
  onDelete?: () => void;
}) {
  const utils = trpc.useUtils();
  const [savedId, setSavedId] = useState(denial?.id);
  const [name, setName] = useState(denial?.name ?? "");
  const [prefix, setPrefix] = useState(denial?.commandPrefix.join(" ") ?? "");
  const [reason, setReason] = useState(denial?.reason ?? "");
  const [modelMatch, setModelMatch] = useState(denial?.modelMatch ?? "");
  const [audienceMask, setAudienceMask] = useState(denial?.audienceMask ?? AGENT_AUDIENCE_ALL);
  const submission = useEditorSubmission(`CommandDenialForm:${projectId}:${denial?.id ?? "new"}`);
  const create = trpc.rules.createCommandDenial.useMutation();
  const update = trpc.rules.updateCommandDenial.useMutation();
  const pending = submission.asyncProps["data-async"] === "saving";

  function submit(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (pending) return;
    const commandPrefix = prefix.trim().split(/\s+/).filter(Boolean);
    const values = { projectId, name, reason, commandPrefix, modelMatch, audienceMask };
    submission.submit(async () => {
      try {
        if (savedId) await update.mutateAsync({ ...values, id: savedId });
        else {
          const created = await create.mutateAsync(values);
          if (created) setSavedId(created.id);
        }
        await utils.rules.listCommandDenials.invalidate({ projectId });
        if (submission.matches()) onDone();
      } catch (error) {
        toast.error(errorText(error, "Could not save rule"));
        throw error;
      }
    });
  }

  const prefixTokens = prefix.trim() ? prefix.trim().split(/\s+/) : [];
  const prefixValid =
    prefixTokens.length >= 1 &&
    prefixTokens.length <= COMMAND_PREFIX_TOKEN_MAX &&
    prefixTokens.every(
      (token) =>
        token.length <= COMMAND_PREFIX_TOKEN_LENGTH_MAX && /^[A-Za-z0-9_./:@%+=,-]+$/.test(token),
    );

  return (
    <form
      onSubmit={submit}
      onInputCapture={submission.changed}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="command-denial-form"
    >
      <SettingsRow label="Name" htmlFor="command-denial-name">
        <InlineEdit
          id="command-denial-name"
          value={name}
          onChange={(next) => {
            setName(next.slice(0, COMMAND_GUARDRAIL_NAME_MAX));
          }}
          {...submission.asyncProps}
          placeholder="e.g. No force push"
          ariaLabel="Name"
        />
      </SettingsRow>
      <SettingsRow
        label="Command prefix"
        htmlFor="command-denial-prefix"
        description="Space-separated argv tokens. Quoted shell syntax is not used."
      >
        <InlineEdit
          id="command-denial-prefix"
          value={prefix}
          onChange={setPrefix}
          {...submission.asyncProps}
          placeholder="git push --force"
          ariaLabel="Command prefix"
          className="font-mono"
        />
      </SettingsRow>
      <SettingsRow
        label="Model contains"
        htmlFor="command-denial-model"
        description={<ModelMatchDescription projectId={projectId} value={modelMatch} />}
      >
        <InlineEdit
          id="command-denial-model"
          value={modelMatch}
          onChange={(next) => {
            setModelMatch(next.slice(0, MODEL_MATCH_MAX));
          }}
          {...submission.asyncProps}
          placeholder="All models"
          ariaLabel="Model contains"
        />
      </SettingsRow>
      <SettingsField label="Audience">
        <AudienceSelector
          idPrefix="command-denial-audience"
          value={audienceMask}
          asyncState={submission.asyncProps["data-async"]}
          onChange={(next) => {
            submission.changed();
            setAudienceMask(next);
          }}
        />
      </SettingsField>
      <SettingsField label="Reason" htmlFor="command-denial-reason">
        <Textarea
          id="command-denial-reason"
          value={reason}
          onChange={(event) => {
            setReason(event.target.value);
          }}
          maxLength={COMMAND_GUARDRAIL_REASON_MAX}
          rows={3}
          {...submission.asyncProps}
          placeholder="Why this command is denied"
        />
      </SettingsField>
      <SettingsFormActions
        submitLabel={savedId ? "Save" : "Create"}
        submitTestId="command-denial-submit"
        pending={pending}
        disabled={!name.trim() || !reason.trim() || !prefixValid || audienceMask === 0}
        onCancel={onCancel}
      >
        {onDelete ? (
          <button
            type="button"
            className="btn btn-danger"
            data-testid="command-denial-delete"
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

type PollNumericField = keyof typeof POLL_GUARDRAIL_LIMITS;
type PollDiscreteEdit =
  | { field: "mode"; value: PollSettings["mode"] }
  | { field: "audience"; audience: AgentAudience; value: boolean };
type PollEdit = PollDiscreteEdit | { field: PollNumericField; value: number };

function applyPollEdit(baseline: PollSettings, edit: PollEdit): PollSettings {
  if (edit.field === "audience") {
    const bit = AGENT_AUDIENCE_BITS[edit.audience];
    return {
      ...baseline,
      audienceMask: edit.value ? baseline.audienceMask | bit : baseline.audienceMask & ~bit,
    };
  }
  return { ...baseline, [edit.field]: edit.value };
}

function parsePollNumeric(field: PollNumericField, raw: string): number {
  const value = parseNumericSetting(raw);
  if (field !== "windowMs") return value;
  const milliseconds = Math.round(value * 1_000);
  return value === milliseconds / 1_000 ? milliseconds : NaN;
}

function pollNumericText(field: PollNumericField, settings: PollSettings): string {
  return String(field === "windowMs" ? settings.windowMs / 1_000 : settings[field]);
}

function validatePollEdit(baseline: PollSettings, edit: PollEdit): string | null {
  const next = applyPollEdit(baseline, edit);
  if (edit.field === "mode" || edit.field === "audience") {
    return next.mode !== "off" && next.audienceMask === 0
      ? "Select at least one audience unless polling protection is off."
      : null;
  }
  const { min, max } = POLL_GUARDRAIL_LIMITS[edit.field];
  if (!Number.isInteger(edit.value) || edit.value < min || edit.value > max) {
    return edit.field === "windowMs"
      ? `Enter ${String(min / 1_000)}–${String(max / 1_000)} seconds, in whole milliseconds.`
      : `Enter a whole number from ${String(min)} to ${String(max)}.`;
  }
  if (
    (edit.field === "nudgeThreshold" || edit.field === "interruptThreshold") &&
    next.interruptThreshold < next.nudgeThreshold + 1
  ) {
    return edit.field === "nudgeThreshold"
      ? "Nudge threshold must be less than interrupt threshold."
      : "Interrupt threshold must be greater than nudge threshold.";
  }
  if (
    (edit.field === "windowMs" || edit.field === "interruptDelayMs") &&
    next.interruptDelayMs >= next.windowMs
  ) {
    return edit.field === "windowMs"
      ? "Window must be longer than the interrupt delay."
      : "Interrupt delay must be shorter than the polling window.";
  }
  return null;
}

class PollEditValidationError extends Error {}

const POLL_NUMERIC_ROWS = [
  {
    field: "windowMs",
    id: "poll-window",
    label: "Window",
    description: "Longest quiet gap between two poll calls before the run resets.",
    unit: "seconds",
  },
  {
    field: "nudgeThreshold",
    id: "poll-nudge",
    label: "Nudge after",
    description: "Consecutive polls before returning a corrective nudge.",
    unit: null,
  },
  {
    field: "interruptThreshold",
    id: "poll-interrupt",
    label: "Interrupt after",
    description: "Must be at least one poll after the nudge.",
    unit: null,
  },
  {
    field: "interruptDelayMs",
    id: "poll-delay",
    label: "Interrupt delay",
    description: "Grace period after the interrupt threshold is reached.",
    unit: "ms",
  },
] as const;

function PollAudienceCheckbox({
  audience,
  value,
  queue,
  source,
  confirm,
  write,
  submit,
  invalid,
}: {
  audience: AgentAudience;
  value: boolean;
  queue: AsyncWriteQueue;
  source: AsyncValueSource<boolean>;
  confirm: () => Promise<void>;
  write: (edit: PollEdit) => Promise<void>;
  submit: (edit: PollDiscreteEdit, write: () => Promise<AsyncWriteResult>) => void;
  invalid: boolean;
}) {
  const control = useAsyncControl({
    key: `audience:${audience}`,
    value,
    queue,
    source,
    confirm,
    commit: (next) => write({ field: "audience", audience, value: next }),
  });
  const id = `poll-audience-${audience}`;
  return (
    <label htmlFor={id} className="flex cursor-pointer items-center gap-2 text-13">
      <Checkbox
        id={id}
        {...control.asyncProps}
        checked={control.value}
        aria-invalid={invalid || undefined}
        aria-describedby={invalid ? "poll-audience-error" : undefined}
        onCheckedChange={(next) => {
          submit({ field: "audience", audience, value: next }, () => control.set(next));
        }}
      />
      {AUDIENCE_LABELS[audience]}
    </label>
  );
}

function newerPollSettings(
  current: PollSettings,
  candidate: PollSettings | undefined,
): PollSettings {
  return candidate && candidate.revision > current.revision ? candidate : current;
}

function PollSettingsForm({ projectId, settings }: { projectId: string; settings: PollSettings }) {
  const utils = trpc.useUtils();
  const input = { projectId };
  const [queue] = useState(() => new AsyncWriteQueue());
  const [known, setKnown] = useState(settings);
  const latest = useRef(settings);
  const [discreteError, setDiscreteError] = useState<{
    edit: PollDiscreteEdit;
    message: string;
  } | null>(null);
  const discreteGeneration = useRef(0);
  const update = trpc.rules.updatePollSettings.useMutation();

  // Keep a renderable, monotonic snapshot alongside the dispatch baseline.
  // A late refetch cannot replace an observed or acknowledged revision.
  function readBaseline(): PollSettings {
    return newerPollSettings(
      newerPollSettings(known, settings),
      utils.rules.getPollSettings.getData(input),
    );
  }
  const baseline = readBaseline();
  if (baseline !== known) setKnown(baseline);
  useLayoutEffect(() => {
    latest.current = newerPollSettings(latest.current, baseline);
  }, [baseline]);

  // Queued callbacks can outlive the render that enqueued them.
  function readWriteBaseline(): PollSettings {
    latest.current = newerPollSettings(latest.current, readBaseline());
    return latest.current;
  }

  const settingSource = useSettingSource(
    getQueryKey(trpc.rules.getPollSettings, input, "query"),
    readBaseline,
  );
  function fieldSource<T>(select: (settings: PollSettings) => T) {
    return {
      confirm: settingSource.confirm,
      source: { ...settingSource.source, read: () => select(readBaseline()) },
    };
  }

  async function write(edit: PollEdit): Promise<void> {
    async function attempt(): Promise<void> {
      const baseline = readWriteBaseline();
      const error = validatePollEdit(baseline, edit);
      if (error) throw new PollEditValidationError(error);
      const { mode, audienceMask, windowMs, nudgeThreshold, interruptThreshold, interruptDelayMs } =
        applyPollEdit(baseline, edit);
      const saved = await update.mutateAsync({
        projectId,
        expectedRevision: baseline.revision,
        mode,
        audienceMask,
        windowMs,
        nudgeThreshold,
        interruptThreshold,
        interruptDelayMs,
      });
      const acknowledged = newerPollSettings(readWriteBaseline(), saved);
      latest.current = acknowledged;
      setKnown((previous) => newerPollSettings(previous, acknowledged));
      utils.rules.getPollSettings.setData(input, acknowledged);
    }
    try {
      await attempt();
    } catch (error) {
      if (
        !(error instanceof TRPCClientError) ||
        (error as TRPCClientError<AppRouter>).data?.code !== "CONFLICT"
      )
        throw error;
      await settingSource.confirm();
      await attempt();
    }
  }

  function submitDiscrete(edit: PollDiscreteEdit, submit: () => Promise<AsyncWriteResult>): void {
    const generation = ++discreteGeneration.current;
    setDiscreteError(null);
    // Pending writes may make this edit valid before it reaches the head of
    // the lane. Validate against the dispatch baseline in that case.
    const message = queue.hasWork() ? null : validatePollEdit(readWriteBaseline(), edit);
    if (message) {
      setDiscreteError({ edit, message });
      return;
    }
    void submit().then((result) => {
      if (
        generation === discreteGeneration.current &&
        !result.ok &&
        result.error instanceof PollEditValidationError
      )
        setDiscreteError({ edit, message: result.error.message });
    });
  }

  const mode = useAsyncControl({
    key: "mode",
    value: baseline.mode,
    queue,
    ...fieldSource((row) => row.mode),
    commit: (value) => write({ field: "mode", value }),
  });
  const modeError = discreteError?.edit.field === "mode" ? discreteError.message : null;
  const audienceError = discreteError?.edit.field === "audience" ? discreteError : null;

  return (
    <div data-testid="poll-settings-form">
      <SettingsRow
        label="Mode"
        description="Nudge repetitive polling, or nudge and then interrupt it."
      >
        <div className="flex w-52 max-w-full flex-col gap-1">
          <Select
            value={mode.value}
            onValueChange={(value) => {
              if (value === "off" || value === "nudge" || value === "nudge_then_interrupt")
                submitDiscrete({ field: "mode", value }, () => mode.set(value));
            }}
          >
            <SelectTrigger
              {...mode.asyncProps}
              aria-label="Polling protection mode"
              aria-invalid={!!modeError || undefined}
              aria-describedby={modeError ? "poll-mode-error" : undefined}
              className="w-full"
            >
              {/* Base UI renders the raw value without a function child. */}
              <SelectValue>{(v: string | null) => POLL_MODE_LABELS[v ?? "off"] ?? v}</SelectValue>
            </SelectTrigger>
            <SelectContent align="end">
              <SelectItem value="off">Off</SelectItem>
              <SelectItem value="nudge">Nudge</SelectItem>
              <SelectItem value="nudge_then_interrupt">Nudge, then interrupt</SelectItem>
            </SelectContent>
          </Select>
          {modeError && (
            <p id="poll-mode-error" role="alert" className="text-xs text-destructive">
              {modeError}
            </p>
          )}
        </div>
      </SettingsRow>
      <div className="py-2">
        <div className="mb-3 text-14 font-medium text-[var(--t1)]">Audience</div>
        <div className="grid grid-cols-2 gap-x-6 gap-y-3 sm:grid-cols-3">
          {AGENT_AUDIENCES.map((audience) => {
            const checked = (row: PollSettings) =>
              (row.audienceMask & AGENT_AUDIENCE_BITS[audience]) !== 0;
            return (
              <PollAudienceCheckbox
                key={audience}
                audience={audience}
                value={checked(baseline)}
                queue={queue}
                {...fieldSource(checked)}
                write={write}
                submit={submitDiscrete}
                invalid={
                  audienceError?.edit.field === "audience" &&
                  audienceError.edit.audience === audience
                }
              />
            );
          })}
        </div>
        {audienceError && (
          <p id="poll-audience-error" role="alert" className="mt-1 text-xs text-destructive">
            {audienceError.message}
          </p>
        )}
      </div>
      {POLL_NUMERIC_ROWS.map(({ field, id, label, description, unit }) => (
        <SettingsRow key={field} label={label} description={description} htmlFor={id}>
          <div className="flex items-center gap-2">
            <InlineEdit
              id={id}
              value={pollNumericText(field, baseline)}
              {...fieldSource((row) => pollNumericText(field, row))}
              queue={queue}
              inputMode={field === "windowMs" ? "decimal" : "numeric"}
              placeholder={pollNumericText(field, baseline)}
              className="w-40"
              validate={(raw) =>
                validatePollEdit(readBaseline(), { field, value: parsePollNumeric(field, raw) })
              }
              save={(raw) => write({ field, value: parsePollNumeric(field, raw) })}
            />
            {unit && <span className="text-13 text-[var(--t3)]">{unit}</span>}
          </div>
        </SettingsRow>
      ))}
    </div>
  );
}

export function ProjectSettingsRuleSections({
  projectId,
  variant,
}: {
  projectId: string;
  variant: "models" | "behavior";
}) {
  const subview = useSettingsSubview();
  const utils = trpc.useUtils();
  const promptQuery = trpc.rules.listPromptRules.useQuery({ projectId });
  const denialQuery = trpc.rules.listCommandDenials.useQuery({ projectId });
  const pollQuery = trpc.rules.getPollSettings.useQuery({ projectId });
  const [deleteTarget, setDeleteTarget] = useState<{
    kind: "prompt" | "command";
    id: string;
    name: string;
  } | null>(null);

  const invalidatePrompt = async (): Promise<void> => {
    await utils.rules.listPromptRules.invalidate({ projectId });
  };
  const invalidateDenials = async (): Promise<void> => {
    await utils.rules.listCommandDenials.invalidate({ projectId });
  };
  const reorderPrompt = trpc.rules.reorderPromptRules.useMutation({
    onSuccess: invalidatePrompt,
    onError: async (error) => {
      toast.error(error.message);
      await invalidatePrompt();
    },
  });
  const reorderDenials = trpc.rules.reorderCommandDenials.useMutation({
    onSuccess: invalidateDenials,
    onError: async (error) => {
      toast.error(error.message);
      await invalidateDenials();
    },
  });
  // Remove is only reachable from the edit subview, so a successful delete
  // tears that subview down: the thing it was editing no longer exists.
  const deletePrompt = trpc.rules.deletePromptRule.useMutation({
    onSuccess: async () => {
      setDeleteTarget(null);
      subview?.close();
      await invalidatePrompt();
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });
  const deleteDenial = trpc.rules.deleteCommandDenial.useMutation({
    onSuccess: async () => {
      setDeleteTarget(null);
      subview?.close();
      await invalidateDenials();
    },
    onError: (error) => {
      toast.error(error.message);
    },
  });

  const promptRules = promptQuery.data ?? EMPTY_PROMPT_RULES;
  const denials = denialQuery.data ?? EMPTY_COMMAND_DENIALS;
  const promptById = useMemo(
    () => new Map(promptRules.map((rule) => [rule.id, rule])),
    [promptRules],
  );
  const denialById = useMemo(
    () => new Map(denials.map((denial) => [denial.id, denial])),
    [denials],
  );
  const promptDnd = useDndReorder({
    items: promptRules,
    getId: (rule) => rule.id,
    onReorder: (orderedIds) => {
      reorderPrompt.mutate({ projectId, orderedIds });
    },
  });
  const denialDnd = useDndReorder({
    items: denials,
    getId: (denial) => denial.id,
    onReorder: (orderedIds) => {
      reorderDenials.mutate({ projectId, orderedIds });
    },
  });
  const orderedPromptRules = promptDnd.order
    .map((id) => promptById.get(id))
    .filter((rule): rule is PromptRule => rule != null);
  const orderedDenials = denialDnd.order
    .map((id) => denialById.get(id))
    .filter((denial): denial is CommandDenial => denial != null);

  function openPromptForm(rule: PromptRule | null): void {
    subview?.open({
      title: rule ? "Edit prompt rule" : "Add prompt rule",
      content: (
        <PromptRuleForm
          projectId={projectId}
          rule={rule}
          onDone={() => {
            subview.close();
          }}
          onCancel={() => {
            subview.close();
          }}
          onDelete={
            rule
              ? () => {
                  setDeleteTarget({ kind: "prompt", id: rule.id, name: rule.name });
                }
              : undefined
          }
        />
      ),
    });
  }

  function openDenialForm(denial: CommandDenial | null): void {
    subview?.open({
      title: denial ? "Edit command denial" : "Add command denial",
      content: (
        <CommandDenialForm
          projectId={projectId}
          denial={denial}
          onDone={() => {
            subview.close();
          }}
          onCancel={() => {
            subview.close();
          }}
          onDelete={
            denial
              ? () => {
                  setDeleteTarget({ kind: "command", id: denial.id, name: denial.name });
                }
              : undefined
          }
        />
      ),
    });
  }

  const deleting = deletePrompt.isPending || deleteDenial.isPending;
  return (
    <div className="flex flex-col gap-8">
      {variant === "models" ? (
        <SettingsSection
          title="Prompt rules"
          description="Project instructions added to matching agents' prompts. Model filters accept comma-separated, case-insensitive text."
          action={
            <SettingsAddButton
              label="Add rule"
              data-testid="settings-add-prompt-rule"
              onClick={() => {
                openPromptForm(null);
              }}
            />
          }
          data-testid="settings-prompt-rules-section"
        >
          {promptQuery.isLoading ? (
            <SettingsLoading />
          ) : orderedPromptRules.length === 0 ? null : (
            <SettingsTable columns={RULE_COLUMNS} data-testid="prompt-rules-table">
              {orderedPromptRules.map((rule) => (
                <TableRow
                  key={rule.id}
                  // The row IS the edit action; the Enabled
                  // switch is a row control, so `rowActivation` leaves it alone.
                  {...rowActivation(() => {
                    openPromptForm(rule);
                  })}
                  {...promptDnd.getItemProps(rule.id)}
                  className={cn("cursor-pointer", promptDnd.draggingId === rule.id && "opacity-50")}
                  data-testid="prompt-rule-row"
                >
                  <TableCell className="max-w-0">
                    <span className="flex items-center gap-1">
                      <span
                        className="cursor-grab text-[var(--t3)] active:cursor-grabbing"
                        title="Drag to reorder"
                        aria-hidden
                      >
                        <GripVertical className="size-4" />
                      </span>
                      <span className="name truncate">{rule.name}</span>
                    </span>
                  </TableCell>
                  <TableCell title={audienceSummary(rule.audienceMask)}>
                    {audienceSummary(rule.audienceMask)}
                  </TableCell>
                  <TableCell>{rule.modelMatch || "All models"}</TableCell>
                  <TableCell>
                    <PromptEnabledSwitch projectId={projectId} row={rule} />
                  </TableCell>
                </TableRow>
              ))}
            </SettingsTable>
          )}
        </SettingsSection>
      ) : null}

      {variant === "behavior" ? (
        <SettingsSection
          title="Polling loop"
          description="Detect agents that repeatedly poll while waiting and guide them back to useful work."
          data-testid="settings-poll-loop-section"
        >
          {pollQuery.isLoading || !pollQuery.data ? (
            <SettingsLoading />
          ) : (
            <PollSettingsForm key={projectId} projectId={projectId} settings={pollQuery.data} />
          )}
        </SettingsSection>
      ) : null}

      {variant === "behavior" ? (
        <SettingsSection
          title="Command denials"
          description="Portable command prefixes that matching agents may not execute. These policies apply to native command dispatch only."
          action={
            <SettingsAddButton
              label="Add denial"
              data-testid="settings-add-command-denial"
              onClick={() => {
                openDenialForm(null);
              }}
            />
          }
          data-testid="settings-command-denials-section"
        >
          {denialQuery.isLoading ? (
            <SettingsLoading />
          ) : orderedDenials.length === 0 ? null : (
            <SettingsTable columns={RULE_COLUMNS} data-testid="command-denials-table">
              {orderedDenials.map((denial) => (
                <TableRow
                  key={denial.id}
                  {...rowActivation(() => {
                    openDenialForm(denial);
                  })}
                  {...denialDnd.getItemProps(denial.id)}
                  className={cn(
                    "cursor-pointer",
                    denialDnd.draggingId === denial.id && "opacity-50",
                  )}
                  data-testid="command-denial-row"
                >
                  <TableCell className="max-w-0">
                    <span className="flex items-center gap-1">
                      <span
                        className="cursor-grab text-[var(--t3)] active:cursor-grabbing"
                        title="Drag to reorder"
                        aria-hidden
                      >
                        <GripVertical className="size-4" />
                      </span>
                      <span className="min-w-0">
                        <span className="name block truncate">{denial.name}</span>
                        <code className="block truncate text-12 text-[var(--t3)]">
                          {denial.commandPrefix.join(" ")}
                        </code>
                      </span>
                    </span>
                  </TableCell>
                  <TableCell title={audienceSummary(denial.audienceMask)}>
                    {audienceSummary(denial.audienceMask)}
                  </TableCell>
                  <TableCell>{denial.modelMatch || "All models"}</TableCell>
                  <TableCell>
                    <DenialEnabledSwitch projectId={projectId} row={denial} />
                  </TableCell>
                </TableRow>
              ))}
            </SettingsTable>
          )}
        </SettingsSection>
      ) : null}

      <AlertDialog
        open={deleteTarget != null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteTarget(null);
        }}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              Remove {deleteTarget?.kind === "prompt" ? "prompt rule" : "command denial"}?
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget
                ? `“${deleteTarget.name}” will be permanently removed.`
                : "This item will be permanently removed."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleting}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleting}
              onClick={(event) => {
                event.preventDefault();
                if (!deleteTarget) return;
                if (deleteTarget.kind === "prompt")
                  deletePrompt.mutate({ projectId, id: deleteTarget.id });
                else deleteDenial.mutate({ projectId, id: deleteTarget.id });
              }}
            >
              <PendingIcon pending={deleting} icon={Trash2} />
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function PromptEnabledSwitch({ projectId, row }: { projectId: string; row: PromptRule }) {
  const utils = trpc.useUtils();
  const mutation = trpc.rules.togglePromptRule.useMutation();
  const input = { projectId };
  const remote = useAsyncControl({
    key: `prompt:${row.id}:enabled`,
    value: row.enabled,
    commit: (enabled) => mutation.mutateAsync({ ...input, id: row.id, enabled }),
    ...useSettingSource(
      getQueryKey(trpc.rules.listPromptRules, input, "query"),
      () => utils.rules.listPromptRules.getData(input)?.find((rule) => rule.id === row.id)?.enabled,
    ),
  });
  return (
    <Switch
      {...remote.asyncProps}
      checked={remote.value}
      aria-label={`${remote.value ? "Disable" : "Enable"} ${row.name}`}
      onCheckedChange={(value) => {
        void remote.set(value);
      }}
    />
  );
}

function DenialEnabledSwitch({ projectId, row }: { projectId: string; row: CommandDenial }) {
  const utils = trpc.useUtils();
  const mutation = trpc.rules.toggleCommandDenial.useMutation();
  const input = { projectId };
  const remote = useAsyncControl({
    key: `denial:${row.id}:enabled`,
    value: row.enabled,
    commit: (enabled) => mutation.mutateAsync({ ...input, id: row.id, enabled }),
    ...useSettingSource(
      getQueryKey(trpc.rules.listCommandDenials, input, "query"),
      () =>
        utils.rules.listCommandDenials.getData(input)?.find((rule) => rule.id === row.id)?.enabled,
    ),
  });
  return (
    <Switch
      {...remote.asyncProps}
      checked={remote.value}
      aria-label={`${remote.value ? "Disable" : "Enable"} ${row.name}`}
      onCheckedChange={(value) => {
        void remote.set(value);
      }}
    />
  );
}
