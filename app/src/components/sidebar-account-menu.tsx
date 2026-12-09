"use client";

import { useState, type ReactNode } from "react";
import { Bell, Building2, LogOut, Server, Settings, SlidersHorizontal } from "lucide-react";
import { trpc } from "@/components/providers";
import { UserAvatar } from "@/components/user-avatar";
import { cn } from "@/lib/utils";
import { useSettingsModal } from "@/contexts/settings-modal";
import { useViewer } from "@/contexts/viewer";
import { useScrollOverflowEdges } from "@/hooks/use-scroll-overflow-edges";
import { useSignOut } from "@/hooks/use-sign-out";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";

/** Personal settings tabs reachable straight from the menu, in the profile
 *  settings modal's tab order and with its icons. */
const PROFILE_SHORTCUTS = [
  { tab: "preferences", label: "Preferences", icon: SlidersHorizontal },
  { tab: "runtimes", label: "Runtimes", icon: Server },
  { tab: "notifications", label: "Notifications", icon: Bell },
] as const;

/**
 * The sidebar footer's profile dropup: a profile card opening Profile
 * settings, shortcuts into the personal settings tabs, then every
 * organization the viewer belongs to. Organizations come from membership
 * rather than from the sidebar's project groups, so an organization with no
 * projects is listed too; projects keep their settings gear on their sidebar
 * rows. Sign out sits beside the identity row, outside the trigger's
 * footprint. Dark mode stays on the footer's toggle beside the trigger.
 */
