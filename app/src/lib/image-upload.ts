import { errorDetail } from "@/lib/error-text";
import type { ImageKind } from "@/lib/images";
import { resizeToSquarePng } from "@/lib/image-resize";

export interface ImageUploadTarget {
  kind: ImageKind;
  targetId: string;
  /** Required for `role`. */
  projectId?: string;
}

/** Crop/scale `file` and store it as the target's image. Resolves the new public path. */
export async function uploadImage(target: ImageUploadTarget, file: Blob): Promise<string> {
  let png: Blob;
  try {
    png = await resizeToSquarePng(file);
  } catch (error) {
    throw new Error(`The image could not be prepared: ${errorDetail(error)}`);
  }
  const form = new FormData();
  form.set("kind", target.kind);
  form.set("targetId", target.targetId);
  if (target.projectId) form.set("projectId", target.projectId);
  form.set("file", png, "image.png");
  const res = await fetch("/api/images", { method: "POST", body: form });
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as {
      error?: string;
      message?: string;
    } | null;
    throw new Error(
      body?.error === "FILE_TOO_LARGE"
        ? "Image is too large."
        : `Could not save the image (HTTP ${String(res.status)}): ${body?.message ?? body?.error ?? "no reason given"}`,
    );
  }
  const { url } = (await res.json()) as { url: string };
  return url;
}
