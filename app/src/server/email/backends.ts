import { lookup } from "node:dns";
import net from "node:net";
import nodemailer from "nodemailer";
import { serverEnv, type ServerEnv } from "@/env/server";
import { EmailDisabledError, EmailSendError, type EmailMessage, type EmailSender } from "./sender";

export type EmailBackendFactory = (env: ServerEnv) => EmailSender;

interface EmailBackendState {
  factories: Map<string, EmailBackendFactory>;
  instances: Map<string, EmailSender>;
  sink: LoggedEmail[];
}

export interface LoggedEmail extends EmailMessage {
  sentAt: Date;
}

const LOG_SINK_LIMIT = 500;
const SMTP_CONNECTION_TIMEOUT_MS = 30_000;
const SMTP_GREETING_TIMEOUT_MS = 30_000;
const SMTP_SOCKET_TIMEOUT_MS = 60_000;
const SMTP_DNS_TIMEOUT_MS = 5_000;
export const SMTP_SEND_TIMEOUT_MS = 120_000;

/**
 * `server.ts` (tsx) and the Next bundle load separate copies of this module:
 * the scheduler sends from the first, e2e routes read the sink from the second.
 * Both see one registry and one sink through globalThis.
 */
const STATE_KEY = Symbol.for("unc.email.backends");

function state(): EmailBackendState {
  const holder = globalThis as { [STATE_KEY]?: EmailBackendState };
  holder[STATE_KEY] ??= { factories: new Map(), instances: new Map(), sink: [] };
  const current = holder[STATE_KEY];
  for (const [name, factory] of BUILT_IN_BACKENDS)
    if (!current.factories.has(name)) current.factories.set(name, factory);
  return current;
}

const noneSender: EmailSender = {
  send: () => Promise.reject(new EmailDisabledError()),
};

const logSender: EmailSender = {
  send: (message) => {
    const sink = state().sink;
    sink.push({ ...message, sentAt: new Date() });
    if (sink.length > LOG_SINK_LIMIT) sink.splice(0, sink.length - LOG_SINK_LIMIT);
    console.info("[email:log]", {
      to: message.to,
      subject: message.subject,
      tag: message.tag,
      idempotencyKey: message.idempotencyKey,
      text: message.text,
    });
    return Promise.resolve();
  },
};

function fromDomain(from: string): string {
  const address = /<([^>]+)>/.exec(from)?.[1] ?? from;
  return /@([^@\s]+)$/.exec(address.trim())?.[1]?.toLowerCase() ?? "localhost";
}

/** Preserve the DNS budget when providing Nodemailer with an owned TCP socket. */
const smtpLookup: net.LookupFunction = (hostname, options, callback) => {
  let settled = false;
  const timer = setTimeout(() => {
    settled = true;
    callback(new Error(`SMTP DNS lookup exceeded ${String(SMTP_DNS_TIMEOUT_MS)}ms`), "", 0);
  }, SMTP_DNS_TIMEOUT_MS);
  timer.unref();
  lookup(hostname, options, (error, address, family) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    callback(error, address, family);
  });
};

