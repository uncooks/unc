"use client";

import {
  Activity,
  BarChart3,
  BookOpen,
  Bot,
  FileText,
  LayoutTemplate,
  ListTodo,
  Plug,
  Settings as SettingsIcon,
  Workflow as WorkflowIcon,
} from "lucide-react";

import { lazyComponent } from "@/components/lazy-component";
import { trpc } from "@/components/providers";
import { SkeletonRows } from "@/components/ui/skeleton";
import {
  SettingsModalPanel,
  SettingsModalShell,
  type SettingsModalTab,
} from "@/components/settings/settings-modal-shell";
import { ProjectSettingsOutgoingWebhooks } from "./project-settings-outgoing-webhooks";
import { ProjectSettingsBehavior } from "@/components/project-settings-behavior";
import { ProjectSettingsLimits } from "@/components/project-settings-limits";
import { ProjectSettingsDocumentKinds } from "@/components/project-settings-document-kinds";
import { ProjectSettingsMemoryKinds } from "@/components/project-settings-memory-kinds";
import { ProjectSettingsLinks } from "@/components/project-settings-links";
import { ProjectSettingsProject } from "@/components/project-settings-project";
import { ProjectSettingsRepository } from "@/components/project-settings-repository";
import { ProjectSettingsRoster } from "@/components/project-settings-roster";
import { ProjectSettingsModels } from "@/components/project-settings-models";
import { ProjectSettingsTaskLabels } from "@/components/project-settings-task-labels";
import { ProjectSettingsSlack } from "@/components/project-settings-slack";
import { ProjectSettingsTransfer } from "@/components/project-settings-transfer";

// Each of these pulls in a heavy dependency (recharts, Milkdown, the role
// avatar renderer) that no other tab needs, so a tab loads it on first open.
const tabLoading = () => <SkeletonRows />;
const ProjectSettingsLoops = lazyComponent(
  () => import("./project-settings-loops").then((m) => m.ProjectSettingsLoops),
  { fallback: tabLoading },
);
const ProjectSettingsAnalytics = lazyComponent(
  () => import("@/components/project-settings-analytics").then((m) => m.ProjectSettingsAnalytics),
  { fallback: tabLoading },
);
const ProjectSettingsMemories = lazyComponent(
  () => import("@/components/project-settings-memories").then((m) => m.ProjectSettingsMemories),
  { fallback: tabLoading },
);
const ProjectSettingsWorkflows = lazyComponent(
  () => import("@/components/project-settings-workflows").then((m) => m.ProjectSettingsWorkflows),
  { fallback: tabLoading },
);

/**
 * The General tab holds the project identity, links, people and repository.
 * Integrations holds external systems: Slack, MCP and outgoing webhooks.
 */
const PROJECT_TABS: readonly SettingsModalTab[] = [
  { value: "general", label: "General", icon: <SettingsIcon /> },
  { value: "memories", label: "Memory", icon: <BookOpen /> },
  { value: "documents", label: "Documents", icon: <FileText /> },
  { value: "tasks", label: "Tasks", icon: <ListTodo /> },
  // Label, not value: `workflows` is what the tab is keyed by (and what the
  // legacy `roles` alias resolves to), so renaming it would break both.
  { value: "workflows", label: "Workflows & Roles", icon: <WorkflowIcon /> },
  { value: "loops", label: "Loops", icon: <LayoutTemplate /> },
  { value: "behavior", label: "Behavior", icon: <Activity /> },
  { value: "models", label: "Models", icon: <Bot /> },
  { value: "integrations", label: "Integrations", icon: <Plug /> },
  // Last, because it is the only `wide` tab: from anywhere else in the rail it
  // is one step away, so the dialog resizes on entering and leaving it rather
  // than every time you cross it on the way somewhere else.
  { value: "analytics", label: "Analytics", icon: <BarChart3 />, wide: true, bottom: true },
];

/** Renamed tab values keep their old spellings working: they are in saved links
 *  and in the MCP OAuth return URL, which a full browser round-trip replays. */
const TAB_ALIASES: Record<string, string> = {
  roles: "workflows",
  connections: "integrations",
  settings: "general",
};

/** Unknown values → General. */
export function resolveProjectSettingsTab(tab: string): string {
  const resolved = TAB_ALIASES[tab] ?? tab;
  return PROJECT_TABS.some((t) => t.value === resolved) ? resolved : "general";
}

export function ProjectSettingsModal({
  projectId,
  tab,
  focusMemoryId,
  focus,
  onTabChange,
  open,
  onOpenChange,
}: {
  projectId: string;
  tab: string;
  /** Deep-link: a memory whose edit subview the Memory tab should auto-open. */
  focusMemoryId?: string;
  focus?: "webhook" | "forge";
  onTabChange: (tab: string) => void;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { data: project } = trpc.project.get.useQuery({ id: projectId });
  const title = project?.slug ?? "Project";

  return (
    <SettingsModalShell
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      tabs={PROJECT_TABS}
      tab={resolveProjectSettingsTab(tab)}
      onTabChange={onTabChange}
    >
      <SettingsModalPanel value="general" className="settings-col flex flex-col gap-8">
        <ProjectSettingsProject key={projectId} projectId={projectId} />
        <ProjectSettingsLinks projectId={projectId} />
        <ProjectSettingsRoster projectId={projectId} />
        <ProjectSettingsRepository projectId={projectId} focusWebhook={focus === "webhook"} />
        <ProjectSettingsLimits projectId={projectId} />
        <ProjectSettingsTransfer projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="memories" className="flex flex-col gap-8">
        <ProjectSettingsMemories projectId={projectId} focusMemoryId={focusMemoryId} />
        <ProjectSettingsMemoryKinds projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="documents">
        <ProjectSettingsDocumentKinds projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="tasks">
        <ProjectSettingsTaskLabels projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="workflows">
        <ProjectSettingsWorkflows projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="loops">
        <ProjectSettingsLoops projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="behavior">
        <ProjectSettingsBehavior projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="models">
        <ProjectSettingsModels projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="analytics">
        <ProjectSettingsAnalytics projectId={projectId} />
      </SettingsModalPanel>

      <SettingsModalPanel value="integrations" className="settings-col flex flex-col gap-8">
        <ProjectSettingsSlack projectId={projectId} />
        <ProjectSettingsOutgoingWebhooks projectId={projectId} />
      </SettingsModalPanel>
    </SettingsModalShell>
  );
}
