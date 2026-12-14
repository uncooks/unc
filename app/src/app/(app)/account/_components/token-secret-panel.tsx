"use client";

import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { DialogField } from "@/components/ui/settings";
import { UNC_SKILL_INSTALL_PROMPT } from "@/lib/unc-skill";

async function copyText(label: string, text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast.success(`${label} copied`);
  } catch {
    toast.error("Could not copy to clipboard");
  }
}

function buildSnippets(origin: string, rawToken: string) {
  const claudeSnippet = `claude mcp add --transport http unc ${origin}/mcp --header "Authorization: Bearer ${rawToken}"`;

  const codexSnippet = `[mcp_servers.unc]
url = "${origin}/mcp"
http_headers = { Authorization = "Bearer ${rawToken}" }`;

  const opencodeSnippet = JSON.stringify(
    {
      mcp: {
        unc: {
          type: "remote",
          url: `${origin}/mcp`,
          headers: { Authorization: `Bearer ${rawToken}` },
        },
      },
    },
    null,
    2,
  );

  return { claudeSnippet, codexSnippet, opencodeSnippet };
}

function CopySnippet({
  label,
  snippet,
  help,
  testId,
}: {
  label: string;
  snippet: string;
  help: React.ReactNode;
  testId: string;
}) {
  return (
    <div className="flex flex-col gap-2 pt-2" data-testid={testId}>
      <p className="text-13 text-[var(--t3)]">{help}</p>
      <pre className="max-h-40 overflow-auto rounded-[var(--radius-8)] border border-[var(--line)] bg-[var(--bubble)] p-3 font-mono text-xs whitespace-pre-wrap text-[var(--t1)]">
        {snippet}
      </pre>
      <div>
        <button
          type="button"
          className="btn btn-ghost"
          onClick={() => void copyText(label, snippet)}
          data-testid={`${testId}-copy`}
        >
          <Copy width={14} height={14} />
          Copy
        </button>
      </div>
    </div>
  );
}

/**
 * One client's setup: register the MCP server, then have the user's own agent
 * install the unc skill. The skill step is an install prompt the agent adapts
 * to its harness's own skill format and folder.
 */
export function ClientSetupSteps({
  mcpSnippet,
  mcpHelp,
}: {
  mcpSnippet: string;
  mcpHelp: React.ReactNode;
}) {
  return (
    <div className="flex flex-col gap-3">
      <CopySnippet
        label="Snippet"
        snippet={mcpSnippet}
        help={<>1. Register the MCP server. {mcpHelp}</>}
        testId="settings-token-mcp-step"
      />
      <CopySnippet
        label="Instruction"
        snippet={UNC_SKILL_INSTALL_PROMPT}
        help="2. Install the unc skill. Paste this into your agent."
        testId="settings-token-skill-step"
      />
    </div>
  );
}

/**
 * The reveal-once token panel — shown inside a settings modal subview (never a
 * nested dialog) after a token is generated or refreshed. The raw token is the
 * `create`/`refresh` response and is never returned again, so this is the only
 * moment it is visible.
 */
export function TokenSecretPanel({ rawToken, onDone }: { rawToken: string; onDone: () => void }) {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const { claudeSnippet, codexSnippet, opencodeSnippet } = buildSnippets(origin, rawToken);

  return (
    <div className="flex max-w-lg flex-col gap-4" data-testid="settings-token-secret">
      <p className="shead-desc">
        This token is shown only now — it cannot be shown again. Copy it and store it securely.
      </p>

      <DialogField label="Token">
        <div className="flex items-center gap-2">
          <input
            readOnly
            className="field flex-1 font-mono md:text-13"
            value={rawToken}
            data-testid="settings-token-raw-token"
          />
          <button
            type="button"
            className="btn btn-ghost"
            onClick={() => void copyText("Token", rawToken)}
            data-testid="settings-token-copy-token"
          >
            <Copy width={14} height={14} />
            Copy
          </button>
        </div>
      </DialogField>

      <Tabs defaultValue="claude">
        <TabsList>
          <TabsTrigger value="claude">Claude</TabsTrigger>
          <TabsTrigger value="codex">Codex</TabsTrigger>
          <TabsTrigger value="opencode">OpenCode</TabsTrigger>
        </TabsList>

        <TabsContent value="claude">
          <ClientSetupSteps
            mcpSnippet={claudeSnippet}
            mcpHelp="Run this command to register the unc MCP server with Claude Code."
          />
        </TabsContent>

        <TabsContent value="codex">
          <ClientSetupSteps
            mcpSnippet={codexSnippet}
            mcpHelp={
              <>
                Add this to <code className="text-xs">.codex/config.toml</code> in your project
                root. Keep that file uncommitted because it contains your token.
              </>
            }
          />
        </TabsContent>

        <TabsContent value="opencode">
          <ClientSetupSteps
            mcpSnippet={opencodeSnippet}
            mcpHelp={
              <>
                Add this to <code className="text-xs">opencode.json</code> in your project root.
              </>
            }
          />
        </TabsContent>
      </Tabs>

      <div className="flex justify-end">
        <button
          type="button"
          className="btn btn-primary"
          onClick={onDone}
          data-testid="settings-token-done"
        >
          Done
        </button>
      </div>
    </div>
  );
}
