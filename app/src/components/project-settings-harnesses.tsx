"use client";

import { useRef, useState, useSyncExternalStore, type SyntheticEvent } from "react";
import { matchQuery, type QueryClient } from "@tanstack/react-query";
import { useAsyncWrite } from "@/hooks/use-async-control";
import { useEditorSubmission } from "@/hooks/use-editor-submission";
import { useProjectSettingSource } from "@/hooks/use-project-setting";
import { errorText } from "@/lib/error-text";
import { AsyncValueCore, type AsyncValueSource } from "@/lib/async-value-core";
import { AsyncWriteQueue, type AsyncWriteResult } from "@/lib/async-write-queue";
import { trpc } from "@/components/providers";
import { useSettingsSubview } from "@/components/settings/settings-modal-shell";
import {
  SettingsField,
  SettingsFormActions,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
} from "@/components/ui/settings";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { Textarea } from "@/components/ui/textarea";
import {
  CODEX_VERBOSITIES,
  OUTPUT_STYLES,
  harnessSettingsSchema,
  type ProjectHarnessSettings,
} from "@/lib/harness-settings";
import type { RuntimeAdapterType } from "@/lib/adapter-types";
import type { JsonValue } from "@/lib/json-value";

interface AdvancedValues {
  env?: Record<string, string>;
  args?: string[];
  native?: Record<string, JsonValue>;
}

interface HarnessEdit {
  adapter: RuntimeAdapterType;
  fields: AdvancedValues | Record<string, boolean | string>;
}

const CHOICE_LABELS: Record<string, string> = {
  default: "Default",
  concise: "Concise",
  explanatory: "Explanatory",
  low: "Low",
  medium: "Medium",
  high: "High",
};

function applyHarnessEdit(
  current: ProjectHarnessSettings | null,
  { adapter, fields }: HarnessEdit,
): ProjectHarnessSettings {
  return { version: 1, ...current, [adapter]: { ...current?.[adapter], ...fields } };
}

function createHarnessLane() {
  const queue = new AsyncWriteQueue();
  let sequence = 0;
  return {
    core: new AsyncValueCore<ProjectHarnessSettings | null>(),
    // Distinct jobs keep an invalid Advanced patch from failing a queued toggle.
    enqueue: (write: () => Promise<void>) => queue.enqueue(String(sequence++), write),
    settled: () => queue.settled(),
  };
}

const harnessLanes = new WeakMap<QueryClient, Map<string, ReturnType<typeof createHarnessLane>>>();

/** Keep queued writes together even if the settings pane closes and reopens during a save. */
function getHarnessLane(
  projectId: string,
  { queryClient, queryKey }: AsyncValueSource<ProjectHarnessSettings | null>,
) {
  let projects = harnessLanes.get(queryClient);
  if (!projects) {
    projects = new Map();
    harnessLanes.set(queryClient, projects);
  }
  const existing = projects.get(projectId);
  if (existing) return existing;
  const lane = createHarnessLane();
  projects.set(projectId, lane);
  const entries = projects;
  const unsubscribe = queryClient.getQueryCache().subscribe((event) => {
    if (event.type !== "removed" || !matchQuery({ queryKey, exact: true }, event.query)) return;
    void lane.settled().then(() => {
      if (queryClient.getQueryState(queryKey)) return;
      entries.delete(projectId);
      unsubscribe();
      lane.core.dispose();
    });
  });
  return lane;
}

/** A setting the runtime forces off: the same disabled switch the memory
 *  editor uses for the always-on Manager audience, rather than a chip. */
function ForcedOff({ label }: { label: string }) {
  return <Switch aria-label={`${label} (always off)`} checked={false} disabled />;
}

function hint(text: string) {
  return <span className="text-12 text-[var(--t3)]">{text}</span>;
}

