/**
 * Class strings shared by both right-sidebar variants (task meta and document
 * meta), so the two panes keep one rhythm rather than drifting apart the way
 * the sidebars did before `OrgSection` was extracted on the left.
 *
 * The primitives themselves live in `app/src/app/components.css` — `.sect` is
 * the 11px caps section label, `.sb-row` the 26px secondary row.
 */

/** Section heading: `.sect` plus the gap to its first row. */
export const sidebarSectionLabel = "sect mb-1.5";

/**
 * A row nested one step under the row above it: 12px, the left sidebar's tree
 * step, the way its done groups nest under their toggle. Padding on the row
 * itself, never a wrapper, so the hover fill keeps the full row width. 22px on
 * `.sb-row` and `.agent-chip` alike: both pad 10px inside a 10/11px bleed, so
 * the content lands 12px in either way.
 */
export const sidebarNestedRowIndent = "pl-5.5";
