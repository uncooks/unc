"use client";

import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { errorText } from "@/lib/error-text";
import { useAsyncControl } from "@/hooks/use-async-control";
import { useSettingSource } from "@/hooks/use-setting-source";
import { getQueryKey } from "@trpc/react-query";
import { PendingIcon } from "@/components/ui/pending-icon";
import { Check, Trash2 } from "lucide-react";

import { useMemo, useRef, useState } from "react";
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
import { Input } from "@/components/ui/input";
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
  audienceNamesFromMask,
  type AgentAudience,
} from "@/lib/guardrails";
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

function PollSettingsForm({ projectId, settings }: { projectId: string; settings: PollSettings }) {
  const utils = trpc.useUtils();
  type Draft = Pick<
    PollSettings,
    | "mode"
    | "audienceMask"
    | "windowMs"
    | "nudgeThreshold"
    | "interruptThreshold"
    | "interruptDelayMs"
  >;
  const [acknowledged, setAcknowledged] = useState<PollSettings>();
  // Keep local field intent separate from the current authoritative values.
  const [draft, setDraft] = useState<Partial<Draft>>({});
  const inFlightDraft = useRef<Partial<Draft> | undefined>(undefined);
  const baseline =
    acknowledged && acknowledged.revision > settings.revision ? acknowledged : settings;
  const {
    mode = baseline.mode,
    audienceMask = baseline.audienceMask,
    windowMs = baseline.windowMs,
    nudgeThreshold = baseline.nudgeThreshold,
    interruptThreshold = baseline.interruptThreshold,
    interruptDelayMs = baseline.interruptDelayMs,
  } = draft;
  const windowSeconds = windowMs / 1_000;
  function edit<K extends keyof Draft>(field: K, value: Draft[K]): void {
    // A revert to the pre-save value is still an edit when that field is
    // about to be overwritten by our in-flight save.
    const submitted = inFlightDraft.current?.[field] !== undefined;
    setDraft((previous) => ({
      ...previous,
      [field]: !submitted && value === baseline[field] ? undefined : value,
    }));
  }
  const submission = useEditorSubmission(`poll:${projectId}`);
  const saving = submission.asyncProps["data-async"] === "saving";
  const update = trpc.rules.updatePollSettings.useMutation({
    onError: async (error) => {
      toast.error(error.message);
      if (error.data?.code === "CONFLICT")
        await utils.rules.getPollSettings.invalidate({ projectId });
    },
  });
  const invalid =
    (mode !== "off" && audienceMask === 0) ||
    windowSeconds < 10 ||
    windowSeconds > 300 ||
    nudgeThreshold < 3 ||
    nudgeThreshold > 20 ||
    interruptThreshold < nudgeThreshold + 1 ||
    interruptThreshold > 30 ||
    interruptDelayMs < 100 ||
    interruptDelayMs > 5_000 ||
    interruptDelayMs >= windowSeconds * 1_000;

  function submit(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (invalid || saving) return;
    submission.submit(async () => {
      inFlightDraft.current = draft;
      try {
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
        setAcknowledged(saved);
        setDraft((latest) => {
          const next = { ...latest };
          for (const field of Object.keys(draft) as (keyof Draft)[]) {
            if (latest[field] === draft[field]) next[field] = undefined;
          }
          return next;
        });
      } finally {
        inFlightDraft.current = undefined;
      }
      await utils.rules.getPollSettings.invalidate({ projectId });
    });
  }

  return (
    <form onSubmit={submit} data-testid="poll-settings-form">
      <SettingsRow
        label="Mode"
        description="Nudge repetitive polling, or nudge and then interrupt it."
      >
        <Select
          value={mode}
          onValueChange={(value) => {
            if (value === "off" || value === "nudge" || value === "nudge_then_interrupt")
              edit("mode", value);
          }}
        >
          <SelectTrigger
            {...submission.asyncProps}
            aria-label="Polling protection mode"
            className="w-52"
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
      </SettingsRow>
      <div className="py-2">
        <div className="mb-3 text-14 font-medium text-[var(--t1)]">Audience</div>
        <AudienceSelector
          idPrefix="poll-audience"
          value={audienceMask}
          allowEmpty={mode === "off"}
          asyncState={submission.asyncProps["data-async"]}
          onChange={(value) => {
            edit("audienceMask", value);
          }}
        />
      </div>
      <SettingsRow
        label="Window"
        description="Longest quiet gap between two poll calls before the run resets."
        htmlFor="poll-window"
      >
        <div className="flex items-center gap-2">
          <Input
            {...submission.asyncProps}
            id="poll-window"
            type="number"
            min={10}
            max={300}
            value={windowSeconds}
            onChange={(event) => {
              edit("windowMs", Number(event.target.value) * 1_000);
            }}
            className="w-24"
          />
          <span className="text-13 text-[var(--t3)]">seconds</span>
        </div>
      </SettingsRow>
      <SettingsRow
        label="Nudge after"
        description="Consecutive polls before returning a corrective nudge."
        htmlFor="poll-nudge"
      >
        <Input
          {...submission.asyncProps}
          id="poll-nudge"
          type="number"
          min={3}
          max={20}
          value={nudgeThreshold}
          onChange={(event) => {
            edit("nudgeThreshold", Number(event.target.value));
          }}
          className="w-24"
        />
      </SettingsRow>
      <SettingsRow
        label="Interrupt after"
        description="Must be at least one poll after the nudge."
        htmlFor="poll-interrupt"
      >
        <Input
          {...submission.asyncProps}
          id="poll-interrupt"
          type="number"
          min={4}
          max={30}
          value={interruptThreshold}
          onChange={(event) => {
            edit("interruptThreshold", Number(event.target.value));
          }}
          className="w-24"
        />
      </SettingsRow>
      <SettingsRow
        label="Interrupt delay"
        description="Grace period after the interrupt threshold is reached."
        htmlFor="poll-delay"
      >
        <div className="flex items-center gap-2">
          <Input
            {...submission.asyncProps}
            id="poll-delay"
            type="number"
            min={100}
            max={5_000}
            step={100}
            value={interruptDelayMs}
            onChange={(event) => {
              edit("interruptDelayMs", Number(event.target.value));
            }}
            className="w-24"
          />
          <span className="text-13 text-[var(--t3)]">ms</span>
        </div>
      </SettingsRow>
      <div className="mt-4 flex justify-end">
        <button
          type="submit"
          className="btn btn-primary"
          disabled={invalid || saving}
          data-testid="poll-settings-submit"
        >
          <PendingIcon pending={saving} icon={Check} />
          Save polling settings
        </button>
      </div>
    </form>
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