function createSmtpSender(env: ServerEnv): EmailSender {
  const from = env.EMAIL_FROM;
  if (!from || !env.SMTP_HOST) throw new Error("SMTP email configuration is incomplete");
  const secure =
    env.SMTP_SECURE === undefined
      ? env.SMTP_PORT === 465
      : env.SMTP_SECURE === "true" || env.SMTP_SECURE === "1";
  const options = {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure,
    auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASSWORD ?? "" } : undefined,
    connectionTimeout: SMTP_CONNECTION_TIMEOUT_MS,
    greetingTimeout: SMTP_GREETING_TIMEOUT_MS,
    socketTimeout: SMTP_SOCKET_TIMEOUT_MS,
    dnsTimeout: SMTP_DNS_TIMEOUT_MS,
  };
  const domain = fromDomain(from);
  return {
    send: async (message) => {
      // Each send owns its socket, including across implicit TLS and STARTTLS.
      // Nodemailer's non-pooled transport.close() does not cancel active sends.
      const controller = new AbortController();
      const transport = nodemailer.createTransport({
        ...options,
        getSocket: (_options, callback) => {
          if (controller.signal.aborted) {
            callback(new Error("SMTP sendMail aborted before connection"));
            return;
          }
          const socket = net.createConnection({
            host: options.host,
            port: options.port,
            signal: controller.signal,
            lookup: smtpLookup,
          });
          const connectTimer = setTimeout(() => {
            socket.destroy(
              new Error(`SMTP connection exceeded ${String(SMTP_CONNECTION_TIMEOUT_MS)}ms`),
            );
          }, SMTP_CONNECTION_TIMEOUT_MS);
          connectTimer.unref();
          const onError = (error: Error) => {
            clearTimeout(connectTimer);
            callback(error);
          };
          socket.once("error", onError);
          socket.once("close", () => {
            clearTimeout(connectTimer);
          });
          socket.once("connect", () => {
            clearTimeout(connectTimer);
            socket.removeListener("error", onError);
            callback(null, { connection: socket });
          });
        },
      });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const deadline = new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`SMTP sendMail exceeded ${String(SMTP_SEND_TIMEOUT_MS)}ms`));
            controller.abort();
            transport.close();
          }, SMTP_SEND_TIMEOUT_MS);
          timer.unref();
        });
        await Promise.race([
          transport.sendMail({
            from,
            to: message.to,
            subject: message.subject,
            html: message.html,
            text: message.text,
            // A retried row reuses its Message-ID, so receiving servers and
            // clients can collapse a duplicate after an ambiguous failure.
            messageId: `<${message.idempotencyKey}@${domain}>`,
            headers: { "X-Unc-Tag": message.tag },
          }),
          deadline,
        ]);
      } catch (error) {
        const code =
          error && typeof error === "object" && "responseCode" in error
            ? Number(error.responseCode)
            : NaN;
        throw new EmailSendError(error instanceof Error ? error.message : "SMTP send failed", {
          permanent: code >= 500 && code < 600,
          cause: error instanceof Error ? error : undefined,
        });
      } finally {
        clearTimeout(timer);
        controller.abort();
        transport.close();
      }
    },
  };
}

const BUILT_IN_BACKENDS: ReadonlyMap<string, EmailBackendFactory> = new Map([
  ["none", () => noneSender],
  ["log", () => logSender],
  ["smtp", createSmtpSender],
]);

/**
 * @public Downstream builds call this from server.ts.
 * Adds a backend selectable by `EMAIL_BACKEND=<name>`. Downstream builds call
 * this from `server.ts` before `assertEmailBackend()`.
 */
export function registerEmailBackend(name: string, factory: EmailBackendFactory): void {
  if (!/^[a-z][a-z0-9-]{0,63}$/.test(name)) throw new Error(`Invalid email backend name ${name}`);
  const current = state();
  current.factories.set(name, factory);
  current.instances.delete(name);
}

/** True unless `EMAIL_BACKEND=none`; email-dependent features check this. */
export function emailEnabled(): boolean {
  return serverEnv().EMAIL_BACKEND !== "none";
}

export function getEmailSender(backend: string = serverEnv().EMAIL_BACKEND): EmailSender {
  const current = state();
  const existing = current.instances.get(backend);
  if (existing) return existing;
  const factory = current.factories.get(backend);
  if (!factory) throw new Error(`Unknown EMAIL_BACKEND "${backend}"`);
  const sender = factory(serverEnv());
  current.instances.set(backend, sender);
  return sender;
}

/** Startup check: the configured backend exists and its configuration builds. */
export function assertEmailBackend(): void {
  getEmailSender();
}

/** Messages delivered by the `log` backend, oldest first. */
export function readSentEmails(filter: { to?: string; tag?: string } = {}): LoggedEmail[] {
  const to = filter.to?.toLowerCase();
  return state().sink.filter(
    (message) =>
      (to === undefined || message.to.toLowerCase() === to) &&
      (filter.tag === undefined || message.tag === filter.tag),
  );
}

export function clearSentEmails(): void {
  state().sink.length = 0;
}

/** Tests: drop cached senders so a changed env builds fresh ones. */
export function resetEmailSendersForTests(): void {
  state().instances.clear();
}