function HarnessAdvancedForm({
  adapter,
  projectId,
  stored,
  save,
  onDone,
  onCancel,
}: {
  adapter: RuntimeAdapterType;
  projectId: string;
  stored: ProjectHarnessSettings | null;
  save: (fields: AdvancedValues) => Promise<AsyncWriteResult>;
  onDone: () => void;
  onCancel: () => void;
}) {
  const submission = useEditorSubmission(`harness:${projectId}:${adapter}`);
  const values = stored?.[adapter];
  const [env, setEnv] = useState(JSON.stringify(values?.env ?? {}, null, 2));
  const [args, setArgs] = useState(JSON.stringify(values?.args ?? [], null, 2));
  const [native, setNative] = useState(JSON.stringify(values?.native ?? {}, null, 2));
  const [error, setError] = useState<string | null>(null);
  const acknowledged = useRef({ env, args, native });
  const saving = submission.asyncProps["data-async"] === "saving";

  function submit(event: SyntheticEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (saving) return;
    const previous = acknowledged.current;
    const submitted = { env, args, native };
    const fields: AdvancedValues = {};
    try {
      if (env !== previous.env) fields.env = JSON.parse(env) as AdvancedValues["env"];
      if (args !== previous.args) fields.args = JSON.parse(args) as AdvancedValues["args"];
      if (native !== previous.native)
        fields.native = JSON.parse(native) as AdvancedValues["native"];
    } catch (cause) {
      setError(errorText(cause, "Invalid JSON configuration"));
      return;
    }
    setError(null);
    if (!Object.keys(fields).length) {
      onDone();
      return;
    }
    submission.submit(async () => {
      const outcome = await save(fields);
      if (!outcome.ok) {
        const error = outcome.error ?? new Error("Could not save harness configuration");
        setError(error.message);
        throw error;
      }
      acknowledged.current = submitted;
      if (submission.matches()) onDone();
    });
  }

  return (
    <form
      onSubmit={submit}
      onChangeCapture={submission.changed}
      className="settings-col flex flex-col"
      data-testid="harness-advanced-form"
    >
      <p className="shead-desc">
        Project settings are visible to members. Do not put credentials or other secrets here.
      </p>
      <SettingsField
        label="Environment variables"
        htmlFor="harness-env"
        trailing={hint("JSON object of string values")}
      >
        <Textarea
          id="harness-env"
          value={env}
          onChange={(event) => {
            setEnv(event.target.value);
          }}
          {...submission.asyncProps}
          className="font-mono"
          rows={4}
        />
      </SettingsField>
      <SettingsField
        label="Command arguments"
        htmlFor="harness-args"
        trailing={hint("JSON array; runtime-owned flags are rejected")}
      >
        <Textarea
          id="harness-args"
          value={args}
          onChange={(event) => {
            setArgs(event.target.value);
          }}
          {...submission.asyncProps}
          className="font-mono"
          rows={3}
        />
      </SettingsField>
      <SettingsField
        label="Native settings"
        htmlFor="harness-native"
        trailing={hint("JSON object for the adapter's native config")}
      >
        <Textarea
          id="harness-native"
          value={native}
          onChange={(event) => {
            setNative(event.target.value);
          }}
          {...submission.asyncProps}
          className="font-mono"
          rows={5}
        />
      </SettingsField>
      {error ? (
        <p role="alert" className="mt-4 text-13 text-destructive">
          {error}
        </p>
      ) : null}
      <SettingsFormActions submitLabel="Save" pending={saving} onCancel={onCancel} />
    </form>
  );
}

