import { z } from "zod";
import { describe, expect, it } from "vitest";
import path from "node:path";
import { readFile } from "node:fs/promises";
import { wireframeDocumentSchema } from "@/lib/wireframe/document-schema";
import { wireframeAgentSchemaFile } from "@/lib/wireframe/agent-schema";
import { loopAgentSchemaFile, managerLoopDefinitionSchema } from "@/server/mcp/loop-definition";
import fs from "node:fs";

describe("slack-inbound-file-contract", () => {
  const source = (relative: string) =>
    readFile(path.resolve(process.cwd(), "src", relative), "utf8");

  describe("Slack inbound file contract", () => {
    it("authenticates a bounded manual-redirect downloader and stores only credential-free file descriptors", async () => {
      const client = await source("server/integrations/slack/client.ts");
      expect(client).toMatch(/authorization[^\n]+Bearer/i);
      expect(client).toMatch(/redirect:\s*["']manual["']/);
      expect(client).toMatch(/content-length/i);
      const preparer = await source("server/integrations/slack/routing-attachments.ts");
      expect(preparer).toContain("isAllowedSlackFileUrl");
      expect(preparer).toContain("sanitizeSlackFilename");
      expect(preparer).toContain("maxBytes");
      expect(preparer).toContain("downloadPrivateFile");
      const normalize = await source("server/integrations/slack/normalize.ts");
      expect(normalize).toContain("safeSlackFiles");
      const checkpoints = await source("server/integrations/routing/attachments.ts");
      expect(checkpoints).toContain("integrationDeliveryAttachments");
    });

    it("renders only normalized attachment metadata and a contained download route", async () => {
      const checkpoints = await source("server/integrations/routing/attachments.ts");
      expect(checkpoints).toContain("row.descriptor.name");
      expect(checkpoints).toContain("row.descriptor.mime");
      expect(checkpoints).toContain("upload://${row.attachmentId");
      expect(checkpoints).not.toMatch(/url_private|Bearer|xox[baprs]-/);
      const links = await source("hooks/use-custom-link-interceptor.tsx");
      expect(links).toContain("fileDialog.openUpload(link.uploadId)");
      const viewer = await source("components/artifact-renderer.tsx");
      expect(viewer).toContain("trpc.upload.viewer.useQuery");
      expect(viewer).toContain("/api/upload/${encodeURIComponent(artifact.id)}");
      const picker = await source("components/mention-rows.tsx");
      expect(picker).toMatch(/image\//);
      expect(picker).not.toMatch(/url_private|Bearer|xox[baprs]-/);

      const route = await source("app/api/uploads/[id]/route.ts");
      expect(route).toMatch(/projectId|taskId/);
      expect(route).toMatch(/contain|relative|resolve/);
      expect(route).toMatch(/export const runtime\s*=\s*["']nodejs["']/);
      expect(route).not.toMatch(/export\s*{[^}]*runtime/);
    });
  });
});

describe("slack-outbound-artifact-contract", () => {
  const load = (relative: string) => readFile(path.resolve(process.cwd(), "src", relative), "utf8");

  it("checkpoints allocation and bounds every task-scoped artifact read", async () => {
    const text = await load("server/integrations/slack/outbox-upload.ts");
    for (const fragment of [
      "slackUploadCheckpointBlocks(op)",
      "ctx.checkpoint",
      "filesGetUploadURLExternal",
      "filesCompleteUploadExternal",
      "op.taskId",
      "op.projectId",
      "op.accountId",
      "resolveArtifactBlob",
      "MAX_UPLOAD_BYTES",
    ])
      expect(text).toContain(fragment);
    // The shared allocation gate reads the durable checkpoint and its resend generation.
    const reconcile = await load("server/integrations/slack/outbox-reconcile.ts");
    expect(reconcile).toContain("providerCheckpoint");
    expect(reconcile).toContain("resendCount");
    const enqueue = await load("server/integrations/outbound/enqueue.ts");
    expect(enqueue).toContain("idempotencyKey");
    expect(enqueue).toContain("channelId");
  });
});

describe("spawn-wireframe-schema", () => {
  const ROUTE_FILES = [
    "src/server/engine/review.ts",
    "src/server/engine/lifecycle.ts",
    "src/server/engine/durable-spawn.ts",
  ] as const;

  describe("spawn wireframe schema", () => {
    it("builds the host-project schema file consumed by SpawnAgent", () => {
      const file = wireframeAgentSchemaFile("host-project");
      expect(file.path).toBe("host-project/wireframe/schema.json");
      const schema = JSON.parse(file.content) as { $schema?: string; type?: string };
      expect(schema.$schema).toMatch(/json-schema/);
      expect(schema.type).toBe("object");
      expect(() => wireframeDocumentSchema.parse({})).toThrow();
    });

    it("keeps direct and durable spawn routes behind the one command construction", () => {
      const sources = ROUTE_FILES.map((file) => fs.readFileSync(path.resolve(file), "utf8"));
      const constructionCount = sources.reduce(
        (count, source) => count + (source.match(/spawnAgentCommand\(\{/gu)?.length ?? 0),
        0,
      );
      const routeCount = sources.reduce(
        (count, source) => count + (source.match(/executeSpawnWorker\(\{/gu)?.length ?? 0),
        0,
      );
      expect(constructionCount).toBe(1);
      expect(routeCount).toBe(3);
      expect(
        sources.reduce(
          (count, source) => count + (source.match(/await executeDurableSpawn\(/gu)?.length ?? 0),
          0,
        ),
      ).toBe(1);
      const allCallers = fs
        .readdirSync("src/server", { recursive: true })
        .filter((file): file is string => typeof file === "string" && file.endsWith(".ts"))
        .filter((file) =>
          /await execute(?:SpawnWorker|DurableSpawn)\(/u.test(
            fs.readFileSync(path.join("src/server", file), "utf8"),
          ),
        )
        .map((file) => path.join("src/server", file))
        .sort();
      expect(allCallers).toEqual([...ROUTE_FILES].sort());
      const spawnFiles = sources.join("\n");
      expect(spawnFiles).toContain("wireframeAgentSchemaFile(projectRow.projectSlug),");
      expect(spawnFiles).toMatch(
        /\.\.\.\(managerAuthority\s*\?\s*\[loopAgentSchemaFile\(projectRow\.projectSlug\)\]\s*:\s*\[\]\)/u,
      );
    });
  });

  describe("spawn loop schema", () => {
    const base = {
      action: "create",
      name: "Weekly report",
      workflow: "standard",
      runtimeRouting: "runtime",
      runtime: "Test runtime",
      config: { title: "Weekly {payload.nominalFireAt}" },
    };
    const validate = () => {
      const file = loopAgentSchemaFile("host-project");
      expect(file.path).toBe("host-project/loop/schema.json");
      const schema = z.fromJSONSchema(JSON.parse(file.content) as z.core.JSONSchema.JSONSchema);
      return (value: object) => schema.safeParse(value).success;
    };

    it("validates trigger authorityConfig per authority kind", () => {
      const check = validate();
      const schedule = (authorityConfig: object) => ({
        ...base,
        trigger: { provider: "schedule", eventTypes: ["tick"], authorityConfig },
      });
      expect(check(schedule({ cron: "0 9 * * 1", timezone: "UTC" }))).toBe(true);
      expect(check({ ...schedule({ cron: "0 9 * * 1", timezone: "UTC" }), queue: "Default" })).toBe(
        false,
      );
      expect(
        managerLoopDefinitionSchema().safeParse({
          ...schedule({ cron: "0 9 * * 1", timezone: "UTC" }),
          runtime: undefined,
        }).success,
      ).toBe(false);
      expect(
        check({
          ...schedule({ cron: "0 9 * * 1", timezone: "UTC" }),
          runtimeRouting: "initiator",
          runtime: undefined,
        }),
      ).toBe(true);
      expect(check(schedule({}))).toBe(false);
      expect(check(schedule({ cron: "0 9 * * 1" }))).toBe(false);
      expect(
        check({
          ...base,
          trigger: { provider: "schedule", eventTypes: ["create"], authorityConfig: {} },
        }),
      ).toBe(false);
    });

    it("describes the fields the manager authors", () => {
      const content = loopAgentSchemaFile("host-project").content;
      for (const phrase of [
        "user_<name>",
        "list_workflows",
        "{event.",
        "{payload.",
        "triggerOrigin",
      ])
        expect(content).toContain(phrase);
    });
  });
});
