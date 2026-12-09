"use client";

/**
 * The app's agent palette, cycled by index — Tailwind's `*-400` ramp, kept as
 * hex rather than `bg-*` classes.
 *
 * Hex is the only form both consumers can take. DOM surfaces (transcript
 * avatars, todo dots) can paint a hex via `style`, but the memory graph is a
 * canvas: it parses the channels to blend link colors (`parseHex`/`blendRgba`
 * in `memory-mindmap.tsx`), so a class name — or an `oklch()` string — is
 * useless to it. Carrying both forms would mean writing every color twice and
 * hand-keeping the halves in sync, so this array is the single form and the
 * DOM sites go through `senderColorStyle()`.
 */
export const senderPalette = [
  "#34d399", // emerald-400
  "#fbbf24", // amber-400
  "#fb7185", // rose-400
  "#22d3ee", // cyan-400
  "#fb923c", // orange-400
  "#a3e635", // lime-400
  "#e879f9", // fuchsia-400
  "#2dd4bf", // teal-400
] as const;

/** The coordinator is always violet-400, outside the cycled palette. */
export const coordinatorSenderColor = "#a78bfa";

/** Unattributed senders — `--t3` at the same weight the old `bg-t3/40` had. */
export const unknownSenderColor = "color-mix(in oklch, var(--t3) 40%, transparent)";

/** Background style for a palette color. The colors are data, not utilities —
 *  Tailwind can't see a runtime value, so they can't be class names. */
export function senderColorStyle(color: string): React.CSSProperties {
  return { backgroundColor: color };
}

/** Compact, legible initials for an agent role or wire name. */
export function senderInitials(name: string): string {
  const parts = name
    .trim()
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean);
  if (parts.length === 0) return "??";
  if (parts.length === 1) return parts[0]?.slice(0, 2).toUpperCase() ?? "??";
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("");
}

/**
 * Human-facing role label — the agent's wire name, verbatim.
 *
 * Verbatim is the whole rule. The wire name is what the roster, the MCP tools
 * and every log line call the agent, so any re-spelling for display (`ts` →
 * `TS`, `ts_test` → `TS Test`) makes the UI the one place an agent goes by a
 * different name. Kept as a function rather than inlined: this is the single
 * seam for how an agent is spelled on screen, and callers should keep going
 * through it.
 */
export function senderDisplayName(name: string): string {
  return name;
}

/**
 * Small "dot + uppercase mono name" tag used to attribute a message or field
 * to a specific agent. Shared by the chat transcript and the todo drawer so
 * sender/author attribution looks consistent across the app.
 */
export function SenderTag({ name, dotColor }: { name: string; dotColor: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 mr-1.5">
      <span className="size-1.5 shrink-0 rounded-full" style={senderColorStyle(dotColor)} />
      <span className="font-mono text-[0.6rem] uppercase tracking-wider text-t3/60">{name}</span>
    </span>
  );
}

/**
 * Stable agent → palette color map. Blue is reserved for the user, the
 * coordinator is always violet, and remaining agents get colors from the
 * palette in alphabetical order by name. Shared so sender colors stay
 * consistent between the chat transcript and the todo drawer.
 */
export function buildAgentColorMap(
  agentRoleMap: Map<number, string> | undefined,
  coordinatorAgentId?: number | null,
): Map<number, string> {
  const map = new Map<number, string>();
  if (!agentRoleMap || agentRoleMap.size === 0) return map;
  const others: { id: number; name: string }[] = [];
  for (const [id, name] of agentRoleMap.entries()) {
    if (coordinatorAgentId != null && id === coordinatorAgentId) {
      map.set(id, coordinatorSenderColor);
    } else {
      others.push({ id, name });
    }
  }
  others.sort((a, b) => a.name.localeCompare(b.name));
  for (let i = 0; i < others.length; i++) {
    const entry = others[i];
    if (!entry) continue;
    map.set(entry.id, senderPalette[i % senderPalette.length] ?? senderPalette[0]);
  }
  return map;
}
