"use client";

import { errorDetail } from "@/lib/error-text";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

export type UploadScope = { type: "task"; taskId: string } | { type: "draft"; draftId: string };

export interface UploadResult {
  id: string;
  filename: string;
}

interface UseFileUploaderOptions {
  projectId: string;
  scope: UploadScope;
}

interface UseFileUploaderReturn {
  /**
   * Upload `files` one after another. `onSettled` hears each file as it
   * finishes, with null when it failed.
   */
  upload: (
    files: File[],
    onSettled?: (index: number, result: UploadResult | null) => void,
  ) => Promise<UploadResult[]>;
  pending: boolean;
}

/**
 * Hook for uploading files via POST /api/upload.
 * Uploads each file individually and returns the results.
 */
export function useFileUploader({
  projectId,
  scope,
}: UseFileUploaderOptions): UseFileUploaderReturn {
  const [pending, setPending] = useState(false);
  const scopeRef = useRef(scope);
  const projectIdRef = useRef(projectId);
  useEffect(() => {
    scopeRef.current = scope;
    projectIdRef.current = projectId;
  });

  const upload = useCallback(
    async (
      files: File[],
      onSettled?: (index: number, result: UploadResult | null) => void,
    ): Promise<UploadResult[]> => {
      if (files.length === 0) return [];
      setPending(true);
      const results: UploadResult[] = [];
      const project = projectIdRef.current;
      const s = scopeRef.current;
      try {
        for (const [index, file] of files.entries()) {
          let settled: UploadResult | null = null;
          const fd = new FormData();
          fd.set("projectId", project);
          if (s.type === "task") {
            fd.set("taskId", s.taskId);
          } else {
            fd.set("draftId", s.draftId);
          }
          fd.set("file", file);

          try {
            const res = await fetch("/api/upload", { method: "POST", body: fd });
            if (!res.ok) {
              const body = (await res.json().catch(() => ({}))) as {
                error?: string;
                message?: string;
              };
              const msg = body.message ?? body.error ?? `HTTP ${String(res.status)}`;
              if (res.status === 413) {
                toast.error(`File too large: ${file.name}`);
              } else {
                toast.error(`Upload failed: ${msg}`);
              }
            } else {
              const data = (await res.json()) as { id: string; filename: string };
              settled = { id: data.id, filename: data.filename };
              results.push(settled);
            }
          } catch (error) {
            toast.error(`Upload of ${file.name} failed: ${errorDetail(error)}`);
          }
          onSettled?.(index, settled);
        }
      } finally {
        setPending(false);
      }
      return results;
    },
    [],
  );

  return { upload, pending };
}
