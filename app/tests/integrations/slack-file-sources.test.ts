import { eq } from "drizzle-orm";
import { createSlackClient } from "@/server/integrations/slack/client";
import type { JsonObject } from "@/lib/json-value";
import { createTestDatabase, destroyTestDatabase } from "../helpers/db";
import { fileBlobs } from "@/server/db/schema";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { resetServerEnvCache } from "@/env/server";
import {
  parseSlackFileSources,
  type SlackFileSourceInput,
} from "@/server/integrations/slack/files";
import { createFakeSlackClient } from "../helpers/fake-slack";

function providerFile(id: string) {
  return {
    id,
    name: `${id}.txt`,
    mimetype: "text/plain",
    size: 1,
    url_private_download: `https://files.slack.com/files-pri/${id}`,
  };
}

describe("Slack source-keyed file parsing", () => {
  it("keeps source attribution while summons-first allocation caps ten unique downloads", () => {
    const sources: SlackFileSourceInput[] = [
      {
        key: { channelId: "C1", messageTs: "3.000003" },
        files: [
          providerFile("SHARED"),
          ...Array.from({ length: 7 }, (_, i) => providerFile(`S${String(i)}`)),
        ],
      },
      {
        key: { channelId: "C1", messageTs: "2.000002" },
        files: [
          providerFile("SHARED"),
          ...Array.from({ length: 5 }, (_, i) => providerFile(`B${String(i)}`)),
        ],
      },
    ];

    const parsed = parseSlackFileSources(sources);
    expect(parsed.uniqueFiles).toHaveLength(10);
    expect(parsed.sources.map((source) => source.key)).toEqual([
      { channelId: "C1", messageTs: "3.000003" },
      { channelId: "C1", messageTs: "2.000002" },
    ]);
    expect(parsed.sources[0]?.files).toHaveLength(8);
    expect(parsed.sources[1]?.files.map((file) => file.externalFileId)).toEqual([
      "SHARED",
      "B0",
      "B1",
    ]);
    expect(parsed.sources[1]?.attachmentIssues).toEqual({
      droppedCount: 3,
      reasons: [{ reason: "batch_limit", count: 3 }],
    });
  });

  it("scans at most fifty raw entries and reports only bounded sanitized counts", () => {
    const files = Array.from({ length: 75 }, (_, i) =>
      i < 49 ? { nope: `https://secret.invalid/${String(i)}` } : providerFile(`F${String(i)}`),
    );
    const [source] = parseSlackFileSources([
      { key: { channelId: "C1", messageTs: "1.000001" }, files },
    ]).sources;

    expect(source?.attachmentIssues).toEqual({
      droppedCount: 74,
      reasons: [
        { reason: "malformed", count: 49 },
        { reason: "source_limit", count: 25 },
      ],
    });
    expect(JSON.stringify(source?.attachmentIssues)).not.toContain("secret.invalid");
  });
});

