import { GitProviderError } from "./errors";

export const CONNECTION_CHANGED_MESSAGE = "Repository connection changed during operation";

/** The coverage a credential was issued under no longer holds; nothing was sent. */
export class CoverageChangedError extends GitProviderError {
  constructor() {
    super(CONNECTION_CHANGED_MESSAGE, null, "invalid", { mutationUnsent: true });
    this.name = "CoverageChangedError";
  }
}
