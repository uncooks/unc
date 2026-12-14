/**
 * Uploaded avatar / logo images — the client-safe half (sizes and the public
 * path shape). Bytes, ownership and authorization live in `server/images.ts`.
 */

/** Edge of the square every uploaded image is cropped and scaled to, in px. */
export const IMAGE_SIZE_PX = 256;

/** Upper bound on an uploaded image's bytes; a 256px PNG is far below it. */
export const IMAGE_MAX_BYTES = 512 * 1024;

export type ImageKind = "user" | "account" | "role";

/** Public, unguessable path of an uploaded image. Stored in the owner's display column. */
export function imagePath(id: string): string {
  return `/api/images/${id}.png`;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The image id in a `<uuid>.png` route segment, or null when malformed. */
export function parseImageFile(file: string): string | null {
  if (!file.endsWith(".png")) return null;
  const id = file.slice(0, -".png".length).toLowerCase();
  return UUID.test(id) ? id : null;
}
