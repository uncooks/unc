import { createHash, createHmac } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

type Fetch = typeof fetch;

export interface ReplayOutput {
  ok: boolean;
  requestBytes: number;
  requestSha256: string;
  payloadBytes: number;
  payloadSha256: string;
  answerCharacters: number;
  callbackValid: boolean;
  metadataPresent: boolean;
  actorPresent: boolean;
  identicalPayloadBytes: boolean;
  firstStatus: number;
  retryStatus: number;
  retryNum: number;
  retryReason: string;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function localEndpoint(baseUrl: string, integrationId: string): string {
  const url = new URL(baseUrl);
  if (url.protocol !== "http:" || !["127.0.0.1", "localhost"].includes(url.hostname)) {
    throw new Error("base URL must be local HTTP");
  }
  if (!integrationId || /[/?#]/.test(integrationId)) throw new Error("invalid integration id");
  url.pathname = `/api/integrations/slack/${encodeURIComponent(integrationId)}/interactivity`;
  url.search = "";
  url.hash = "";
  return url.toString();
}

function inspectPayload(raw: string): { answerCharacters: number } {
  const payload = JSON.parse(raw) as {
    type?: string;
    user?: { id?: string };
    view?: {
      callback_id?: string;
      private_metadata?: string;
      state?: { values?: Record<string, Record<string, { type?: string; value?: string }>> };
    };
  };
  const view = payload.view;
  if (payload.type !== "view_submission" || view?.callback_id !== "unc_ask_user") {
    throw new Error("not an ask_user view_submission");
  }
  if (!payload.user?.id) throw new Error("missing actor identity");
  if (!view.private_metadata) throw new Error("missing private metadata");
  const metadata = JSON.parse(view.private_metadata) as { v?: number; tok?: string };
  if (metadata.v !== 1 || !metadata.tok) throw new Error("invalid private metadata");
  const answers = Object.values(view.state?.values ?? {}).flatMap((block) => Object.values(block));
  const textInputs = answers.filter((entry) => entry.type === "plain_text_input");
  const textInput = textInputs[0];
  if (textInputs.length !== 1 || typeof textInput?.value !== "string") {
    throw new Error("expected exactly one text action");
  }
  const answerCharacters = Array.from(textInput.value).length;
  if (answerCharacters !== 3001) throw new Error("answer must contain exactly 3001 characters");
  return { answerCharacters };
}

export async function replayViewSubmission(args: {
  baseUrl: string;
  integrationId: string;
  fixturePath: string;
  signingSecret: string;
  fetchImpl?: Fetch;
  now?: () => number;
}): Promise<ReplayOutput> {
  const payloadRaw = await readFile(args.fixturePath, "utf8");
  const inspected = inspectPayload(payloadRaw);
  const body = new URLSearchParams({ payload: payloadRaw }).toString();
  const endpoint = localEndpoint(args.baseUrl, args.integrationId);
  const send = async (retry: boolean): Promise<Response> => {
    const timestamp = String(Math.floor((args.now?.() ?? Date.now()) / 1000));
    const signature = `v0=${createHmac("sha256", args.signingSecret).update(`v0:${timestamp}:${body}`).digest("hex")}`;
    return (args.fetchImpl ?? fetch)(endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "x-slack-request-timestamp": timestamp,
        "x-slack-signature": signature,
        ...(retry ? { "x-slack-retry-num": "1", "x-slack-retry-reason": "http_timeout" } : {}),
      },
      body,
    });
  };
  const first = await send(false);
  const retry = await send(true);
  return {
    ok: first.ok && retry.ok,
    requestBytes: Buffer.byteLength(body),
    requestSha256: sha256(body),
    payloadBytes: Buffer.byteLength(payloadRaw),
    payloadSha256: sha256(payloadRaw),
    answerCharacters: inspected.answerCharacters,
    callbackValid: true,
    metadataPresent: true,
    actorPresent: true,
    identicalPayloadBytes: true,
    firstStatus: first.status,
    retryStatus: retry.status,
    retryNum: 1,
    retryReason: "http_timeout",
  };
}

function flag(argv: string[], name: string): string {
  const index = argv.indexOf(name);
  const value = argv[index + 1];
  if (index < 0 || !value || argv.slice(index + 1).includes(name))
    throw new Error(`missing or duplicate ${name}`);
  return value;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.length !== 6) throw new Error("expected --base-url, --integration-id, and --fixture");
  const signingSecret = process.env.SLACK_SIGNING_SECRET;
  if (!signingSecret) throw new Error("SLACK_SIGNING_SECRET is required");
  const output = await replayViewSubmission({
    baseUrl: flag(argv, "--base-url"),
    integrationId: flag(argv, "--integration-id"),
    fixturePath: flag(argv, "--fixture"),
    signingSecret,
  });
  process.stdout.write(`${JSON.stringify(output)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(() => {
    process.stderr.write("view_submission replay failed\n");
    process.exitCode = 1;
  });
}
