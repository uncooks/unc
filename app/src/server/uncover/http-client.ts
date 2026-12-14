import type { z } from "zod";
import type { JsonValue } from "@/lib/json-value";
import type { AppDb } from "@/server/db/client";
import { dialOutAllowed } from "@/server/unc-cloud/access";
import { uncCloudClientFetch, UncCloudClientDisabledError } from "@/server/unc-cloud/client-fetch";
import { DialOutDeniedError } from "@/server/unc-cloud/fetch";
import { UncCloudUnavailableError } from "@/server/unc-cloud/grants";
import {
  getUncCloudAccessToken,
  UncCloudLinkMissingError,
  UncCloudReauthRequiredError,
  UncCloudScopeMissingError,
} from "@/server/unc-cloud/user-token";
import { isUncoverError, UncoverError, type UncoverClient } from "./client";
import {
  UNCOVER_API_PATHS,
  UNCOVER_CLIENT_PROTOCOL_VERSION,
  UNCOVER_REJECTION_STATUSES,
  type UNCOVER_WRITE_STATUSES,
  uncoverCreatePostRequestSchema,
  uncoverCreatePostResponseSchema,
  uncoverCreateTopicRequestSchema,
  uncoverCreateTopicResponseSchema,
  uncoverFeedbackRequestSchema,
  uncoverFeedbackResponseSchema,
  uncoverIdempotencyKeySchema,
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

type FetchOptions = Parameters<typeof uncCloudClientFetch>[3];
const rejectionStatuses = new Set<number>(UNCOVER_REJECTION_STATUSES);

/** The parsed schemas use only fixed-key objects, arrays and JSON scalars. */
function scrubBearer<T>(data: T, bearer: string): T {
  if (typeof data === "string") return data.replaceAll(bearer, "[redacted]") as T;
  if (Array.isArray(data))
    return data.map((value: object | string | number | null) => scrubBearer(value, bearer)) as T;
  if (typeof data === "object" && data !== null)
    return Object.fromEntries(
      Object.entries(data).map(([key, value]) => [key, scrubBearer(value, bearer)]),
    ) as T;
  return data;
}

function policyDenied(error: object): boolean {
  return error instanceof DialOutDeniedError || error instanceof UncCloudClientDisabledError;
}

async function discard(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined);
}

interface WireReply {
  status: number;
  body: string | null;
}

function parseBody(body: string): JsonValue {
  try {
    return JSON.parse(body) as JsonValue;
  } catch {
    throw new UncoverError({ code: "bad_response" });
  }
}

interface Parsed<T> {
  data: T;
  httpStatus: number;
}

type WriteStatus = (typeof UNCOVER_WRITE_STATUSES)[number];

/** Servers without the body field answer an over-allowance (queued) write with HTTP 202. */
function withWriteStatus<T extends { status?: WriteStatus }>({
  data,
  httpStatus,
}: Parsed<T>): T & { status: WriteStatus } {
  return { ...data, status: data.status ?? (httpStatus === 202 ? "queued" : "published") };
}

function readResponse<T>(
  { status, body }: WireReply,
  schema: z.ZodType<T>,
  bearer: string,
): Parsed<T> {
  if (body !== null) {
    const data = parseBody(body);
    if (rejectionStatuses.has(status)) {
      const parsed = uncoverRejectionSchema.safeParse(data);
      if (!parsed.success) throw new UncoverError({ code: "bad_response" });
      throw new UncoverError({ code: "rejected", rejection: scrubBearer(parsed.data, bearer) });
    }
    const parsed = schema.safeParse(data);
    if (!parsed.success) throw new UncoverError({ code: "bad_response" });
    return { data: scrubBearer(parsed.data, bearer), httpStatus: status };
  }
  if (status === 401 || status === 403) throw new UncoverError({ code: "unauthorized" });
  if (status === 404) throw new UncoverError({ code: "not_found" });
  if (status >= 500) throw new UncoverError({ code: "unavailable" });
  throw new UncoverError({ code: "bad_response" });
}

interface UncoverHttpSeam {
  bearer: () => Promise<string>;
  /** Other errors count as network failures: retried once for writes, then `unreachable`. */
  fetch: (path: string, init: RequestInit) => Promise<Response>;
}