export function SidebarAccountMenu({
  userName,
  userImage,
  onNavigate,
}: {
  userName: string;
  userImage?: string | null;
  /** Closes the mobile sidebar sheet before a settings modal opens over it. */
  onNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const viewer = useViewer();
  const { openAccountSettings, openOrgSettings } = useSettingsModal();
  const { signOut, signingOut } = useSignOut();
  const { data: orgs } = trpc.account.listMine.useQuery();

  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger
        render={
          <button
            type="button"
            data-testid="sidebar-account-menu-trigger"
            // `.itm`: the sidebar row's hover fill, and its `[data-popup-open]`
            // rule keeps the row lit while the menu is up. A fixed width, not
            // the rest of the footer row: the menu takes this width, and a
            // menu as wide as the sidebar is mostly empty.
            className="itm flex w-60 max-w-full min-w-0 shrink select-none items-center gap-2 p-1.5 text-left text-t2 outline-none hover:text-t1 data-[popup-open]:text-t1 focus-visible:[outline:var(--focus-ring)]"
          >
            {/* `UserAvatar`'s own 28px, matching the chat transcript's user
                gutter: the same person reads at one size in both places. */}
            <UserAvatar name={userName} image={userImage} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate text-14">{userName}</span>
          </button>
        }
      />
      {/* The menu grows up out of the trigger and covers it: its last row is
          the trigger's twin, laid exactly over it. MENU_INSET is the popup's
          1px border + the menu body's 4px padding; offsetting by it puts the
          twin's box on the trigger's box. The extra SIGN_OUT_SLOT widens the
          menu past the trigger's right edge for the Sign out button. So it
          draws its own twin (`twin={false}`) and keeps the shared cover's
          fill, edge and fade. The popup is capped to `--available-height`:
          the body above the footer shrinks and scrolls, so on a short
          viewport the twin and Sign out stay pinned over the trigger. */}
      <DropdownMenuContent
        twin={false}
        side="top"
        align="start"
        sideOffset={({ anchor }) => -(anchor.height + MENU_INSET)}
        alignOffset={-MENU_INSET}
        data-testid="sidebar-account-menu"
        className="w-[calc(var(--anchor-width)+10px+36px)]"
      >
        {/* Everything above the footer scrolls as one body once the viewport
            is too short for it, so the footer below never gives up height. */}
        <FadingScroller className="-mx-1 min-h-0 flex-1 px-1">
          <DropdownMenuItem
            data-testid="sidebar-account-menu-profile"
            aria-label={`Open profile settings for ${userName}`}
            // Typeahead matches the destination, not the name and email.
            label="Profile"
            onClick={() => {
              onNavigate?.();
              openAccountSettings();
            }}
            className="cursor-pointer gap-2.5 py-2"
          >
            <UserAvatar name={userName} image={userImage} className="size-9 shrink-0" />
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="truncate text-14 font-medium text-t1">{userName}</span>
              {viewer?.email ? (
                <span className="truncate text-12 text-t3">{viewer.email}</span>
              ) : null}
            </span>
            <RowGear />
          </DropdownMenuItem>

          {PROFILE_SHORTCUTS.map(({ tab, label, icon: Icon }) => (
            <DropdownMenuItem
              key={tab}
              data-testid={`sidebar-account-menu-${tab}`}
              onClick={() => {
                onNavigate?.();
                openAccountSettings(tab);
              }}
              className="cursor-pointer"
            >
              <Icon />
              <span className="min-w-0 flex-1 truncate">{label}</span>
            </DropdownMenuItem>
          ))}

          {orgs && orgs.length > 0 ? (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>Organizations</DropdownMenuLabel>
                {/* A long organization list scrolls on its own so it never
                  pushes the profile rows out of reach on a tall viewport. */}
                <FadingScroller className="max-h-[50vh]">
                  {orgs.map((org) => (
                    <DropdownMenuItem
                      key={org.id}
                      data-testid={`sidebar-account-menu-org-${org.slug}`}
                      onClick={() => {
                        onNavigate?.();
                        openOrgSettings(org.slug);
                      }}
                      className="cursor-pointer"
                    >
                      <Building2 />
                      <span className="min-w-0 flex-1 truncate">{org.slug}</span>
                      <RowGear />
                    </DropdownMenuItem>
                  ))}
                </FadingScroller>
              </DropdownMenuGroup>
            </>
          ) : null}
        </FadingScroller>

        <DropdownMenuSeparator className="shrink-0" />

        {/* The trigger's twin: same avatar and type at the same origin, so the
            trigger seems to stay put while the menu opens above it. Not an
            item; a click on it closes the menu, as a click on the trigger
            would. Sign out trails it in the slot past the trigger's right
            edge, so it is never under the pointer that opened the menu. */}
        <div className="flex shrink-0 items-center gap-1">
          <div
            data-testid="sidebar-account-menu-identity"
            onClick={() => {
              setOpen(false);
            }}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 p-1.5 text-t1 select-none"
          >
            <UserAvatar name={userName} image={userImage} className="shrink-0" />
            <span className="min-w-0 flex-1 truncate text-14">{userName}</span>
          </div>
          <DropdownMenuItem
            data-testid="sidebar-account-menu-sign-out"
            aria-label="Sign out"
            label="Sign out"
            title="Sign out"
            disabled={signingOut}
            onClick={() => {
              void signOut();
            }}
            className="size-8 shrink-0 cursor-pointer justify-center p-0"
          >
            <LogOut />
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** A menu scroller with `.scroll-fade` edges, so content past the fold reads
 *  as more rather than as cut off. Its own component: the hook observes its
 *  element on mount, and the popup only mounts while the menu is open. */
function FadingScroller({ className, children }: { className: string; children: ReactNode }) {
  const edges = useScrollOverflowEdges<HTMLDivElement>();
  return (
    <div {...edges} className={cn("scroll-fade overflow-y-auto", className)}>
      {children}
    </div>
  );
}

/** `.floating`'s border (1px) + padding (4px). */
const MENU_INSET = 5;

/** The settings cue of a scope row, shown only on the highlighted row: the
 *  whole row is the target, so a gear on every row is noise. */
function RowGear() {
  return (
    <Settings className="invisible group-hover/dropdown-menu-item:visible group-data-[highlighted]/dropdown-menu-item:visible" />
  );
}
