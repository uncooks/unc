/**
 * Fetches the chunks of the overlays the app shell mounts lazily (settings
 * modals, drawer stacks, quick-create form, right-sidebar dialogs), so the
 * first open after an idle moment does not wait on the network. Each
 * `import()` matches the one its `lazyComponent` declaration uses, so the
 * bundler resolves both to the same chunk.
 */
export function preloadShellOverlays(): void {
  const loads = [
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/settings/project-settings-modal"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/settings/org-settings-modal"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/settings/account-settings-modal"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/memory-link-stack"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/role-link-stack"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/workflow-link-stack"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/diff-drawer-stack"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/document-diff-drawer-stack"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/quick-create-form"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/unc-ref-drawer"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/wireframe/wireframe-dialog"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/request-replanning"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/document-meta-panel"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/artifact-renderer"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/dev-server-preview-dialog"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Preload the lazy overlay on idle without adding it to the initial shell.
    import("@/components/playwright-preview-dialog"),
  ];
  for (const load of loads) {
    void load.catch(() => {
      /* the real open retries the chunk */
    });
  }
}
