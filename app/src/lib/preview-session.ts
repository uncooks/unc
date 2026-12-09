import { createWsChannel, type WsChannel, type WsChannelSocket } from "./ws-channel";

export interface PreviewSession {
  url: string;
  sessionId: string;
}
export interface PreviewSessionState {
  iframeUrl: string | null;
  errorMsg: string | null;
  pending: boolean;
}
export interface PreviewSessionOptions<S extends WsChannelSocket> {
  agentId: number;
  service: "dev-server" | "playwright";
  create(): Promise<PreviewSession>;
  close(sessionId: string): void;
  socketUrl(): string;
  createSocket(url: string): S;
  changed(state: PreviewSessionState): void;
}

/** One dialog owns one registration and its reconnecting liveness channel. */
export function createPreviewSessionLifecycle<S extends WsChannelSocket>(
  options: PreviewSessionOptions<S>,
) {
  const lifecycle = { disposed: false };
  const isDisposed = () => lifecycle.disposed;
  let session: PreviewSession | null = null;
  let channel: WsChannel<S> | null = null;
  let creating = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const state: PreviewSessionState = { iframeUrl: null, errorMsg: null, pending: true };
  const publish = () => {
    if (!isDisposed()) options.changed({ ...state });
  };
  const create = async (recovery: boolean) => {
    if (isDisposed() || creating) return;
    creating = true;
    channel?.dispose();
    channel = null;
    if (session) options.close(session.sessionId);
    session = null;
    state.pending = true;
    state.errorMsg = null;
    publish();
    try {
      const opened = await options.create();
      if (isDisposed()) {
        options.close(opened.sessionId);
        return;
      }
      session = opened;
      state.iframeUrl = opened.url;
      state.pending = false;
      publish();
      channel = createWsChannel({
        url: () => {
          const url = new URL(options.socketUrl());
          url.searchParams.set("agentId", String(options.agentId));
          url.searchParams.set("service", options.service);
          url.searchParams.set("sessionId", opened.sessionId);
          return url.toString();
        },
        createSocket: (url) => options.createSocket(url),
        watchdogMs: 75_000,
        onMessage: () => {
          /* Renewal acknowledgements feed the channel watchdog. */
        },
        onDisconnect: (code) => {
          if (isDisposed()) return null;
          if (code === 1008) {
            state.errorMsg = "Preview authorization expired";
            publish();
            return null;
          }
          if (code === 4004) {
            void create(true);
            return null;
          }
          return 2000;
        },
      });
      channel.start();
    } catch (error) {
      state.pending = false;
      const message = error instanceof Error ? error.message : String(error);
      state.errorMsg = /preview not configured|preview_base_host/i.test(message)
        ? "Preview is not configured on this instance. Ask your admin to set PREVIEW_BASE_HOST."
        : message;
      publish();
      if (recovery && !isDisposed())
        retry = setTimeout(() => {
          void create(true);
        }, 2000);
    } finally {
      creating = false;
    }
  };
  return {
    start() {
      void create(false);
    },
    dispose() {
      lifecycle.disposed = true;
      clearTimeout(retry);
      channel?.dispose();
      channel = null;
      if (session) options.close(session.sessionId);
      session = null;
    },
  };
}
