import { useCallback, useEffect, useRef } from "react";
import { useTenantHost } from "@/contexts/tenant-host";
import { trpc } from "@/components/providers";
import type { AppUrlRefContext, AppUrlRefContextReader } from "@/lib/milkdown-ref-input";

/**
 * What the editor's paste and space conversion needs to read app URLs: this
 * app's URL policy, the account slug of `projectId`, and the revision lookup.
 * Null until the project loads, and always null without a project or while
 * the editor is read-only, which keeps app URLs as text.
 *
 * Returns a stable getter, so the editor reads the current value at paste
 * time without rebuilding.
 */
export function useAppUrlRefContext(
  projectId: string | undefined,
  editable: boolean,
): AppUrlRefContextReader {
  const utils = trpc.useUtils();
  const { policy } = useTenantHost();
  const { data: project } = trpc.project.get.useQuery(
    { id: projectId ?? "" },
    { enabled: editable && projectId !== undefined },
  );
  const contextRef = useRef<AppUrlRefContext | null>(null);
  const accountSlug = editable && projectId !== undefined ? project?.accountSlug : undefined;
  useEffect(() => {
    contextRef.current =
      accountSlug === undefined
        ? null
        : {
            policy: policy.subdomains
              ? policy
              : { canonicalOrigin: window.location.origin, subdomains: false },
            accountSlug,
            resolveRevision: (lookup) => utils.document.revisionRef.fetch(lookup).catch(() => null),
          };
  }, [accountSlug, policy, utils]);
  return useCallback(() => contextRef.current, []);
}
