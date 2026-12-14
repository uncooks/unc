import { e2eFixturesEnabled } from "@/lib/e2e-mode";

/** E2E effect holds apply before admission and survive module re-evaluation. */
const key = Symbol.for("unc.e2e.chat-routing-holds");
const globalState = globalThis as typeof globalThis & { [key]?: Set<string> };
const holds = (globalState[key] ??= new Set<string>());
export function holdChatMentionRouting(taskId: string, held: boolean): void {
  if (!e2eFixturesEnabled())
    throw new Error("Chat routing holds require an e2e server (E2E_DB=pglite|postgres)");
  if (held) holds.add(taskId);
  else holds.delete(taskId);
}
export function heldChatRoutingTasks(): string[] {
  return e2eFixturesEnabled() ? [...holds] : [];
}
