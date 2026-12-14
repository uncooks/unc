"use client";

import type { ReactNode } from "react";
import { useModKey } from "@/hooks/use-mod-key";

export const ISSUES_URL = "https://github.com/uncooks/unc/issues";
export const DISCUSSIONS_URL = "https://github.com/uncooks/unc/discussions";
export const DOCS_URL = "https://unc.sh/docs";

/** A key or a typed trigger character inside tip prose: mono one optical step down. */
function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="rounded-[4px] bg-tint px-1 font-mono text-[0.9em] tracking-[-0.01em] text-t1">
      {children}
    </kbd>
  );
}

/**
 * The shortcut modifier the viewer's platform actually uses: `⌘` on Apple,
 * `Ctrl+` elsewhere, so a word modifier doesn't run into the key after it.
 */
function Mod() {
  const mod = useModKey();
  return <>{mod === "⌘" ? mod : `${mod}+`}</>;
}

/**
 * The tips the sidebar Help popover browses. Each is one short idea of 50-80
 * characters, so every tip wraps to the same two or three lines and the
 * popover keeps one height while stepping. The popover opens on a random one,
 * so order carries no meaning.
 */
export const HELP_TIPS: readonly ReactNode[] = [
  "Click a commit or changed file in the right sidebar to review its changes.",
  "Task review mode shows every change the task made in one combined diff.",
  "On Linux, the runtime keeps agents from killing each other's processes.",
  "Hover the runtime at the top right of a task chat to see plan limits left.",
  "Hover the task chat's top-right runtime to see when plan limits reset.",
  "Hover an agent row in the right sidebar to see model, context and spend.",
  "Create labels in Project settings → Tasks, then drag tasks into groups.",
  "The top of the left sidebar is Up next: drag in what you'll do next.",
  "Your backlog sits below running tasks. You can't hide it, on purpose.",
  <>
    <Kbd>
      <Mod />B
    </Kbd>{" "}
    hides or shows the left sidebar; drag any sidebar&apos;s edge to resize it.
  </>,
  "Telling every role the same thing? Make it a prompt rule instead.",
  "Prompt rules in Project settings → Models apply per model, not per role.",
  "Auto-compaction defaults to 300k tokens. Change it per model in Models.",
  "Connect git natively where you can: GitHub App or GitLab access token.",
  "A personal access token is the git fallback when native won't work.",
  "Documents are yours: agents can't change them without your permission.",
  "Memory is the agents' space: they change it without you noticing.",
  "Use documents for PRDs and memory for everything else.",
  "Analytics shows how much you and your agents got done.",
  "Do a memory-gardening pass now and then. Task gardening may follow.",
  <>
    /home is empty on desktop. What should be there? Tell us in{" "}
    <a href={DISCUSSIONS_URL} target="_blank" rel="noopener noreferrer" className="underline">
      Discussions
    </a>
    .
  </>,
  "Tired of agents creating follow-up tasks? It's a feature, not a bug.",
  "Set your theme and task chat mode in Preferences.",
  <>
    Preferences also set{" "}
    <Kbd>
      <Mod />
      Enter
    </Kbd>{" "}
    behavior and default validation effort.
  </>,
  "Install the PWA and enable notifications from it. Don't forget!",
  <>
    Type <Kbd>@</Kbd> to mention a colleague in a task; they&apos;ll get a notification.
  </>,
  "Add agents by @-mentioning them, or with + on the right sidebar's Agents row.",
  "Text sent after an @-mention becomes a todo assigned to that agent.",
  <>
    Type <Kbd>#</Kbd> in any input to attach a document, repo file, task or wireframe.
  </>,
  "Agents can only edit documents they created or that you attached.",
  "Hover the empty space left of the transcript to reveal quick navigation.",
  "The ⋯ menu on the right sidebar's Git row pushes or fetches any time.",
  "Select text in a plan or document to comment on it.",
  "Click a diff line number or a wireframe to comment right there.",
  "Working on a web app? Ask for a dev server: unc proxies it into your UI.",
  "Agents can drive a headless browser with playwright-cli.",
  "Working on UI? Ask your agent for HTML for a pixel-perfect review.",
  "For general UX, ask for a wireframe or draw one; the agent styles it.",
  "Loops run tasks on a schedule. Set them up in Project settings → Loops.",
  "Hover a PR for its CI status. Priceless. Click the dot if you can.",
  "Give multi-agent workflows a scout role for side jobs. Coordinators like it.",
  "Completed and cancelled tasks are deleted 30 days after archival by default.",
  "Change task retention under Clear stale tasks in Project settings → General.",
  "Promote a task's documents to the library to keep them past the task.",
  "“Use uncover” in Preferences lets agents file unc bugs for you.",
  "With uncover on, agents share what they learn across projects.",
  <>
    Press{" "}
    <Kbd>
      <Mod />K
    </Kbd>{" "}
    to search tasks, documents and memories from anywhere.
  </>,
];
