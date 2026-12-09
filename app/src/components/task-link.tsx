"use client";

import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import {
  createContext,
  useContext,
  useCallback,
  type ComponentProps,
  type MouseEvent,
} from "react";
import { useTaskNavigation, useInPlaceTaskNavigate } from "@/contexts/task-navigation";
import { parseEntityPath } from "@/lib/entity-urls";
import { useTenantHost } from "@/contexts/tenant-host";
import { parseAppUrl, type TenantHost } from "@/lib/tenant-host";

/**
 * Task navigation without a server render.
 *
 * On the task page, a task link calls `history.pushState`. Next patches it:
 * the new history entry copies the mounted router tree, `usePathname()`
 * follows the URL, and nothing is fetched. `RouteEntityProvider` re-resolves
 * the ids from the client cache and `TaskRoute` remounts `TaskChatView` for
 * the new task. Back and forward between task URLs keep the mounted tree
 * (`lib/task-history-traversal.ts`), so they stay fetch-free too.
 *
 * Only while the tree renders the task page: `useParams()` describes the
 * mounted tree (it does not follow `pushState`), so a `taskNumber` param says
 * the task segment is there. From any other route shape, `pushState` would keep
 * that page on screen under a task URL, so those links navigate through Next.
 */

/** Browser-relative href when the target is a task on the current origin. */
export function inPlaceTaskHref(
  href: string,
  taskPageMounted: boolean,
  currentUrl: string,
  tenant: TenantHost,
): string | null {
  if (!taskPageMounted) return null;
  try {
    const origin = new URL(currentUrl).origin;
    const target = new URL(href, currentUrl);
    if (target.origin !== origin) return null;
    const parsed = parseAppUrl(
      target,
      tenant.tenantSlug ? tenant.policy : { canonicalOrigin: origin, subdomains: false },
    );
    return parsed &&
      (!tenant.tenantSlug || parsed.canonicalPath !== target.pathname) &&
      parseEntityPath(parsed.canonicalPath)?.kind === "task"
      ? `${target.pathname}${target.search}${target.hash}`
      : null;
  } catch {
    return null;
  }
}

const TaskLinkPendingContext = createContext(false);

export function useTaskLinkPending(): boolean {
  return useContext(TaskLinkPendingContext);
}

function switchInPlace(href: string): void {
  const current = `${window.location.pathname}${window.location.search}${window.location.hash}`;
  if (current === href) return;
  window.history.pushState(null, "", href);
}

function useTaskPageMounted(): boolean {
  return typeof useParams().taskNumber === "string";
}

/** `router.push`, or an in-place switch when the task page is mounted. */
export function useTaskNavigate(): (href: string) => void {
  const router = useRouter();
  const navigate = useInPlaceTaskNavigate();
  const taskPageMounted = useTaskPageMounted();
  const tenant = useTenantHost();
  return useCallback(
    (href: string) => {
      const inPlace = inPlaceTaskHref(href, taskPageMounted, window.location.href, tenant);
      if (inPlace !== null) (navigate ?? switchInPlace)(inPlace);
      else router.push(href);
    },
    [router, taskPageMounted, navigate, tenant],
  );
}

export function isPlainPrimaryClick(event: MouseEvent<HTMLAnchorElement>): boolean {
  return (
    event.button === 0 &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.shiftKey &&
    !event.altKey &&
    !event.currentTarget.target
  );
}

/** Next `Link` to a task page that switches in place from the task page. */
export function TaskLink({
  href,
  onClick,
  children,
  ...props
}: Omit<ComponentProps<typeof Link>, "href"> & { href: string }) {
  const taskPageMounted = useTaskPageMounted();
  const tenant = useTenantHost();
  const navigation = useTaskNavigation();
  return (
    <Link
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !isPlainPrimaryClick(event)) return;
        const inPlace = inPlaceTaskHref(href, taskPageMounted, window.location.href, tenant);
        if (inPlace === null) return;
        event.preventDefault();
        (navigation?.navigate ?? switchInPlace)(inPlace);
      }}
      {...props}
    >
      <TaskLinkPendingContext.Provider value={navigation?.pending?.href === href}>
        {children}
      </TaskLinkPendingContext.Provider>
    </Link>
  );
}
