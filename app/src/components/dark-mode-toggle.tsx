"use client";

import { Moon, Sun } from "lucide-react";
import { useTheme } from "next-themes";
import { useMounted } from "@/hooks/use-mounted";
import { useUiDarkMode } from "@/components/ui-theme";
import { cn } from "@/lib/utils";

/**
 * Icon button flipping the DARK/LIGHT axis, for the sidebar footer.
 *
 * Toggles against the RESOLVED theme rather than the stored preference, so the
 * first click always does the visible thing: the stored value is often
 * `"system"`, which is neither light nor dark and has no obvious opposite —
 * resolving it first means "what I'm looking at" is what gets inverted. The
 * consequence, deliberate, is that clicking leaves `"system"` behind and pins
 * an explicit mode; the profile's Appearance section is where `"system"` can be
 * chosen again.
 *
 * The full theme picker (the gradient/B&W axis) stays on the profile page —
 * this is only the axis worth one click from anywhere.
 */
export function DarkModeToggle({ className }: { className?: string }) {
  const { resolvedTheme } = useTheme();
  const { setUiDarkMode } = useUiDarkMode();
  // `resolvedTheme` is undefined until next-themes has read the DOM, and the
  // server cannot know it at all — rendering the icon before then would paint
  // the wrong glyph and mismatch on hydrate.
  const mounted = useMounted();
  const isDark = mounted && resolvedTheme === "dark";
  const next = isDark ? "light" : "dark";

  return (
    <button
      type="button"
      data-testid="sidebar-dark-mode-toggle"
      onClick={() => {
        setUiDarkMode(next);
      }}
      title={`Switch to ${next} mode`}
      aria-label={`Switch to ${next} mode`}
      className={cn("iconbtn size-7", className)}
    >
      {/* Show the CURRENT mode's glyph, matching how the rest of the app's
          toggles read (the icon is a state indicator, not a preview of the
          action). Held blank until mounted so nothing flashes the wrong one. */}
      {mounted ? (
        isDark ? (
          <Moon className="size-4" />
        ) : (
          <Sun className="size-4" />
        )
      ) : (
        <span className="size-4" />
      )}
    </button>
  );
}