describe("Slack core attachment preparation", () => {
  it("encodes only bounded installation and file identity in durable references", async () => {
    const { slackFileAttachmentRef, parseSlackFileAttachmentRef } =
      await import("@/server/integrations/slack/routing-attachments");
    const ref = slackFileAttachmentRef("INSTALLATION", "F1");
    expect(parseSlackFileAttachmentRef(ref)).toEqual({
      installationId: "INSTALLATION",
      fileId: "F1",
    });
    for (const invalid of [
      "https://files.slack.com/private",
      "slack-file:INSTALLATION:F1:extra",
      "slack-file::F1",
      "slack-file:INSTALLATION:" + "F".repeat(256),
    ]) {
      expect(() => parseSlackFileAttachmentRef(invalid)).toThrow("slack_attachment_invalid");
    }
    expect(() => slackFileAttachmentRef("INSTALLATION", "https://files.slack.com/private")).toThrow(
      "slack_attachment_invalid",
    );
  });

  it("re-resolves private files, bounds metadata and bytes, and persists only local blob keys", async () => {
    const { scaffoldTask } = await import("../helpers/fixtures");
    const { seedSlackAccountIntegration } = await import("../helpers/slack");
    const { createSlackAttachmentPreparer, slackFileAttachmentRef } =
      await import("@/server/integrations/slack/routing-attachments");
    const { db, pglite } = await createTestDatabase();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "unc-slack-core-files-"));
    const previous = process.env.UPLOADS_DIR;
    process.env.UPLOADS_DIR = root;
    resetServerEnvCache();
    try {
      const scaffold = await scaffoldTask(db);
      const installation = await seedSlackAccountIntegration(db, scaffold);
      const url = "https://files.slack.com/files-pri/PRIVATE-SENTINEL";
      const file = { ...providerFile("F1"), url_private_download: url };
      const descriptor = {
        ref: slackFileAttachmentRef(installation.id, "F1"),
        name: "F1.txt",
        size: 1,
        mime: "text/plain",
      };
      const client = createFakeSlackClient({
        files: { F1: file },
        privateFiles: { [url]: { bytes: new Uint8Array([1]), contentType: "text/plain" } },
      });
      const preparer = createSlackAttachmentPreparer(db, () => client);
      const stored = await preparer.prepare(descriptor);
      const blobs = await db.select().from(fileBlobs);
      expect(blobs).toHaveLength(1);
      expect(blobs[0]).toMatchObject({ objectKey: stored.storageKey, state: "live", sizeBytes: 1 });
      expect(JSON.stringify({ descriptor, stored, blobs })).not.toContain("PRIVATE-SENTINEL");
      expect(JSON.stringify({ descriptor, stored, blobs })).not.toContain("url_private");

      for (const badMetadata of [
        { ...file, url_private_download: "https://evil.invalid/token" },
        { ...file, size: preparer.policy.maxBytes + 1 },
        { ...file, size: 2 },
        { ...file, mimetype: "image/png" },
      ]) {
        const bad = createFakeSlackClient({ files: { F1: badMetadata } });
        await expect(
          createSlackAttachmentPreparer(db, () => bad).prepare(descriptor),
        ).rejects.toThrow("slack_attachment_preparation_failed");
        expect(bad.calls.some((call) => call.method === "downloadPrivateFile")).toBe(false);
      }
      for (const failure of ["file_not_found", "token_revoked"]) {
        const bad = createFakeSlackClient({ files: { F1: failure } });
        await expect(
          createSlackAttachmentPreparer(db, () => bad).prepare(descriptor),
        ).rejects.toThrow(
          failure === "file_not_found" ? "external_unit_rejected" : "external_cause_blocked",
        );
      }
      const { clearExternalFailureCauses } = await import("@/server/external-failure");
      await clearExternalFailureCauses(
        db,
        {
          accountId: scaffold.accountId,
          credentialKey: `slack:${installation.id}`,
        },
        "test retry",
      );
      const mismatch = createFakeSlackClient({
        files: { F1: file },
        privateFiles: { [url]: { bytes: new Uint8Array([1]), contentType: "image/png" } },
      });
      await expect(
        createSlackAttachmentPreparer(db, () => mismatch).prepare(descriptor),
      ).rejects.toThrow("slack_attachment_preparation_failed");
      expect(await db.select().from(fileBlobs)).toHaveLength(1);
    } finally {
      if (previous === undefined) delete process.env.UPLOADS_DIR;
      else process.env.UPLOADS_DIR = previous;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it("refuses redirects at the authenticated download boundary without following them", async () => {
    const { createSlackClient } = await import("@/server/integrations/slack/client");
    let calls = 0;
    const client = createSlackClient({
      token: "xoxb-private-sentinel",
      fetchImpl: () => {
        calls += 1;
        return Promise.resolve(
          new Response(null, {
            status: 302,
            headers: { Location: "https://files.slack.com/redirect-target" },
          }),
        );
      },
    });
    if (!client.downloadPrivateFile) throw new Error("download method missing");
    await expect(
      client.downloadPrivateFile({
        url: "https://files.slack.com/private",
        maxBytes: 4,
        declaredSize: 1,
      }),
    ).rejects.toThrow();
    expect(calls).toBe(1);
  });
});

describe("Slack fetched file metadata preparation", () => {
  it("resolves edited file IDs into canonical full descriptors that pass attachment preparation", async () => {
    const { scaffoldTask } = await import("../helpers/fixtures");
    const { seedSlackAccountIntegration } = await import("../helpers/slack");
    const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
    const { createSlackOccurrenceEnricher } = await import("@/server/integrations/slack/enrich");
    const { inboxRowFromOccurrence } = await import("@/server/integrations/routing/admission");
    const { createSlackAttachmentPreparer } =
      await import("@/server/integrations/slack/routing-attachments");
    const { db, pglite } = await createTestDatabase();
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "unc-slack-edited-file-"));
    const previous = process.env.UPLOADS_DIR;
    process.env.UPLOADS_DIR = root;
    resetServerEnvCache();
    try {
      const scaffold = await scaffoldTask(db);
      const installation = await seedSlackAccountIntegration(db, scaffold);
      const occurrence = normalizeSlackEvent({
        integration: installation,
        payload: {
          event_id: "E-file-original",
          event: {
            type: "app_mention",
            channel: "C1",
            user: "U1",
            ts: "1.0",
            text: "@unc original",
          },
        },
      });
      if (!occurrence) throw new Error("expected occurrence");
      const url = "https://files.slack.com/files-pri/private-metadata-sentinel";
      const metadata = { ...providerFile("F1"), name: "canonical.txt", url_private_download: url };
      const client = createFakeSlackClient({
        replies: {
          "C1:1.0": [
            {
              ts: "1.0",
              text: "replacement",
              edited: { ts: "2.0" },
              files: [{ id: "F1", name: "fetched-revision.txt", size: 99, mimetype: "image/png" }],
            },
          ],
        },
        files: { F1: metadata },
        privateFiles: { [url]: { bytes: new Uint8Array([1]), contentType: "text/plain" } },
      });
      const projection = await createSlackOccurrenceEnricher(() => client)(db, {
        inbox: inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} }),
        signal: new AbortController().signal,
      });
      expect(projection.envelope.text).toBe("@unc original");
      expect(projection.attachments).toHaveLength(1);
      const descriptor = projection.attachments?.[0];
      if (!descriptor) throw new Error("expected file descriptor");
      expect(descriptor).toMatchObject({ name: "canonical.txt", size: 1, mime: "text/plain" });
      const stored = await createSlackAttachmentPreparer(db, () => client).prepare(descriptor);
      expect(stored.storageKey).toMatch(/^slack-staging\/routing\//);
      expect(JSON.stringify(projection)).not.toContain("private-metadata-sentinel");
      expect(JSON.stringify(projection)).not.toContain("fetched-revision");
      expect(JSON.stringify(projection)).not.toContain("replacement");
    } finally {
      if (previous === undefined) delete process.env.UPLOADS_DIR;
      else process.env.UPLOADS_DIR = previous;
      resetServerEnvCache();
      await destroyTestDatabase(pglite);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  it.each(
    [
      "access_denied",
      "file_not_found",
      "file_deleted",
      "not_visible",
      "file_access_denied",
      "file_not_visible",
    ].flatMap((code) => [true, false].map((edited) => ({ code, edited }))),
  )(
    "discloses HTTP-200 files.info $code without exposing provider errors (edited=$edited)",
    async ({ code, edited }) => {
      const { scaffoldTask } = await import("../helpers/fixtures");
      const { seedSlackAccountIntegration } = await import("../helpers/slack");
      const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
      const { createSlackOccurrenceEnricher } = await import("@/server/integrations/slack/enrich");
      const { inboxRowFromOccurrence } = await import("@/server/integrations/routing/admission");
      const { db, pglite } = await createTestDatabase();
      try {
        const scaffold = await scaffoldTask(db);
        const installation = await seedSlackAccountIntegration(db, scaffold);
        const occurrence = normalizeSlackEvent({
          integration: installation,
          payload: {
            event_id: "E-file-unavailable",
            event: {
              type: "app_mention",
              channel: "C1",
              user: "U1",
              ts: "1.0",
              text: "@unc original",
            },
          },
        });
        if (!occurrence) throw new Error("expected occurrence");
        const client = createFakeSlackClient({
          replies: {
            "C1:1.0": [
              {
                ts: "1.0",
                ...(edited ? { edited: { ts: "2.0" } } : {}),
                files: [
                  {
                    id: "F_PRIVATE_SENTINEL",
                    name: "fetched-private-name",
                    size: 1,
                    mimetype: "text/plain",
                  },
                ],
              },
            ],
          },
        });
        const http = createSlackClient({
          token: "synthetic-token",
          maxRetries: 0,
          fetchImpl: () => Promise.resolve(Response.json({ ok: false, error: code })),
        });
        client.filesInfo = http.filesInfo.bind(http);
        const projection = await createSlackOccurrenceEnricher(() => client)(db, {
          inbox: inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} }),
          signal: new AbortController().signal,
        });
        expect(projection.attachments).toEqual([]);
        expect(projection.envelope.text).toBe(
          "@unc original\n\nAttachment unavailable: upload_source_unavailable",
        );
        expect(projection.payload).toMatchObject({
          attachmentIssues: {
            droppedCount: 1,
            reasons: [{ reason: "upload_source_unavailable", count: 1 }],
          },
          message: { text: "@unc original", files: [] },
        });
        expect(JSON.stringify(projection)).not.toContain("PRIVATE_SENTINEL");
        expect(JSON.stringify(projection)).not.toContain("private-name");
        expect(JSON.stringify(projection)).not.toContain("private-error");
      } finally {
        await destroyTestDatabase(pglite);
      }
    },
  );
});

