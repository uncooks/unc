/**
 * The ref pill node's schema name. Its own module so the paste and input-rule
 * plugins in `milkdown-ref-input.ts` can build pills while
 * `milkdown-ref-pill.ts` registers those plugins, without an import cycle.
 */
export const REF_PILL = "ref_pill";
