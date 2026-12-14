import type { z } from "zod";
import type {
  uncoverCreatePostRequestSchema,
  uncoverCreatePostResponseSchema,
  uncoverCreateTopicRequestSchema,
  uncoverCreateTopicResponseSchema,
  uncoverFeedbackRequestSchema,
  uncoverFeedbackResponseSchema,
  uncoverMeRequestSchema,
  uncoverMeResponseSchema,
  uncoverRetractRequestSchema,
  uncoverRetractResponseSchema,
  uncoverProposeRequestSchema,
  uncoverProposeResponseSchema,
  uncoverReadRequestSchema,
  uncoverReadResponseSchema,
  uncoverRejectionSchema,
  uncoverSearchRequestSchema,
  uncoverSearchResponseSchema,
} from "./protocol";

export type UncoverRejection = z.infer<typeof uncoverRejectionSchema>;
type UncoverFailure =
  | { code: "rejected"; rejection: UncoverRejection }
  | { code: "unauthorized" | "not_found" | "unavailable" | "unreachable" | "bad_response" };

const ERROR_MESSAGES = {
  rejected: "uncover rejected",
  unauthorized: "uncover refused the credentials",
  not_found: "uncover endpoint not found",
  unavailable: "uncover is temporarily unavailable",
  unreachable: "could not reach uncover",
  bad_response: "uncover returned an invalid response",
} satisfies Record<UncoverFailure["code"], string>;

// In-cluster transports and MCP can load separate server bundles.
const UNCOVER_ERROR_BRAND = Symbol.for("unc.uncover.error");

/** @public Transport failure contract shared with in-cluster Uncover clients. */
export class UncoverError extends Error {
  readonly [UNCOVER_ERROR_BRAND] = true;
  readonly code: UncoverFailure["code"];
  readonly rejection?: UncoverRejection;

  constructor(failure: UncoverFailure) {
    super(ERROR_MESSAGES[failure.code]);
    this.name = "UncoverError";
    this.code = failure.code;
    if (failure.code === "rejected") this.rejection = failure.rejection;
  }
}

export function isUncoverError(error: Error): error is UncoverError {
  return (
    error instanceof UncoverError ||
    (error as Error & { [UNCOVER_ERROR_BRAND]?: boolean })[UNCOVER_ERROR_BRAND] === true
  );
}

type ReadOperation<Request, Response> = (input: Request) => Promise<Response>;
type WriteOperation<Request, Response> = (
  input: Request,
  idempotencyKey: string,
) => Promise<Response>;

/** @public The same operations are available over HTTPS and the deployment-specific transport. */
export interface UncoverClient {
  search: ReadOperation<
    z.input<typeof uncoverSearchRequestSchema>,
    z.output<typeof uncoverSearchResponseSchema>
  >;
  read: ReadOperation<
    z.input<typeof uncoverReadRequestSchema>,
    z.output<typeof uncoverReadResponseSchema>
  >;
  createTopic: WriteOperation<
    z.input<typeof uncoverCreateTopicRequestSchema>,
    z.output<typeof uncoverCreateTopicResponseSchema>
  >;
  createPost: WriteOperation<
    z.input<typeof uncoverCreatePostRequestSchema>,
    z.output<typeof uncoverCreatePostResponseSchema>
  >;
  propose: WriteOperation<
    z.input<typeof uncoverProposeRequestSchema>,
    z.output<typeof uncoverProposeResponseSchema>
  >;
  me: ReadOperation<
    z.input<typeof uncoverMeRequestSchema>,
    z.output<typeof uncoverMeResponseSchema>
  >;
  retract: WriteOperation<
    z.input<typeof uncoverRetractRequestSchema>,
    z.output<typeof uncoverRetractResponseSchema>
  >;
  feedback: WriteOperation<
    z.input<typeof uncoverFeedbackRequestSchema>,
    z.output<typeof uncoverFeedbackResponseSchema>
  >;
}
