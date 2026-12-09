import { IMAGE_SIZE_PX } from "@/lib/images";

/**
 * Decode any browser-readable picture, center-crop it to a square and scale it
 * to `IMAGE_SIZE_PX`, returning a PNG. The server accepts nothing else, so
 * every avatar, logo and role image is the same small raster Slack can fetch.
 */
export async function resizeToSquarePng(file: Blob): Promise<Blob> {
  const bitmap = await createImageBitmap(file);
  try {
    const side = Math.min(bitmap.width, bitmap.height);
    const sx = Math.floor((bitmap.width - side) / 2);
    const sy = Math.floor((bitmap.height - side) / 2);
    const size = Math.min(IMAGE_SIZE_PX, side);
    const canvas = document.createElement("canvas");
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Canvas unavailable");
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, size, size);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => {
        if (blob) resolve(blob);
        else reject(new Error("Could not encode image"));
      }, "image/png");
    });
  } finally {
    bitmap.close();
  }
}
