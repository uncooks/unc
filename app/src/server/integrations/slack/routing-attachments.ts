import { RoutingDeferred, RoutingRefusal } from "../routing/settlement-errors";
import { wrapSlackInbound, ensureInboundFailureRegistry } from "../routing/external-failure";
import { randomUUID } from "node:crypto";
import { serverEnv } from "@/env/server";
import { getDb, type AppDb } from "@/server/db/client";
import { type AttachmentPreparer } from "@/server/integrations/routing/registry";
import { getFileStorage } from "@/server/storage";
import { abandonBlob, publishBlob, reserveBlob } from "@/server/storage/blobs";
import { normalizedMimeType, storedObjectHeaders } from "@/server/storage/serve";
import {
  asSlackAccountIntegration,
  defaultAccountSlackClientFactory,
  isAllowedSlackFileUrl,
  type AccountSlackClientFactory,
} from "./client";
import { parseSlackFiles, sanitizeSlackFilename } from "./files";
import { loadSlackAccountIntegration } from "./provider-storage";

const identityPart = /^[A-Za-z0-9_-]{1,255}$/;

/** Provider identity only: private download locations never enter a checkpoint. */
export function slackFileAttachmentRef(installationId: string, fileId: string): string {
  if (!identityPart.test(installationId) || !identityPart.test(fileId))
    throw new Error("slack_attachment_invalid");
  return `slack-file:${installationId}:${fileId}`;
}

export function parseSlackFileAttachmentRef(ref: string): {
  installationId: string;
  fileId: string;
} {
  const [prefix, installationId, fileId, extra] = ref.split(":");
  if (
    prefix !== "slack-file" ||
    !installationId ||
    !fileId ||
    extra !== undefined ||
    !identityPart.test(installationId) ||
    !identityPart.test(fileId)
  )
    throw new Error("slack_attachment_invalid");
  return { installationId, fileId };
}

export function createSlackAttachmentPreparer(
  db?: AppDb,
  clientFactory: AccountSlackClientFactory = defaultAccountSlackClientFactory,
): AttachmentPreparer {
  return {
    get policy() {
      return { maxBytes: serverEnv().UPLOADS_MAX_FILE_BYTES };
    },
    async prepare(descriptor) {
      const maxBytes = serverEnv().UPLOADS_MAX_FILE_BYTES;
      let reservationId: string | undefined;
      const root = db ?? getDb();
      try {
        const { installationId, fileId } = parseSlackFileAttachmentRef(descriptor.ref);
        const installation = await loadSlackAccountIntegration(root, installationId);
        if (
          installation?.disabledAt !== null ||
          installation.healthCheckedAt === null ||
          installation.healthError !== null
        )
          throw new Error("slack_attachment_unavailable");
        ensureInboundFailureRegistry();
        const client = wrapSlackInbound(
          root,
          clientFactory(asSlackAccountIntegration(installation)),
          installation,
          "slack_inbound_file",
        );
        const metadata = await client.filesInfo({ file: fileId });
        const [file] = parseSlackFiles([metadata]);
        if (
          !file ||
          file.externalFileId !== fileId ||
          !isAllowedSlackFileUrl(file.downloadUrl) ||
          !Number.isSafeInteger(descriptor.size) ||
          descriptor.size < 0 ||
          file.sizeBytes !== descriptor.size ||
          file.sizeBytes > maxBytes ||
          file.mimeType !== descriptor.mime ||
          normalizedMimeType(descriptor.mime) !== descriptor.mime ||
          sanitizeSlackFilename(descriptor.name) !== descriptor.name ||
          !client.downloadPrivateFile
        )
          throw new Error("slack_attachment_invalid");
        const downloaded = await client.downloadPrivateFile({
          url: file.downloadUrl,
          declaredSize: file.sizeBytes,
          maxBytes,
        });
        if (
          downloaded.bytes.byteLength !== file.sizeBytes ||
          downloaded.bytes.byteLength > maxBytes ||
          (downloaded.contentType !== undefined &&
            normalizedMimeType(downloaded.contentType) !== file.mimeType)
        )
          throw new Error("slack_attachment_invalid");
        const storage = getFileStorage();
        const blob = await reserveBlob(root, {
          backend: storage.backend,
          kind: "slack-staging",
          key: `slack-staging/routing/${randomUUID()}`,
        });
        reservationId = blob.id;
        const stored = await storage.put(blob.objectKey, Buffer.from(downloaded.bytes), {
          contentLength: file.sizeBytes,
          headers: storedObjectHeaders("upload", {
            filename: descriptor.name,
            mimeType: file.mimeType,
          }),
        });
        await root.transaction((tx) => publishBlob(tx, blob.id, stored));
        return { storageKey: blob.objectKey };
      } catch (error) {
        if (reservationId) await abandonBlob(root, reservationId).catch(() => undefined);
        // Provider errors may contain private locations or credentials.
        if (error instanceof RoutingDeferred || error instanceof RoutingRefusal) throw error;
        throw new Error("slack_attachment_preparation_failed");
      }
    },
  };
}
