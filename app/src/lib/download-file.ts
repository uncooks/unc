/**
 * Hand a blob to the browser as a file download.
 *
 * The anchor is never attached to the document: a detached one still fires a
 * download on `click()`, and attaching it means a visible node for one frame
 * inside whatever container happens to be laid out at the time.
 */
export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  URL.revokeObjectURL(url);
}
