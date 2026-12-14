import { randomUUID } from "node:crypto";
import { z } from "zod";
import { ReplicaUnavailableError, type ReplicaTransport } from "@/server/replica/transport";
import type { PreviewService } from "./host";

export const PREVIEW_START_MS = 15_000;
export const PREVIEW_OWNER_MS = 15_000;
export const PREVIEW_VIEWER_MS = 120_000;
export const PREVIEW_RENEW_MS = 30_000;
export const PREVIEW_PONG_TIMEOUT_MS = 60_000;
const viewerSchema = z.object({
  userId: z.string(),
  expiresAt: z.number(),
  connection: z.string().nullable(),
});
export const previewRecordSchema = z.object({
  agentId: z.string(),
  service: z.enum(["dev-server", "playwright"]),
  runtimeId: z.string(),
  tunnelId: z.string(),
  attempt: z.string(),
  deadline: z.number(),
  phase: z.enum(["starting", "registering", "ready", "stopping"]),
  replica: z.string().nullable(),
  socketToken: z.string().nullable(),
  ownerExpiresAt: z.number(),
  viewers: z.record(z.string(), viewerSchema),
  hadViewers: z.boolean(),
});
export type PreviewRecord = z.infer<typeof previewRecordSchema>;
export type PreviewIdentity = Pick<PreviewRecord, "agentId" | "service" | "tunnelId" | "attempt">;
const key = (agentId: string, service: PreviewService) => `preview:${agentId}:${service}`;
export function samePreview(a: PreviewIdentity, b: PreviewIdentity): boolean {
  return (
    a.agentId === b.agentId &&
    a.service === b.service &&
    a.tunnelId === b.tunnelId &&
    a.attempt === b.attempt
  );
}
export function samePreviewSocket(a: PreviewRecord, b: PreviewRecord): boolean {
  return samePreview(a, b) && a.replica === b.replica && a.socketToken === b.socketToken;
}

