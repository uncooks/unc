"use client";

import { useState } from "react";
import { usePublicOrigin } from "@/components/providers";
import { CopyIcon } from "lucide-react";
import { toast } from "sonner";
import { SettingsField, SettingsRow } from "@/components/ui/settings";
import { Textarea } from "@/components/ui/textarea";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import {
  buildAptsRuntimeConnectCommand,
  RUNTIME_INSTALL_COMMAND,
  RUNTIME_COMPOSE_COMMAND,
} from "@/lib/public-app-origin";
import type { CreatedRuntimePayload } from "@/components/runtime-create-form";

/** The reveal-once API key and startup instructions for either host. */
export function RuntimeCreatedConnectPanel({
  created,
  onDone,
}: {
  created: CreatedRuntimePayload;
  onDone?: () => void;
}) {
  const [method, setMethod] = useState<"install" | "compose">("compose");
  const connectCommand = buildAptsRuntimeConnectCommand({
    runtimeId: created.id,
    apiKey: created.apiKey,
    serverOrigin: usePublicOrigin(),
  });
  const composeEnv = `UNC_RUNTIME_ID=${created.id}\nUNC_RUNTIME_API_KEY=${created.apiKey}`;

  async function copyText(label: string, text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(`${label} copied`);
    } catch {
      toast.error("Could not copy to clipboard");
    }
  }

  return (
    <div className="settings-col flex flex-col">
      <input type="hidden" value={created.id} data-testid="settings-runtime-id" />
      <SettingsRow
        label="API key"
        htmlFor="runtime-api-key"
        description="Shown only now. Store it securely; it cannot be shown again."
      >
        <div className="flex min-w-0 items-center gap-2">
          <input
            id="runtime-api-key"
            readOnly
            value={created.apiKey}
            className="field min-w-0 font-mono"
            data-testid="settings-runtime-api-key"
          />
          <button
            type="button"
            className="btn btn-ghost shrink-0"
            onClick={() => void copyText("API key", created.apiKey)}
            data-testid="settings-runtime-copy-api-key"
          >
            <CopyIcon width={14} height={14} />
            Copy
          </button>
        </div>
      </SettingsRow>
      <SettingsRow label="Run with">
        <ToggleGroup
          aria-label="Run with"
          value={[method]}
          onValueChange={(values) => {
            const value = values.at(-1);
            if (value === "install" || value === "compose") setMethod(value);
          }}
          data-testid="settings-runtime-connect-method"
        >
          <ToggleGroupItem value="compose">Docker Compose</ToggleGroupItem>
          <ToggleGroupItem value="install">Install</ToggleGroupItem>
        </ToggleGroup>
      </SettingsRow>
      {method === "compose" ? (
        <>
          <SettingsField
            label="1. Add to the .env next to your docker-compose.yml"
            htmlFor="runtime-compose-env"
            trailing={
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void copyText("Variables", composeEnv)}
                data-testid="settings-runtime-copy-env"
              >
                <CopyIcon width={14} height={14} />
                Copy
              </button>
            }
          >
            <Textarea
              id="runtime-compose-env"
              readOnly
              rows={2}
              value={composeEnv}
              className="font-mono text-12"
              data-testid="settings-runtime-compose-env"
            />
          </SettingsField>
          <SettingsField
            label="2. Start the runtime"
            trailing={
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void copyText("Command", RUNTIME_COMPOSE_COMMAND)}
              >
                <CopyIcon width={14} height={14} />
                Copy
              </button>
            }
          >
            <pre className="max-h-40 overflow-auto rounded-[var(--radius-8)] border border-line bg-bubble/40 p-3 font-mono text-12 whitespace-pre-wrap">
              {RUNTIME_COMPOSE_COMMAND}
            </pre>
          </SettingsField>
        </>
      ) : (
        <>
          <SettingsField
            label="1. Install unc"
            trailing={
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void copyText("Command", RUNTIME_INSTALL_COMMAND)}
              >
                <CopyIcon width={14} height={14} />
                Copy
              </button>
            }
          >
            <pre className="max-h-40 overflow-auto rounded-[var(--radius-8)] border border-line bg-bubble/40 p-3 font-mono text-12 whitespace-pre-wrap">
              {RUNTIME_INSTALL_COMMAND}
            </pre>
            <p className="text-13 text-t3">
              Needs a Rust toolchain. Puts unc, mem and doc in ~/.cargo/bin; keep it on your PATH.
            </p>
          </SettingsField>
          <SettingsField
            label="2. Connect"
            trailing={
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => void copyText("Command", connectCommand)}
                data-testid="settings-runtime-copy-command"
              >
                <CopyIcon width={14} height={14} />
                Copy
              </button>
            }
          >
            <pre className="max-h-40 overflow-auto rounded-[var(--radius-8)] border border-line bg-bubble/40 p-3 font-mono text-12 whitespace-pre-wrap">
              {connectCommand}
            </pre>
          </SettingsField>
        </>
      )}
      {onDone ? (
        <div className="mt-4 flex justify-end">
          <button
            type="button"
            className="btn btn-primary"
            onClick={onDone}
            data-testid="settings-runtime-done"
          >
            Done
          </button>
        </div>
      ) : null}
    </div>
  );
}
