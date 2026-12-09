// Must stay first: it gives the import graph below the `document` it touches at load.
import "@/lib/diff-tokenize.worker-env";
import type { WorkerReply, WorkerRequest } from "@/lib/diff-token-queue";
import { tokenizeHunks } from "@/lib/diff-tokenize";

/**
 * Tokenizes one diff per message, off the main thread. `DiffTokenQueue` sends
 * the next job only after this one answers.
 */
self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const { id, request } = event.data;
  // `tokenizeHunks` already degrades a throw to null; the reply must go out
  // either way, or the queue waits on this job forever.
  const tokens = tokenizeHunks(request.hunks, {
    path: request.path,
    oldSource: request.oldSource,
  });
  const reply: WorkerReply = { id, tokens };
  self.postMessage(reply);
};
