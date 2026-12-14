import { z } from "zod";
import { installTaskHistoryTraversalGuard } from "@/lib/task-history-traversal";

// Disable Zod's dynamic-code probe before hydration; embeds enforce a nonce-only CSP.
z.config({ jitless: true });

// Runs before hydration, so this popstate listener is added before the one
// Next's app router adds in an effect (`lib/task-history-traversal.ts`).
installTaskHistoryTraversalGuard();
