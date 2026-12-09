import type { WireframeDocument } from "@/lib/wireframe/model";

export interface WireframeCaptureRenderRequest {
  document: WireframeDocument;
  expiresAt: number;
}

interface WireframeCaptureRegistryGlobal {
  __uncWireframeCaptureRenders?: Map<string, WireframeCaptureRenderRequest>;
}

const registryGlobal = globalThis as typeof globalThis & WireframeCaptureRegistryGlobal;

function registry(): Map<string, WireframeCaptureRenderRequest> {
  registryGlobal.__uncWireframeCaptureRenders ??= new Map();
  return registryGlobal.__uncWireframeCaptureRenders;
}

export function registerWireframeCaptureRender(
  token: string,
  request: WireframeCaptureRenderRequest,
): void {
  registry().set(token, request);
}

export function getWireframeCaptureRender(token: string): WireframeCaptureRenderRequest | null {
  const request = registry().get(token);
  if (!request) return null;
  if (request.expiresAt <= Date.now()) {
    registry().delete(token);
    return null;
  }
  return request;
}

export function deleteWireframeCaptureRender(token: string): void {
  registry().delete(token);
}
