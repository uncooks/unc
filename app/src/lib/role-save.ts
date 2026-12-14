import { errorText } from "@/lib/error-text";

/**
 * Role editor Save: the role write, then the staged image change. Two requests,
 * so a failure between them must leave the form able to finish the job:
 * once the role exists (`committedRoleId`), a retry updates it and only redoes
 * the image step; it never creates the role a second time.
 */

/** Image change staged in the editor until Save. */
export type StagedRoleImage = { kind: "upload"; file: Blob } | { kind: "remove" } | null;

export interface SaveRoleWithImageInput {
  /** Id of a role already written by this form (edit mode, or a create that committed). */
  committedRoleId: string | null;
  staged: StagedRoleImage;
  create: () => Promise<string>;
  update: (roleId: string) => Promise<void>;
  uploadImage: (roleId: string, file: Blob) => Promise<void>;
  removeImage: (roleId: string) => Promise<void>;
}

export interface SaveRoleWithImageResult {
  /** The role's id once its write committed; null when the role write itself failed. */
  committedRoleId: string | null;
  /** Whether this call created the role. */
  created: boolean;
  /** The failure that stopped the save, if any. */
  error: Error | null;
  /** True when the role is saved but the staged image step failed. */
  imageFailed: boolean;
}

export async function saveRoleWithImage(
  input: SaveRoleWithImageInput,
): Promise<SaveRoleWithImageResult> {
  let roleId = input.committedRoleId;
  let created = false;
  try {
    if (roleId === null) {
      roleId = await input.create();
      created = true;
    } else {
      await input.update(roleId);
    }
  } catch (error) {
    return {
      committedRoleId: input.committedRoleId,
      created: false,
      error: error instanceof Error ? error : new Error(errorText(error, "Save failed")),
      imageFailed: false,
    };
  }
  try {
    if (input.staged?.kind === "upload") await input.uploadImage(roleId, input.staged.file);
    else if (input.staged?.kind === "remove") await input.removeImage(roleId);
  } catch (error) {
    return {
      committedRoleId: roleId,
      created,
      error: error instanceof Error ? error : new Error(errorText(error, "Save failed")),
      imageFailed: true,
    };
  }
  return { committedRoleId: roleId, created, error: null, imageFailed: false };
}
