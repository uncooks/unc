import { protectedProcedure, router } from "@/server/trpc/init";

/**
 * Procedure groups of the project remotes contract. A group is served only
 * when every one of its procedures is: the UI switches each surface on its
 * group, never on a partial mount.
 */
export const REMOTE_SURFACE_GROUPS = {
  remotes: [
    "list",
    "get",
    "coverage",
    "probe",
    "probeOnboarding",
    "createForAccount",
    "createOnboarding",
    "add",
    "setDefault",
  ],
  hooks: ["hookStatus", "registerHook", "retryHook", "acknowledgeHook"],
  forge: [
    "forgeAutomation",
    "connectForgeAutomation",
    "disconnectForgeAutomation",
    "setForgeRoutingDefault",
  ],
  removal: ["removalPreflight", "remove"],
  branchEditing: ["updateBranch"],
  recovery: ["reverify"],
} as const;

export type RemoteSurfaces = Record<keyof typeof REMOTE_SURFACE_GROUPS, boolean>;

/** Which project remotes groups `procedures` (a router's flattened map) serves. */
export function remoteSurfaces(procedures: Readonly<Record<string, object>>): RemoteSurfaces {
  const served = (group: readonly string[]) =>
    group.every((name) => Object.hasOwn(procedures, `projectRemotes.${name}`));
  return {
    hooks: served(REMOTE_SURFACE_GROUPS.hooks),
    forge: served(REMOTE_SURFACE_GROUPS.forge),
    remotes: served(REMOTE_SURFACE_GROUPS.remotes),
    removal: served(REMOTE_SURFACE_GROUPS.removal),
    recovery: served(REMOTE_SURFACE_GROUPS.recovery),
    branchEditing: served(REMOTE_SURFACE_GROUPS.branchEditing),
  };
}

/**
 * Reports the served router's procedure map. A capability detector for the
 * UI, not a write fence: retiring the scalar Git procedures at the same offline
 * switch is what fences writes.
 */
export const remoteCutoverRouter = router({
  surfaces: protectedProcedure.query(async (): Promise<RemoteSurfaces> => {
    // Lazy: the served router imports this one.
    const { appRouter } = await import("@/server/trpc/router");
    return remoteSurfaces(appRouter._def.procedures);
  }),
});
