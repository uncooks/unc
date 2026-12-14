"use client";

import { lazyComponent } from "@/components/lazy-component";
import { useSettingsModal } from "@/contexts/settings-modal";

// The modals and their tabs load on first open; the app layout mounts this host
// on every page, and nothing in it renders until a modal is opened.
// `preloadShellOverlays` fetches the same modules once the page is idle.
const ProjectSettingsModal = lazyComponent(() =>
  import("@/components/settings/project-settings-modal").then((m) => m.ProjectSettingsModal),
);
const OrgSettingsModal = lazyComponent(() =>
  import("@/components/settings/org-settings-modal").then((m) => m.OrgSettingsModal),
);
const AccountSettingsModal = lazyComponent(() =>
  import("@/components/settings/account-settings-modal").then((m) => m.AccountSettingsModal),
);

/**
 * Renders whichever settings modal the context has open, over the current page.
 * Mounted once in the app layout. One modal at a time; `close()` unmounts it
 * (so its query/local state resets between opens).
 */
export function SettingsModalHost() {
  const { target, setTab, close } = useSettingsModal();

  if (!target) return null;

  const onOpenChange = (open: boolean) => {
    if (!open) close();
  };

  if (target.kind === "project") {
    return (
      <ProjectSettingsModal
        projectId={target.projectId}
        tab={target.tab}
        focusMemoryId={target.memoryId}
        focus={target.focus}
        onTabChange={setTab}
        open
        onOpenChange={onOpenChange}
      />
    );
  }

  if (target.kind === "org") {
    return (
      <OrgSettingsModal
        accountSlug={target.accountSlug}
        tab={target.tab}
        onTabChange={setTab}
        open
        onOpenChange={onOpenChange}
      />
    );
  }

  return (
    <AccountSettingsModal tab={target.tab} onTabChange={setTab} open onOpenChange={onOpenChange} />
  );
}
