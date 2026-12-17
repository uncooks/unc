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
export class RoutingRefusal extends Error {
  constructor(
    readonly reason: string,
    readonly external?: ExternalFailureReport,
  ) {
    super(reason);
  }
}