export function ProjectSettingsHarnesses({ projectId }: { projectId: string }) {
  const subview = useSettingsSubview();
  const projectQuery = trpc.project.get.useQuery({ id: projectId });
  const update = trpc.project.update.useMutation();
  const confirmation = useProjectSettingSource(projectId, (row) => row.harnessSettings);
  const lane = getHarnessLane(projectId, confirmation.source);
  const { core } = lane;
  const snapshot = useSyncExternalStore(core.subscribe, core.getSnapshot, core.getSnapshot);
  const feedback = useAsyncWrite({ key: `harness:${projectId}`, write: () => Promise.resolve() });
  const [pending, setPending] = useState<HarnessEdit[]>([]);
  const [adapter, setAdapter] = useState<RuntimeAdapterType>("claude");

  function readBaseline() {
    const value = confirmation.source.read();
    return value === undefined ? (projectQuery.data?.harnessSettings ?? null) : value;
  }

  const stored = pending.reduce(
    applyHarnessEdit,
    snapshot.overlay.has ? snapshot.overlay.value : readBaseline(),
  );

  function queueEdit(edit: HarnessEdit): Promise<AsyncWriteResult> {
    // Each job applies only the submitted fields to the latest acknowledged map.
    return lane.enqueue(async () => {
      const ack = core.getSnapshot().acked;
      const base = ack ? ack.value : readBaseline();
      const submitted = harnessSettingsSchema.parse(applyHarnessEdit(base, edit));
      await update.mutateAsync({ id: projectId, harnessSettings: submitted });
      const { source, confirm } = confirmation;
      core.acknowledge(core.begin(submitted), submitted, {
        source,
        confirm: async () => {
          const filters = { queryKey: source.queryKey, exact: true };
          if (source.queryClient.getQueryCache().find(filters)?.isActive() === false) {
            await source.queryClient.invalidateQueries({ ...filters, refetchType: "none" });
          }
          await confirm();
        },
      });
    });
  }

  function openAdvanced(adapter: RuntimeAdapterType): void {
    subview?.open({
      title: `${adapter === "opencode" ? "OpenCode" : adapter === "codex" ? "Codex" : "Claude"} advanced configuration`,
      content: (
        <HarnessAdvancedForm
          adapter={adapter}
          projectId={projectId}
          stored={stored}
          save={(fields) => queueEdit({ adapter, fields })}
          onDone={() => {
            subview.close();
          }}
          onCancel={() => {
            subview.close();
          }}
        />
      ),
    });
  }

  function write(adapter: RuntimeAdapterType, key: string, value: boolean | string): void {
    const edit = { adapter, fields: { [key]: value } };
    setPending((current) => [...current, edit]);
    void feedback.track(
      queueEdit(edit).finally(() => {
        setPending((current) => current.filter((candidate) => candidate !== edit));
      }),
    );
  }

  function toggle(adapter: RuntimeAdapterType, key: string, checked: boolean) {
    return (
      <Switch
        aria-label={`${adapter} ${key}`}
        checked={checked}
        {...feedback.asyncProps}
        onCheckedChange={(value) => {
          write(adapter, key, value);
        }}
      />
    );
  }

  function choice(
    adapter: RuntimeAdapterType,
    key: string,
    value: string,
    options: readonly string[],
  ) {
    return (
      <Select
        value={value}
        onValueChange={(next) => {
          if (next && next !== value) write(adapter, key, next);
        }}
      >
        <SelectTrigger aria-label={`${adapter} ${key}`} {...feedback.asyncProps}>
          <SelectValue>{(selected: string) => CHOICE_LABELS[selected] ?? selected}</SelectValue>
        </SelectTrigger>
        <SelectContent align="end">
          {options.map((option) => (
            <SelectItem key={option} value={option}>
              {CHOICE_LABELS[option]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    );
  }

  function outputStyleRow(adapter: "claude" | "opencode") {
    return (
      <SettingsRow
        label="Output style"
        description="How much agents explain as they work, added to the agent prompt. Applies to new sessions."
      >
        {choice(adapter, "outputStyle", stored?.[adapter]?.outputStyle ?? "default", OUTPUT_STYLES)}
      </SettingsRow>
    );
  }

  function advancedRow(adapter: RuntimeAdapterType) {
    return (
      <SettingsRow
        label="Advanced configuration"
        description="Environment variables, command arguments, and native adapter settings."
      >
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            openAdvanced(adapter);
          }}
        >
          Edit configuration
        </button>
      </SettingsRow>
    );
  }

  return (
    <SettingsSection
      title="Harnesses"
      description="Project launch settings by adapter. Changes apply to the next spawn or resume."
      action={
        <ToggleGroup
          aria-label="Adapter"
          value={[adapter]}
          onValueChange={(value) => {
            const next = value[value.length - 1];
            if (next === "claude" || next === "codex" || next === "opencode") setAdapter(next);
          }}
          data-testid="settings-harnesses-adapter"
        >
          <ToggleGroupItem value="claude">Claude</ToggleGroupItem>
          <ToggleGroupItem value="codex">Codex</ToggleGroupItem>
          <ToggleGroupItem value="opencode">OpenCode</ToggleGroupItem>
        </ToggleGroup>
      }
      data-testid="settings-harnesses-section"
    >
      {projectQuery.isLoading || !projectQuery.data ? (
        <SettingsLoading />
      ) : adapter === "claude" ? (
        <>
          {outputStyleRow("claude")}
          <SettingsRow
            label="Remote Control"
            description="Disabled so unc can read the local transcript for chat and usage."
          >
            <ForcedOff label="Remote Control" />
          </SettingsRow>
          <SettingsRow
            label="Agent view"
            description="Disabled so unc keeps reading the session it started. Background sessions move the work to a transcript unc doesn't follow."
          >
            <ForcedOff label="Agent view" />
          </SettingsRow>
          <SettingsRow
            label="Auto memory"
            description="Claude Code memory is off. unc project Memory is separate."
          >
            <ForcedOff label="Auto memory" />
          </SettingsRow>
          <SettingsRow
            label="Dynamic workflows"
            description="Claude's workflow tool and bundled workflow commands."
          >
            {toggle("claude", "workflows", stored?.claude?.workflows ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Artifacts"
            description="Claude's tool for publishing session output to claude.ai."
          >
            {toggle("claude", "artifacts", stored?.claude?.artifacts ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Bundled skills"
            description="Skills and workflows that ship with Claude Code, such as /code-review, /loop and /schedule, and the review, wakeup, cron and remote-trigger tools they use."
          >
            {toggle("claude", "bundledSkills", stored?.claude?.bundledSkills ?? false)}
          </SettingsRow>
          <SettingsRow
            label="claude.ai skills and plugins"
            description="Skills and plugins synced from your claude.ai account."
          >
            {toggle("claude", "claudeAiSync", stored?.claude?.claudeAiSync ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Session tools"
            description="ListAgents, push notifications, Claude Design sync and worktree switching. unc coordinates and notifies agents and owns their worktree."
          >
            {toggle("claude", "sessionTools", stored?.claude?.sessionTools ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Commit attribution"
            description="Allow Claude to add its commit trailer for this project."
          >
            {toggle("claude", "commitAttribution", stored?.claude?.commitAttribution ?? true)}
          </SettingsRow>
          <SettingsRow
            label="AskUserQuestion tool"
            description="Claude's built-in question dialog. Off: agents ask through unc, so the message before a question isn't cut off."
          >
            {toggle("claude", "askUserQuestion", stored?.claude?.askUserQuestion ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Built-in git instructions"
            description="unc supplies its own commit and PR workflow."
          >
            {toggle("claude", "gitInstructions", stored?.claude?.gitInstructions ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Prompt suggestions"
            description="Unused predictions in an unattended terminal."
          >
            {toggle("claude", "promptSuggestions", stored?.claude?.promptSuggestions ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Terminal title"
            description="unc names sessions; Claude's title can trigger a model request."
          >
            {toggle("claude", "terminalTitle", stored?.claude?.terminalTitle ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Automatic updates"
            description="The runtime image manages the installed Claude version."
          >
            {toggle("claude", "autoUpdate", stored?.claude?.autoUpdate ?? false)}
          </SettingsRow>
          {advancedRow("claude")}
        </>
      ) : adapter === "codex" ? (
        <>
          <SettingsRow
            label="Verbosity"
            description="Codex model_verbosity: how long the model's answers are. Models without verbosity support ignore it."
          >
            {choice("codex", "verbosity", stored?.codex?.verbosity ?? "default", CODEX_VERBOSITIES)}
          </SettingsRow>
          <SettingsRow
            label="Memory"
            description="Disabled by runtime policy. unc project Memory remains available."
          >
            <ForcedOff label="Memory" />
          </SettingsRow>
          <SettingsRow
            label="Startup update check"
            description="The runtime image manages the installed Codex version."
          >
            {toggle("codex", "startupUpdateCheck", stored?.codex?.startupUpdateCheck ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Subagents"
            description="Codex collaboration tools for spawning and messaging sub-agents. unc coordinates agents itself."
          >
            {toggle("codex", "multiAgent", stored?.codex?.multiAgent ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Apps"
            description="ChatGPT app and connector tools, and plugin recommendations."
          >
            {toggle("codex", "apps", stored?.codex?.apps ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Bundled skills"
            description="openai-docs, skill-creator and skill-installer. imagegen stays available."
          >
            {toggle("codex", "bundledSkills", stored?.codex?.bundledSkills ?? false)}
          </SettingsRow>
          {advancedRow("codex")}
        </>
      ) : (
        <>
          {outputStyleRow("opencode")}
          <SettingsRow
            label="Session sharing"
            description="Public links to conversation history cannot be created."
          >
            <ForcedOff label="Session sharing" />
          </SettingsRow>
          <SettingsRow
            label="Filesystem snapshots"
            description="OpenCode's separate file undo and revert snapshots."
          >
            {toggle("opencode", "snapshots", stored?.opencode?.snapshots ?? false)}
          </SettingsRow>
          <SettingsRow
            label="Automatic updates"
            description="The runtime image manages the installed OpenCode version."
          >
            {toggle("opencode", "autoUpdate", stored?.opencode?.autoUpdate ?? false)}
          </SettingsRow>
          <SettingsRow
            label="External skills"
            description="Skills from ~/.claude/skills and ~/.agents/skills, including claude.ai-synced skills, and the repo's .claude/skills and .agents/skills."
          >
            {toggle("opencode", "externalSkills", stored?.opencode?.externalSkills ?? false)}
          </SettingsRow>
          {advancedRow("opencode")}
        </>
      )}
    </SettingsSection>
  );
}
