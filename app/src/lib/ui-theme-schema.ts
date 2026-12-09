import { z } from "zod";
import {
  SUBMIT_SHORTCUTS,
  TASK_CHAT_MODES,
  UI_THEMES,
  UI_VALIDATION_EFFORTS,
} from "@/lib/ui-theme";

/** Wire validation for `user.updateUiPrefs`. Kept out of `lib/ui-theme` so that
 *  module stays zod-free — it is reachable from the signed-out routes through
 *  the shared defaults, and zod is not worth shipping there. */
export const uiPrefsInputSchema = z.object({
  theme: z.enum(UI_THEMES).optional(),
  darkMode: z.enum(["light", "dark", "system"]).optional(),
  chatVerbose: z.boolean().optional(),
  taskChatMode: z.enum(TASK_CHAT_MODES).optional(),
  validationEffort: z.enum(UI_VALIDATION_EFFORTS).optional(),
  submitShortcut: z.enum(SUBMIT_SHORTCUTS).optional(),
  uncover: z.boolean().optional(),
});
