import { serverEnv } from "@/env/server";
import { createRedisIo } from "./redis";
import { ReplicaTransport } from "./transport";

const global = globalThis as { __replicaTransport?: ReplicaTransport };
export function replicaTransport(): ReplicaTransport {
  if (!global.__replicaTransport) {
    const env = serverEnv();
    global.__replicaTransport = new ReplicaTransport(
      env.UNC_REDIS_URL ? createRedisIo(env.UNC_REDIS_URL, env.UNC_REDIS_PREFIX) : null,
    );
  }
  return global.__replicaTransport;
}
