"use client";

import { useSyncExternalStore } from "react";
import { cn } from "@/lib/utils";
import { roleAvatarBackground, roleAvatarInk, roleAvatarSeed } from "@/lib/role-avatar";

type Dicebear = typeof import("@dicebear/core");

/**
 * DiceBear and the style definition load by dynamic import when the first
 * avatar renders. Until they arrive an avatar is a disc in its own background
 * colour.
 */
let renderer: { Avatar: Dicebear["Avatar"]; style: InstanceType<Dicebear["Style"]> } | null = null;
let loading: Promise<void> | null = null;
const loadListeners = new Set<() => void>();

function loadRenderer(): void {
  loading ??= Promise.all([
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Keep DiceBear out of the initial shell bundle.
    import("@dicebear/core"),
    // oxlint-disable-next-line unc/no-runtime-dynamic-import -- Keep the DiceBear style definition out of the initial shell bundle.
    import("@dicebear/styles/bottts-neutral.json", { with: { type: "json" } }),
  ])
    .then(([dicebear, definition]) => {
      // `new Style()` runs DiceBear's ajv schema validation over the whole
      // style definition (~9ms on a fast machine, several times that on a
      // phone), so it runs once, here, rather than per avatar.
      renderer = {
        Avatar: dicebear.Avatar,
        style: new dicebear.Style(definition.default),
      };
      for (const listener of loadListeners) listener();
    })
    .catch(() => {
      // A failed chunk load leaves the discs in place; the next mount retries.
      loading = null;
    });
}

function subscribeRenderer(listener: () => void): () => void {
  loadListeners.add(listener);
  loadRenderer();
  return () => loadListeners.delete(listener);
}

const rendererReady = () => renderer !== null;
const rendererNotReadyOnServer = () => false;

/**
 * Rendered avatars, keyed by seed. Lives outside React so one face is built
 * once and shared by the transcript, the settings tables and the picker, and
 * survives unmount. Entries are cheap (one data URI) and bounded in practice by
 * roles-per-project; the reset guards a user scrubbing the picker for minutes.
 */
const cache = new Map<string, string>();

function renderAvatar(seed: string, background: string): string | null {
  const hit = cache.get(seed);
  if (hit) return hit;
  if (!renderer) return null;
  const uri = new renderer.Avatar(renderer.style, {
    seed,
    borderRadius: 50,
    backgroundColor: [background],
  }).toDataUri();
  if (cache.size > 256) cache.clear();
  cache.set(seed, uri);
  return uri;
}

/**
 * A role's `bottts-neutral` face, optionally carrying its per-task instance
 * ordinal as a badge tangent to the top-left.
 *
 * Rendered as an `<img>` rather than inline SVG: the generated markup contains
 * internal `clipPath`/`mask` ids that collide when the same face appears twice
 * in one document, and a long transcript would otherwise carry thousands of
 * inert nodes for React to reconcile. A string-identical `src` diffs as a
 * pointer compare, and the browser decodes each distinct data URI once however
 * many rows reference it.
 */
export function RoleAvatar({
  roleId,
  avatarVariant,
  avatarImage,
  name,
  ordinal,
  className,
  ...rest
}: {
  roleId: string;
  avatarVariant: number;
  /** Uploaded image path; when set it replaces the generated face. */
  avatarImage: string | null;
  name: string;
  /** Instance number. Omit for single-instance roles — see `showOrdinal`. */
  ordinal?: number;
  className?: string;
} & Omit<React.HTMLAttributes<HTMLSpanElement>, "children">) {
  const ready = useSyncExternalStore(subscribeRenderer, rendererReady, rendererNotReadyOnServer);
  const seed = roleAvatarSeed(roleId, avatarVariant);
  const background = roleAvatarBackground(seed);
  const uri = avatarImage ?? (ready ? renderAvatar(seed, background) : null);
  const label = ordinal == null ? `${name} agent` : `${name} agent ${String(ordinal)}`;

  return (
    <span className={cn("relative inline-flex shrink-0 size-7", className)} {...rest}>
      {uri === null ? (
        <span
          role="img"
          aria-label={label}
          title={label}
          style={{ backgroundColor: background }}
          className="size-full rounded-full"
        />
      ) : (
        // eslint-disable-next-line @next/next/no-img-element -- inline SVG data URI or a 256px uploaded PNG, nothing for next/image to optimize
        <img
          src={uri}
          alt={label}
          title={label}
          draggable={false}
          className={cn("size-full", avatarImage && "rounded-full object-cover")}
        />
      )}
      {ordinal == null ? null : (
        // Geometry is calibrated for the 28px transcript avatar, the only place
        // ordinals render. `min-w` + `rounded-full` gives a true 12px disc for
        // one digit and stretches to a stadium only at 10+, which would clip.
        //
        // Anchored by its RIGHT edge so extra digits grow leftward into the
        // container padding, away from both the face and the message column.
        //
        // The ring is structural, not decoration: the badge carries the tile's
        // own background colour, so where the two circles touch they would fuse
        // into one blob without a gap in the surface colour between them.
        <span
          aria-hidden
          style={{ backgroundColor: background, color: roleAvatarInk(background) }}
          className={cn(
            "absolute -top-[6px] right-[22px] flex h-3 min-w-3 items-center justify-center",
            "rounded-full px-[3px] text-11 leading-none font-semibold tabular-nums",
            "ring-2 ring-[var(--content)]",
          )}
        >
          {ordinal}
        </span>
      )}
    </span>
  );
}
