import { z } from "zod";
import {
  forgeAutomationChoicesSchema,
  storedForgeAutomationChoicesSchema,
} from "@/lib/forge-automation";

export const remoteForgeAutomationRefInput = z.strictObject({
  accountId: z.string().min(1).max(1024),
  projectId: z.string().min(1).max(1024),
  remoteId: z.string().min(1).max(1024),
});
export const disconnectRemoteForgeAutomationInput = remoteForgeAutomationRefInput.extend({
  expectedEpoch: z.string().min(1).max(1024),
});
export const connectRemoteForgeAutomationInput = disconnectRemoteForgeAutomationInput.extend({
  ...forgeAutomationChoicesSchema.shape,
  expectedAuthorityVersion: z.string().regex(/^[a-f0-9]{64}$/),
  expectedChoices: storedForgeAutomationChoicesSchema.optional(),
});
