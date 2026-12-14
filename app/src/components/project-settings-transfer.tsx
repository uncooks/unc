"use client";
import { PendingIcon } from "@/components/ui/pending-icon";

import { useRef, useState } from "react";
import { Download, Upload } from "lucide-react";
import { toast } from "sonner";
import { trpc } from "@/components/providers";
import { SettingsRow, SettingsSection } from "@/components/ui/settings";
import { downloadBlob } from "@/lib/download-file";

function base64ToBlob(base64: string, type: string): Blob {
  const bytes = atob(base64);
  const arr = new Uint8Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) arr[i] = bytes.charCodeAt(i);
  return new Blob([arr], { type });
}

export function ProjectSettingsTransfer({ projectId }: { projectId: string }) {
  const utils = trpc.useUtils();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [importing, setImporting] = useState(false);

  const exportMut = trpc.projectTransfer.export.useMutation({
    onSuccess: (data) => {
      const blob = base64ToBlob(data.zipBase64, "application/zip");
      downloadBlob(blob, data.filename);
      toast.success("Project exported");
    },
    onError: (e) => toast.error(e.message),
  });

  const importMut = trpc.projectTransfer.import.useMutation({
    onSuccess: async (result) => {
      await Promise.all([
        utils.role.list.invalidate({ projectId }),
        utils.workflow.list.invalidate({ projectId }),
        utils.task.projectSetupSlice.invalidate(),
        utils.memory.list.invalidate({ projectId }),
        utils.memory.kinds.invalidate({ projectId }),
        utils.memory.graph.invalidate({ projectId }),
      ]);
      const parts: string[] = [];
      if (result.roles.created) parts.push(`${String(result.roles.created)} roles created`);
      if (result.roles.updated) parts.push(`${String(result.roles.updated)} roles updated`);
      if (result.workflows.created)
        parts.push(`${String(result.workflows.created)} workflows created`);
      if (result.workflows.updated)
        parts.push(`${String(result.workflows.updated)} workflows updated`);
      if (result.memoryKinds.created)
        parts.push(`${String(result.memoryKinds.created)} kinds created`);
      if (result.memories.created)
        parts.push(`${String(result.memories.created)} memories created`);
      toast.success(parts.length > 0 ? `Imported: ${parts.join(", ")}` : "Nothing to import");
      if (result.warnings.length > 0) {
        for (const w of result.warnings) toast.warning(w);
      }
    },
    onError: (e) => toast.error(e.message),
  });

  async function handleFileSelect(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    if (!file) return;
    setImporting(true);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let binary = "";
      for (const byte of bytes) binary += String.fromCharCode(byte);
      const zipBase64 = btoa(binary);
      await importMut.mutateAsync({ projectId, zipBase64 });
    } catch {
      // Error handled by onError
    } finally {
      setImporting(false);
      if (fileInputRef.current) fileInputRef.current.value = "";
    }
  }

  const importPending = importing || importMut.isPending;
  const busy = exportMut.isPending || importPending;

  return (
    <SettingsSection
      title="Export & import"
      description="Transfer this project's roles, workflows, memory kinds and memories between projects."
    >
      <SettingsRow label="Export" description="Download everything as a zip file.">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => {
            exportMut.mutate({ projectId });
          }}
          disabled={busy}
          data-testid="settings-export"
        >
          <PendingIcon pending={exportMut.isPending} icon={Download} className="size-3.5" />
          Export
        </button>
      </SettingsRow>
      <SettingsRow label="Import" description="Merge a previously exported zip into this project.">
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => fileInputRef.current?.click()}
          disabled={busy}
          data-testid="settings-import"
        >
          <PendingIcon pending={importPending} icon={Upload} className="size-3.5" />
          Import
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".zip"
          className="hidden"
          onChange={(e) => {
            void handleFileSelect(e);
          }}
        />
      </SettingsRow>
    </SettingsSection>
  );
}
