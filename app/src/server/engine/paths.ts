/**
 * Prefix for every task branch we generate (`unc/<slug>-<number>/<wire_name>`).
 * Existing branches use their stored `forks.branch_name` value; never use
 * this prefix to parse an existing branch.
 */
export const BRANCH_PREFIX = "unc/";
