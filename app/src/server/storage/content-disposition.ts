/** RFC 6266 fallback plus RFC 5987 attr-char encoding. */
export function contentDisposition(disposition: "inline" | "attachment", filename: string): string {
  const clean = filename.replace(/[\x00-\x1f\x7f]/g, "");
  const ascii = clean.replace(/[^\x20-\x7e]/g, "?").replace(/["\\]/g, "\\$&");
  const encoded = encodeURIComponent(clean.toWellFormed()).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
