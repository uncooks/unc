import { parseUserSignalFrameJson, type UserSignal } from "@/lib/user-event-wire";

export function parseUserSignalJson(text: string): UserSignal | null {
  const frame = parseUserSignalFrameJson(text);
  return frame.kind === "signal" ? frame.signal : null;
}