/** A service record contains its viewer set, so registration and teardown share one CAS. */
export class PreviewState {
  private readonly local = new Map<string, { raw: string; expires: number }>();
  constructor(private readonly transport: ReplicaTransport) {}
  async now(): Promise<number> {
    if (this.transport.enabled && !this.transport.isReady) throw new ReplicaUnavailableError();
    return this.transport.io ? this.transport.io.time() : Date.now();
  }
  private async raw(key: string): Promise<string | null> {
    if (this.transport.enabled && !this.transport.isReady) throw new ReplicaUnavailableError();
    if (this.transport.io) return this.transport.io.read(key);
    const row = this.local.get(key);
    return row && row.expires > Date.now() ? row.raw : null;
  }
  private async compare(
    key: string,
    old: string | null,
    value: PreviewRecord | null,
    now: number,
    validUntil?: number,
  ): Promise<boolean> {
    const raw = value === null ? null : JSON.stringify(value);
    const expires = value?.ownerExpiresAt ?? now + 1;
    if (this.transport.io)
      return this.transport.io.compare(
        key,
        old,
        raw,
        Math.max(1, Math.ceil(expires - now)),
        validUntil ?? value?.ownerExpiresAt,
      );
    if (validUntil !== undefined && Date.now() >= validUntil) return false;
    const row = this.local.get(key);
    if ((row && row.expires > Date.now() ? row.raw : null) !== old) return false;
    if (raw === null) this.local.delete(key);
    else this.local.set(key, { raw, expires });
    return true;
  }
  async read(agentId: string, service: PreviewService): Promise<PreviewRecord | null> {
    const raw = await this.raw(key(agentId, service));
    if (raw === null) return null;
    const record = previewRecordSchema.parse(JSON.parse(raw));
    return record.ownerExpiresAt > (await this.now()) ? record : null;
  }
  private async change(
    agentId: string,
    service: PreviewService,
    update: (record: PreviewRecord | null, now: number) => PreviewRecord | null | undefined,
    validity?: (record: PreviewRecord) => number,
  ): Promise<PreviewRecord | null | undefined> {
    for (let retry = 0; retry < 64; retry++) {
      const raw = await this.raw(key(agentId, service));
      const record = raw === null ? null : previewRecordSchema.parse(JSON.parse(raw));
      const now = await this.now();
      const next = update(record, now);
      if (next === undefined) return undefined;
      const validUntil = record ? validity?.(record) : undefined;
      if (validUntil !== undefined && now >= validUntil) return undefined;
      if (await this.compare(key(agentId, service), raw, next, now, validUntil)) return next;
    }
    throw new Error("Preview ownership contention");
  }
  async begin(
    agentId: string,
    service: PreviewService,
    runtimeId: string,
  ): Promise<{ record: PreviewRecord; created: boolean }> {
    const attempt = randomUUID();
    const result = await this.change(agentId, service, (record, now) => {
      if (record && record.ownerExpiresAt > now) return undefined;
      return {
        agentId,
        service,
        runtimeId,
        tunnelId: randomUUID(),
        attempt,
        deadline: now + PREVIEW_START_MS,
        phase: "starting",
        replica: null,
        socketToken: null,
        ownerExpiresAt: now + PREVIEW_START_MS,
        viewers: {},
        hadViewers: false,
      };
    });
    const record = result ?? (await this.read(agentId, service));
    if (!record) return this.begin(agentId, service, runtimeId);
    return { record, created: record.attempt === attempt };
  }
  async admit(identity: PreviewIdentity): Promise<PreviewRecord | null> {
    return (
      (await this.change(
        identity.agentId,
        identity.service,
        (record, now) => {
          if (
            !record ||
            !samePreview(record, identity) ||
            record.phase !== "starting" ||
            record.deadline <= now
          )
            return undefined;
          return {
            ...record,
            phase: "registering",
            replica: this.transport.id,
            socketToken: randomUUID(),
          };
        },
        (record) => record.deadline,
      )) ?? null
    );
  }
  async ready(owner: PreviewRecord): Promise<PreviewRecord | null> {
    return (
      (await this.change(
        owner.agentId,
        owner.service,
        (record, now) => {
          if (
            !record ||
            !samePreviewSocket(record, owner) ||
            record.phase !== "registering" ||
            record.deadline <= now
          )
            return undefined;
          return { ...record, phase: "ready", ownerExpiresAt: now + PREVIEW_OWNER_MS };
        },
        (record) => record.deadline,
      )) ?? null
    );
  }
  async refresh(owner: PreviewRecord): Promise<boolean> {
    return Boolean(
      await this.change(
        owner.agentId,
        owner.service,
        (record, now) => {
          if (!record || !samePreviewSocket(record, owner) || record.phase !== "ready")
            return undefined;
          return { ...record, ownerExpiresAt: now + PREVIEW_OWNER_MS };
        },
        (record) => record.ownerExpiresAt,
      ),
    );
  }
  async cancel(identity: PreviewIdentity): Promise<void> {
    await this.change(identity.agentId, identity.service, (record) =>
      record &&
      samePreview(record, identity) &&
      (record.phase === "starting" || record.phase === "registering")
        ? null
        : undefined,
    );
  }
  async disconnected(owner: PreviewRecord): Promise<void> {
    await this.change(owner.agentId, owner.service, (record) =>
      record && samePreviewSocket(record, owner) && record.phase !== "stopping" ? null : undefined,
    );
  }
  async remove(owner: PreviewRecord): Promise<void> {
    await this.change(owner.agentId, owner.service, (record) =>
      record && samePreviewSocket(record, owner) ? null : undefined,
    );
  }
  async addViewer(owner: PreviewRecord, userId: string, sessionId: string): Promise<boolean> {
    return Boolean(
      await this.change(
        owner.agentId,
        owner.service,
        (record, now) => {
          if (!record || !samePreviewSocket(record, owner) || record.phase !== "ready")
            return undefined;
          const viewers = this.liveViewers(record, now);
          if (Object.keys(viewers).length >= 1024)
            throw new Error("Preview viewer capacity exceeded");
          viewers[sessionId] = { userId, expiresAt: now + PREVIEW_VIEWER_MS, connection: null };
          return { ...record, viewers, hadViewers: true };
        },
        (record) => record.ownerExpiresAt,
      ),
    );
  }
  private liveViewers(record: PreviewRecord, now: number): PreviewRecord["viewers"] {
    return Object.fromEntries(
      Object.entries(record.viewers).filter(([, viewer]) => viewer.expiresAt > now),
    );
  }
  async bindViewer(
    agentId: string,
    service: PreviewService,
    sessionId: string,
    userId: string,
    connection: string,
  ): Promise<PreviewRecord | null> {
    return (
      (await this.change(
        agentId,
        service,
        (record, now) => {
          const viewer = record?.viewers[sessionId];
          if (
            record?.phase !== "ready" ||
            !viewer ||
            viewer.userId !== userId ||
            viewer.expiresAt <= now
          )
            return undefined;
          return {
            ...record,
            viewers: { ...this.liveViewers(record, now), [sessionId]: { ...viewer, connection } },
          };
        },
        (record) => Math.min(record.ownerExpiresAt, record.viewers[sessionId]?.expiresAt ?? 0),
      )) ?? null
    );
  }
  async renewViewer(
    owner: PreviewRecord,
    sessionId: string,
    userId: string,
    connection: string,
  ): Promise<boolean> {
    return Boolean(
      await this.change(
        owner.agentId,
        owner.service,
        (record, now) => {
          const viewer = record?.viewers[sessionId];
          if (
            !record ||
            !samePreviewSocket(record, owner) ||
            record.phase !== "ready" ||
            !viewer ||
            viewer.userId !== userId ||
            viewer.connection !== connection ||
            viewer.expiresAt <= now
          )
            return undefined;
          return {
            ...record,
            viewers: {
              ...this.liveViewers(record, now),
              [sessionId]: { ...viewer, expiresAt: now + PREVIEW_VIEWER_MS },
            },
          };
        },
        (record) => Math.min(record.ownerExpiresAt, record.viewers[sessionId]?.expiresAt ?? 0),
      ),
    );
  }
  /** Unknown closes have no teardown authority. A sweep may claim only a tunnel that had viewers. */
  async closeViewer(
    agentId: string,
    service: PreviewService,
    sessionId?: string,
    userId?: string,
  ): Promise<PreviewRecord | null> {
    const next = await this.change(
      agentId,
      service,
      (record, now) => {
        if (record?.phase !== "ready") return undefined;
        const viewer = sessionId === undefined ? undefined : record.viewers[sessionId];
        if (sessionId !== undefined && (!viewer || viewer.userId !== userId)) return undefined;
        const viewers = this.liveViewers(record, now);
        if (sessionId !== undefined) Reflect.deleteProperty(viewers, sessionId);
        const empty = record.hadViewers && Object.keys(viewers).length === 0;
        return { ...record, viewers, phase: empty ? "stopping" : "ready" };
      },
      (record) => record.ownerExpiresAt,
    );
    return next?.phase === "stopping" ? next : null;
  }
  async records(): Promise<PreviewRecord[]> {
    const keys = this.transport.io
      ? await this.transport.io.keys("preview:")
      : [...this.local.keys()];
    const rows = await Promise.all(
      keys.map(async (key) => {
        const raw = await this.raw(key);
        return raw === null ? null : previewRecordSchema.parse(JSON.parse(raw));
      }),
    );
    return rows.filter((row) => row !== null);
  }
}
