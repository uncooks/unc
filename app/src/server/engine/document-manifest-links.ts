/**
 * Replace each manifest entry's repository-file link with its exact read
 * instruction. Delivery applies it at send time and transcript recording
 * applies it at insert time, so both show the same instruction.
 */
export function rewriteDocumentManifestLinks(
  payload: string,
  manifest: readonly { ref: string; relativePath: string }[] | null | undefined,
): string {
  let rewritten = payload;
  for (const entry of manifest ?? []) {
    const instruction = `read ${entry.ref} for the attached document`;
    for (const prefix of ["$UNC_AGENT_DIR/", ""]) {
      rewritten = rewritten.replaceAll(
        `[file](file://${prefix}${entry.relativePath})`,
        instruction,
      );
    }
  }
  return rewritten;
}
