import { REF_KIND_ICON, REF_KIND_ICON_NUDGE, REF_KINDS } from "@/lib/ref-kind";

/**
 * One `<symbol id="ref-icon-KIND">` per ref kind. Pills are built outside React
 * (ProseMirror `toDOM`, markdown-it HTML), so they draw their icon with
 * `<svg><use href="#ref-icon-KIND"/></svg>` against this sprite. Mounted once
 * for the signed-in app in `AppProviders`. The viewBox `y` carries the
 * kind's optical nudge from `REF_KIND_ICON_NUDGE`.
 */
export function RefIconSprite() {
  return (
    <svg
      aria-hidden="true"
      focusable="false"
      width="0"
      height="0"
      style={{ position: "absolute", width: 0, height: 0, overflow: "hidden" }}
    >
      {REF_KINDS.map((kind) => {
        const Icon = REF_KIND_ICON[kind];
        return (
          <symbol
            key={kind}
            id={`ref-icon-${kind}`}
            viewBox={`0 ${String(REF_KIND_ICON_NUDGE[kind] ?? 0)} 24 24`}
          >
            <Icon />
          </symbol>
        );
      })}
    </svg>
  );
}