/** Return scrubbed protocol results and fixed transport errors. */
export function createHttpUncoverClient(
  userId: string,
  db: AppDb,
  options?: FetchOptions,
): UncoverClient {
  return createUncoverHttpClient({
    async bearer() {
      try {
        return await getUncCloudAccessToken(userId, db, {
          ...options,
          requiredScope: "unc.uncover",
        });
      } catch (error) {
        if (
          error instanceof UncCloudLinkMissingError ||
          error instanceof UncCloudReauthRequiredError ||
          error instanceof UncCloudScopeMissingError
        )
          throw new UncoverError({ code: "unauthorized" });
        throw new UncoverError({
          code:
            error instanceof UncCloudUnavailableError ||
            (error instanceof Error && policyDenied(error))
              ? "unavailable"
              : "unreachable",
        });
      }
    },
    async fetch(path, init) {
      try {
        return await uncCloudClientFetch("uncover", path, init, options);
      } catch (error) {
        if (error instanceof Error && policyDenied(error))
          throw new UncoverError({ code: "unavailable" });
        throw error;
      }
    },
  });
}

/** @public Protocol client over an injected bearer source and fetch. */
export function createUncoverHttpClient(seam: UncoverHttpSeam): UncoverClient {
  async function request<T>(
    path: string,
    body: string,
    responseSchema: z.ZodType<T>,
    idempotencyKey?: string,
  ): Promise<Parsed<T>> {
    if (!dialOutAllowed("uncover")) throw new UncoverError({ code: "unavailable" });
    const key =
      idempotencyKey === undefined ? undefined : uncoverIdempotencyKeySchema.parse(idempotencyKey);
    const bearer = await seam.bearer();

    const init = {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        "x-uncover-protocol": String(UNCOVER_CLIENT_PROTOCOL_VERSION),
        ...(key === undefined ? {} : { "idempotency-key": key }),
      },
      body,
    };

    async function send(retry: boolean): Promise<WireReply> {
      let response: Response;
      try {
        response = await seam.fetch(path, init);
        // A response-stream failure before EOF leaves the write outcome ambiguous.
        if (response.ok || rejectionStatuses.has(response.status))
          return { status: response.status, body: await response.text() };
      } catch (error) {
        if (error instanceof Error && isUncoverError(error)) throw error;
        if (retry) return send(false);
        throw new UncoverError({ code: "unreachable" });
      }
      await discard(response);
      if (retry && response.status >= 500) return send(false);
      return { status: response.status, body: null };
    }

    // Validate JSON and schema after the transport retry boundary.
    return readResponse(await send(key !== undefined), responseSchema, bearer);
  }

  return {
    search: (input) =>
      request(
        UNCOVER_API_PATHS.search,
        JSON.stringify(uncoverSearchRequestSchema.parse(input)),
        uncoverSearchResponseSchema,
      ).then(({ data }) => data),
    read: (input) =>
      request(
        UNCOVER_API_PATHS.read,
        JSON.stringify(uncoverReadRequestSchema.parse(input)),
        uncoverReadResponseSchema,
      ).then(({ data }) => data),
    createTopic: (input, key) =>
      request(
        UNCOVER_API_PATHS.createTopic,
        JSON.stringify(uncoverCreateTopicRequestSchema.parse(input)),
        uncoverCreateTopicResponseSchema,
        key,
      ).then(withWriteStatus),
    createPost: (input, key) =>
      request(
        UNCOVER_API_PATHS.createPost,
        JSON.stringify(uncoverCreatePostRequestSchema.parse(input)),
        uncoverCreatePostResponseSchema,
        key,
      ).then(withWriteStatus),
    propose: (input, key) =>
      request(
        UNCOVER_API_PATHS.propose,
        JSON.stringify(uncoverProposeRequestSchema.parse(input)),
        uncoverProposeResponseSchema,
        key,
      ).then(withWriteStatus),
    me: (input) =>
      request(
        UNCOVER_API_PATHS.me,
        JSON.stringify(uncoverMeRequestSchema.parse(input)),
        uncoverMeResponseSchema,
      ).then(({ data }) => data),
    retract: (input, key) =>
      request(
        UNCOVER_API_PATHS.retract,
        JSON.stringify(uncoverRetractRequestSchema.parse(input)),
        uncoverRetractResponseSchema,
        key,
      ).then(({ data }) => data),
    feedback: (input, key) =>
      request(
        UNCOVER_API_PATHS.feedback,
        JSON.stringify(uncoverFeedbackRequestSchema.parse(input)),
        uncoverFeedbackResponseSchema,
        key,
      ).then(({ data }) => data),
  };
}
