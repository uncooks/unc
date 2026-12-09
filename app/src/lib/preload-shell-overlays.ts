/**
 * Fetches the chunks of the overlays the app shell mounts lazily (settings
 * modals, drawer stacks, quick-create form, right-sidebar dialogs), so the
 * first open after an idle moment does not wait on the network. Each
 * `import()` matches the one its `lazyComponent` declaration uses, so the
 * bundler resolves both to the same chunk.
 */
export function preloadShellOverlays(): void {
  const loads = [
    import("@/components/settings/project-settings-modal"),
    import("@/components/settings/org-settings-modal"),
    import("@/components/settings/account-settings-modal"),
    import("@/components/memory-link-stack"),
    import("@/components/role-link-stack"),
    import("@/components/workflow-link-stack"),
    import("@/components/diff-drawer-stack"),
    import("@/components/document-diff-drawer-stack"),
    import("@/components/quick-create-form"),
    import("@/components/unc-ref-drawer"),
    import("@/components/wireframe/wireframe-dialog"),
    import("@/components/request-replanning"),
    import("@/components/document-meta-panel"),
    import("@/components/artifact-renderer"),
    import("@/components/dev-server-preview-dialog"),
    import("@/components/playwright-preview-dialog"),
  ];
  for (const load of loads) {
    void load.catch(() => {
      /* the real open retries the chunk */
    });
  }
}
