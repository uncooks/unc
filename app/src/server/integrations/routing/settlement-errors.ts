import type { ExternalFailureReport } from "@/server/external-failure";
export class RoutingRetry extends Error {}
export class RoutingIdentityChanged extends RoutingRetry {}
export class RoutingDeferred extends Error {
  constructor(
    readonly reason: string,
    readonly external?: ExternalFailureReport,
  ) {
    super(`deferred:${reason}`);
  }
}
/** A deferred close with an exact coordinator removal dependency. */
export class RoutingRemovalDeferred extends RoutingDeferred {
  constructor(readonly taskId: string) {
    super("blocked_pending_disposition");
  }
}
export class RoutingRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly external?: ExternalFailureReport,
  ) {
    super(reason);
  }
}
