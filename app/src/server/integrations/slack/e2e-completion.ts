import { e2eFixturesEnabled } from "@/lib/e2e-mode";
import { flushBackgroundWork } from "@/server/engine/background";
import type { SlackCompletionObserver } from "./ingress";

interface Entry {
  integrationId: string;
  userId: string;
  state: "armed" | "held" | "running" | "completed" | "failed";
  gate: Promise<void>;
  release: () => void;
  done: Promise<void>;
  finish: () => void;
}
const global = globalThis as { __slackE2eCompletion?: Map<string, Entry> };
const entries = (global.__slackE2eCompletion ??= new Map<string, Entry>());

export async function controlSlackCompletion(args: {
  requestId: string;
  integrationId: string;
  userId: string;
  operation: "arm" | "inspect" | "release" | "delete";
  held?: boolean;
}) {
  if (!e2eFixturesEnabled()) throw new Error("E2E only");
  if (args.operation === "arm") {
    if (entries.has(args.requestId)) throw new Error("Correlation already armed");
    const gate = Promise.withResolvers<undefined>();
    const done = Promise.withResolvers<undefined>();
    entries.set(args.requestId, {
      integrationId: args.integrationId,
      userId: args.userId,
      state: "armed",
      gate: gate.promise,
      release: () => {
        gate.resolve(undefined);
      },
      done: done.promise,
      finish: () => {
        done.resolve(undefined);
      },
    });
    if (!args.held) gate.resolve(undefined);
  }
  const entry = entries.get(args.requestId);
  if (!entry || entry.integrationId !== args.integrationId || entry.userId !== args.userId) {
    throw new Error("Unknown correlation");
  }
  if (args.operation === "release") {
    entry.release();
    await entry.done;
  }
  if (args.operation === "delete") {
    entry.release();
    if (entry.state !== "armed") await entry.done;
    entries.delete(args.requestId);
  }
  return { state: entry.state };
}

export function slackCompletionObserver(
  request: Request,
  integrationId: string,
): SlackCompletionObserver | undefined {
  if (!e2eFixturesEnabled()) return;
  const id = request.headers.get("x-unc-e2e-completion");
  const entry = id ? entries.get(id) : undefined;
  if (!entry || entry.integrationId !== integrationId || entry.state !== "armed") return;
  // Claim once so duplicate requests cannot complete another callback's witness.
  entry.state = "held";
  return {
    before: async () => {
      await entry.gate;
      entry.state = "running";
    },
    complete: async (failed) => {
      // Drain the registry in the processor's route bundle before releasing the witness.
      await flushBackgroundWork();
      entry.state = failed ? "failed" : "completed";
      entry.finish();
    },
  };
}
