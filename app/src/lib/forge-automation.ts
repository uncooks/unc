import { z } from "zod";

export const forgeAutomationChoicesSchema = z.strictObject({
  runtimeId: z.string().min(1, "Choose a runtime"),
  implementWorkflowId: z.string().min(1, "Choose a code workflow"),
  converseWorkflowId: z.string().min(1, "Choose a conversation workflow"),
  runAsUserId: z.string().min(1, "Choose a member"),
});
export const storedForgeAutomationChoicesSchema = forgeAutomationChoicesSchema.extend({
  runtimeId: forgeAutomationChoicesSchema.shape.runtimeId.nullable(),
});

export const forgeAutomationSchema = storedForgeAutomationChoicesSchema.extend({
  provider: z.enum(["github", "gitlab"]),
  connectionKey: z.string().min(1),
  host: z.string().min(1),
  repositoryId: z.string().regex(/^[1-9][0-9]{0,19}$/),
});
export type ForgeAutomation = z.infer<typeof forgeAutomationSchema>;
export type StoredForgeAutomationChoices = z.infer<typeof storedForgeAutomationChoicesSchema>;
export type ForgeAutomationChoices = z.infer<typeof forgeAutomationChoicesSchema>;

/** Automation activation is scoped to the exact selected repository authority. */
export function applicableForgeAutomation(
  saved: ForgeAutomation | null,
  current: { provider: string; host: string; repositoryId: string | null; connectionKey: string },
): boolean {
  return Boolean(
    saved &&
    saved.provider === current.provider &&
    saved.host === current.host &&
    saved.repositoryId === current.repositoryId &&
    saved.connectionKey === current.connectionKey,
  );
}

export type ForgeAutomationField = "runtime" | "implementWorkflow" | "converseWorkflow" | "runAs";
export type ForgeAutomationFieldErrors = Partial<Record<ForgeAutomationField, string>>;

/** Only actionable public choice errors cross the tRPC error boundary. */
export class ForgeAutomationChoicesError extends Error {
  constructor(readonly fields: ForgeAutomationFieldErrors) {
    super(Object.values(fields).join(" "));
  }
}

/** Choice equality excludes repository authority, which is fenced separately. */
export function sameForgeAutomationChoices(
  left: StoredForgeAutomationChoices,
  right: StoredForgeAutomationChoices,
): boolean {
  return (
    left.runtimeId === right.runtimeId &&
    left.implementWorkflowId === right.implementWorkflowId &&
    left.converseWorkflowId === right.converseWorkflowId &&
    left.runAsUserId === right.runAsUserId
  );
}