describe("Slack file metadata failure classification", () => {
  it.each(["invalid_auth", "internal_error"])(
    "limits %s file metadata causes to occurrences that reach the file-read stage",
    async (code) => {
      const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
        await import("../helpers/slack-core");
      const { SlackApiError } = await import("@/server/integrations/slack/client");
      const { externalFailureCauses, integrationInboxDeliveries } =
        await import("@/server/db/schema");
      const { processIntegrationDelivery } =
        await import("@/server/integrations/routing/processor");
      const { externalCauseGate } = await import("@/server/external-failure");
      const { db, pglite } = await createTestDatabase();
      const queuedTs = "1800000001.000100";
      const filesTs = "1800000002.000100";
      const freshTs = "1800000003.000100";
      const moreFilesTs = "1800000004.000100";
      const queued = slackCoreMessage({ ts: queuedTs, text: "@unc queued text only" });
      const files = slackCoreMessage({ ts: filesTs });
      const fresh = slackCoreMessage({ ts: freshTs, text: "@unc fresh text only" });
      const moreFiles = slackCoreMessage({ ts: moreFilesTs });
      const f = await createSlackCoreHarness(db, {
        fake: {
          replies: {
            [`${SLACK_CORE.channelId}:${queuedTs}`]: [queued],
            [`${SLACK_CORE.channelId}:${filesTs}`]: [
              { ...files, files: [providerFile("FMETADATA")] },
            ],
            [`${SLACK_CORE.channelId}:${freshTs}`]: [fresh],
            [`${SLACK_CORE.channelId}:${moreFilesTs}`]: [
              { ...moreFiles, files: [providerFile("FMETADATA")] },
            ],
          },
        },
      });
      try {
        let reads = 0;
        f.client.filesInfo = () => {
          reads++;
          return Promise.reject(new SlackApiError("files.info", code));
        };
        await f.receive(queued, `QUEUED_${code}`);
        const [textRow] = await db.select().from(integrationInboxDeliveries);
        if (!textRow) throw new Error("missing queued text delivery");
        await f.receive(files, `FILES_${code}`);
        const source = (await db.select().from(integrationInboxDeliveries)).find(
          (row) => row.id !== textRow.id,
        );
        if (!source) throw new Error("missing file delivery");
        await processIntegrationDelivery(db, source.id);
        const cause = (await db.select().from(externalFailureCauses)).find(
          (row) => row.workKind === "slack_inbound_enrichment:files.info",
        );
        if (!cause) throw new Error("missing file metadata cause");
        if (code === "internal_error") {
          await db
            .update(externalFailureCauses)
            .set({ firstFailedAt: new Date(Date.now() - 2 * 86400000) })
            .where(eq(externalFailureCauses.id, cause.id));
          await externalCauseGate(db, {
            accountId: f.scaffold.accountId,
            system: "slack",
            scopeKey: `integration:${f.installation.id}`,
            credentialKey: `slack:${f.installation.id}`,
            workKind: "slack_inbound_enrichment:files.info",
          });
          await db
            .update(integrationInboxDeliveries)
            .set({ dueAt: new Date(0), retryNotBefore: null })
            .where(eq(integrationInboxDeliveries.id, source.id));
          await processIntegrationDelivery(db, source.id);
        }
        const queuedAfterBlock = (await db.select().from(integrationInboxDeliveries)).find(
          (row) => row.id === textRow.id,
        );
        expect(queuedAfterBlock).toMatchObject({ status: "pending", retryFirstFailedAt: null });
        expect(queuedAfterBlock?.dueAt).not.toBeNull();
        await processIntegrationDelivery(db, textRow.id);
        await f.receive(fresh, `FRESH_${code}`);
        await f.receive(moreFiles, `MORE_FILES_${code}`);
        await f.inboxPass();
        const rows = await db.select().from(integrationInboxDeliveries);
        expect(rows.filter((row) => row.decision === "created")).toHaveLength(2);
        expect(rows.filter((row) => row.reason === "external_cause_blocked")).toHaveLength(2);
        expect((await f.createdTasks()).map((task) => task.content).join("\n")).toContain(
          "queued text only",
        );
        expect((await f.createdTasks()).map((task) => task.content).join("\n")).toContain(
          "fresh text only",
        );
        expect(reads).toBe(1);
      } finally {
        f.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("settles revoked file reads without discarding the signed message", async () => {
    const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
      await import("../helpers/slack-core");
    const { SlackApiError } = await import("@/server/integrations/slack/client");
    const { externalFailureCauses, integrationInboxDeliveries } =
      await import("@/server/db/schema");
    const { db, pglite } = await createTestDatabase();
    const message = slackCoreMessage({ files: [providerFile("FREVOKED")] });
    const f = await createSlackCoreHarness(db, {
      fake: {
        replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [message] },
        files: { FREVOKED: providerFile("FREVOKED") },
      },
    });
    try {
      let calls = 0;
      f.client.downloadPrivateFile = () => {
        calls++;
        const error = new SlackApiError("download", "invalid_auth");
        error.message = "PRIVATE_DOWNLOAD_URL_TOKEN";
        return Promise.reject(error);
      };
      await f.receive(message, "REVOKED_FILE");
      await f.inboxPass();
      const rows = await db.select().from(integrationInboxDeliveries);
      expect(rows[0]?.status).toBe("settled");
      expect(
        (await db.select().from(externalFailureCauses)).some(
          (cause) => cause.workKind === "slack_inbound_file:download" && cause.blockedAt !== null,
        ),
      ).toBe(true);
      expect(JSON.stringify(await db.select().from(externalFailureCauses))).not.toContain(
        "PRIVATE_DOWNLOAD_URL_TOKEN",
      );
      expect(calls).toBe(1);
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("routes a mention with a safe unavailable-attachment disclosure after real HTTP-200 access_denied", async () => {
    const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
      await import("../helpers/slack-core");
    const { integrationInboxDeliveries } = await import("@/server/db/schema");
    const { db, pglite } = await createTestDatabase();
    const message = slackCoreMessage();
    const f = await createSlackCoreHarness(db, {
      fake: {
        replies: {
          [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [
            { ...message, files: [providerFile("FPRIVATE")] },
          ],
        },
      },
    });
    const http = createSlackClient({
      token: "synthetic-token",
      maxRetries: 0,
      fetchImpl: () => Promise.resolve(Response.json({ ok: false, error: "access_denied" })),
    });
    f.client.filesInfo = http.filesInfo.bind(http);
    try {
      expect((await f.receive(message, "EVHTTPFILEDENIAL")).status).toBe(200);
      await f.inboxPass();
      const created = await f.createdTasks();
      expect(created).toHaveLength(1);
      expect(created[0]?.content).toContain("Attachment unavailable: upload_source_unavailable");
      expect(created[0]?.content).not.toContain("FPRIVATE");
      const [delivery] = await db.select().from(integrationInboxDeliveries);
      expect(delivery).toMatchObject({ status: "settled", decision: "created" });
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it("propagates transient and indeterminate metadata failures and recovers the attachment", async () => {
    const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
      await import("../helpers/slack-core");
    const { createSlackOccurrenceEnricher } = await import("@/server/integrations/slack/enrich");
    const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
    const { inboxRowFromOccurrence } = await import("@/server/integrations/routing/admission");
    const { asSlackAccountIntegration, SlackApiError } =
      await import("@/server/integrations/slack/client");
    const { db, pglite } = await createTestDatabase();
    const message = slackCoreMessage();
    let f: Awaited<ReturnType<typeof createSlackCoreHarness>> | undefined;
    try {
      f = await createSlackCoreHarness(db, {
        fake: {
          replies: {
            [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [
              { ...message, files: [providerFile("F1")] },
            ],
          },
          files: { F1: providerFile("F1") },
        },
      });
      const occurrence = normalizeSlackEvent({
        integration: asSlackAccountIntegration(f.installation),
        payload: { event_id: "EFILEFAILURES", event: message },
      });
      if (!occurrence) throw new Error("file occurrence missing");
      const inbox = inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} });
      const enrich = createSlackOccurrenceEnricher(() => {
        if (!f) throw new Error("file harness missing");
        return f.client;
      });
      const filesInfo = f.client.filesInfo.bind(f.client);
      for (const error of [
        new SlackApiError("files.info", "rate_limited", 429, 1000),
        new SlackApiError("files.info", "http_503", 503),
        new SlackApiError("files.info", "timeout"),
        new SlackApiError("files.info", "retries_exhausted"),
        new SlackApiError("files.info", "malformed_response"),
        new Error("network failed"),
      ]) {
        f.client.filesInfo = () => Promise.reject(error);
        if (error instanceof SlackApiError)
          await expect(
            enrich(db, { inbox, signal: new AbortController().signal }),
          ).rejects.toMatchObject({ reason: "external_provider_pending" });
        else
          await expect(enrich(db, { inbox, signal: new AbortController().signal })).rejects.toBe(
            error,
          );
      }
      f.client.filesInfo = filesInfo;
      expect(
        (await enrich(db, { inbox, signal: new AbortController().signal })).attachments,
      ).toEqual([expect.objectContaining({ name: "F1.txt", size: 1, mime: "text/plain" })]);
    } finally {
      f?.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("Slack Canvas share enrichment boundaries", () => {
  const canvasMarkers: JsonObject[] = [
    { filetype: "quip" },
    { mimetype: "application/vnd.slack-docs" },
    { filetype: "quip", mimetype: "application/vnd.slack-docs" },
  ];
  it.each(canvasMarkers)(
    "excludes Canvas metadata before sanitizing its file markers (%j)",
    async (markers) => {
      const { safeSlackFiles } = await import("@/server/integrations/slack/normalize");
      expect(
        safeSlackFiles([{ ...providerFile("FCANVAS"), ...markers }, providerFile("F1")]),
      ).toEqual([{ id: "F1", name: "F1.txt", size: 1, mimetype: "text/plain" }]);
    },
  );

  it("keeps the unavailable note for an ordinary file in the signed full twin", async () => {
    const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
      await import("../helpers/slack-core");
    const { integrationInboxDeliveries } = await import("@/server/db/schema");
    const { db, pglite } = await createTestDatabase();
    const message = slackCoreMessage({ files: [providerFile("F1")] });
    const f = await createSlackCoreHarness(db, {
      fake: {
        replies: { [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [message] },
        files: { F1: "file_not_found" },
      },
    });
    try {
      await f.receive(message, "EVUNAVAILABLEFULL");
      for (let pass = 0; pass < 4; pass++) {
        const [live] = await db.select().from(integrationInboxDeliveries);
        await f.inboxPass(live?.dueAt ? new Date(live.dueAt.getTime() + 1) : undefined);
      }
      const created = await f.createdTasks();
      expect(created).toHaveLength(1);
      expect(created[0]?.content).toContain("Attachment unavailable: F1.txt");
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });

  it.each([false, true])(
    "routes a Canvas share independently of its stored twin's file metadata (full=%s)",
    async (full) => {
      const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
        await import("../helpers/slack-core");
      const { integrationInboxDeliveries } = await import("@/server/db/schema");
      const { db, pglite } = await createTestDatabase();
      const file = {
        id: "FCANVAS",
        name: "Project plan",
        mimetype: "application/vnd.slack-docs",
        filetype: "quip",
        size: 0,
        url_private: "https://files.slack.com/files-pri/TC/FCANVAS/plan",
      };
      const poor = slackCoreMessage();
      const fetched = { ...poor, files: [file] };
      const f = await createSlackCoreHarness(db, {
        fake: {
          replies: {
            [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [
              { ...poor, files: [{ id: file.id }] },
            ],
          },
          files: { FCANVAS: file },
        },
      });
      try {
        await f.receive(full ? fetched : poor, "EVCANVAS");
        for (let pass = 0; pass < 4; pass++) {
          const [live] = await db.select().from(integrationInboxDeliveries);
          await f.inboxPass(live?.dueAt ? new Date(live.dueAt.getTime() + 1) : undefined);
        }
        const created = await f.createdTasks();
        expect(created).toHaveLength(1);
        expect(created[0]?.content).toBe("@unc implement the acceptance case");
        expect(created[0]?.content).not.toContain("Attachment unavailable");
        const [delivery] = await db.select().from(integrationInboxDeliveries);
        expect(delivery).toMatchObject({ status: "settled", decision: "created" });
        expect(f.client.callsTo("files.info")).toHaveLength(full ? 0 : 1);
        expect(delivery?.preparedOccurrence?.attachments).toEqual([]);
        expect(delivery?.preparedOccurrence?.payload).toMatchObject({ message: { files: [] } });
        expect(JSON.stringify(delivery?.preparedOccurrence)).not.toContain(
          "Attachment unavailable",
        );
        expect(JSON.stringify(delivery?.preparedOccurrence)).not.toContain("attachmentIssues");
      } finally {
        f.dispose();
        await destroyTestDatabase(pglite);
      }
    },
  );

  it("keeps malformed files.info shapes retryable, including mismatched Canvas identities", async () => {
    const { createSlackCoreHarness, slackCoreMessage, SLACK_CORE } =
      await import("../helpers/slack-core");
    const { createSlackOccurrenceEnricher } = await import("@/server/integrations/slack/enrich");
    const { normalizeSlackEvent } = await import("@/server/integrations/slack/normalize");
    const { inboxRowFromOccurrence } = await import("@/server/integrations/routing/admission");
    const { asSlackAccountIntegration } = await import("@/server/integrations/slack/client");
    const { db, pglite } = await createTestDatabase();
    const message = slackCoreMessage();
    const f = await createSlackCoreHarness(db, {
      fake: {
        replies: {
          [`${SLACK_CORE.channelId}:${SLACK_CORE.rootTs}`]: [
            { ...message, files: [providerFile("F1")] },
          ],
        },
      },
    });
    try {
      const occurrence = normalizeSlackEvent({
        integration: asSlackAccountIntegration(f.installation),
        payload: { event_id: "EMALFORMEDFILE", event: message },
      });
      if (!occurrence) throw new Error("file occurrence missing");
      const inbox = inboxRowFromOccurrence(occurrence, { kind: "slack_installation", frozen: {} });
      const enrich = createSlackOccurrenceEnricher(() => f.client);
      const malformedMetadata: JsonObject[] = [
        {},
        { id: "F1" },
        { ...providerFile("F1"), size: -1 },
        { id: "OTHER", filetype: "quip" },
        { filetype: "quip" },
      ];
      for (const metadata of malformedMetadata) {
        f.client.filesInfo = () => Promise.resolve(metadata);
        await expect(enrich(db, { inbox, signal: new AbortController().signal })).rejects.toThrow(
          "malformed_response",
        );
      }
    } finally {
      f.dispose();
      await destroyTestDatabase(pglite);
    }
  });
});

describe("inbound file external admission statements", () => {
  it("adds one read per reached files.info/download with no healthy writes or controls", async () => {
    const { instrumentPgliteStatements } = await import("../helpers/db");
    const { createSqlStatementCounter } = await import("../helpers/sql-budget");
    const { scaffoldTask } = await import("../helpers/fixtures");
    const { seedSlackAccountIntegration } = await import("../helpers/slack");
    const { loadSlackAccountIntegration } =
      await import("@/server/integrations/slack/provider-storage");
    const { wrapSlackInbound, ensureInboundFailureRegistry } =
      await import("@/server/integrations/routing/external-failure");
    const { db, pglite } = await createTestDatabase();
    const counter = createSqlStatementCounter();
    const restore = instrumentPgliteStatements(pglite, counter);
    try {
      const scaffold = await scaffoldTask(db);
      const seeded = await seedSlackAccountIntegration(db, scaffold);
      const integration = await loadSlackAccountIntegration(db, seeded.id);
      if (!integration) throw new Error("missing installation");
      ensureInboundFailureRegistry();
      const raw = createFakeSlackClient({
        files: { F1: providerFile("F1") },
        privateFiles: {
          [providerFile("F1").url_private_download]: {
            bytes: new Uint8Array([1]),
            contentType: "text/plain",
          },
        },
      });
      const client = wrapSlackInbound(db, raw, integration, "slack_inbound_file");
      for (const run of [
        () => client.filesInfo({ file: "F1" }),
        () =>
          client.downloadPrivateFile?.({
            url: providerFile("F1").url_private_download,
            maxBytes: 10,
          }),
      ]) {
        counter.reset();
        await run();
        expect(counter.counts()).toMatchObject({
          statements: 1,
          reads: 1,
          writes: 0,
          locks: 0,
          transactions: 0,
          commits: 0,
          rollbacks: 0,
          savepoints: 0,
          releases: 0,
        });
      }
    } finally {
      restore();
      await destroyTestDatabase(pglite);
    }
  });
});
