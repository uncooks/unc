import { createClient } from "redis";
import type { ReplicaIo, ReplicaLane } from "./transport";

const CAS = `
local t = redis.call('TIME')
local now = tonumber(t[1])*1000 + math.floor(tonumber(t[2])/1000)
if ARGV[6] ~= '' and now >= tonumber(ARGV[6]) then return 0 end
local old = redis.call('GET', KEYS[1])
if ARGV[1] == '0' then
  if old then return 0 end
elseif old ~= ARGV[2] then return 0 end
if ARGV[3] == '0' then redis.call('DEL', KEYS[1])
else redis.call('PSETEX', KEYS[1], ARGV[5], ARGV[4]) end
return 1`;

/**
 * Better Auth memory-store decision: reset after a quiet window, refuse at max, extend on allow.
 * KEYS[2] indexes live buckets by expiry; a new bucket beyond ARGV[3] returns 2 (full).
 */
const RATE_LIMIT = `
local t = redis.call('TIME')
local now = tonumber(t[1])*1000 + math.floor(tonumber(t[2])/1000)
local window = tonumber(ARGV[1])
local max = tonumber(ARGV[2])
local v = redis.call('HMGET', KEYS[1], 'count', 'last')
local count = tonumber(v[1])
local last = tonumber(v[2])
if not count or not last then
  redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
  if not redis.call('ZSCORE', KEYS[2], KEYS[1]) and redis.call('ZCARD', KEYS[2]) >= tonumber(ARGV[3]) then
    return {2, 0}
  end
  count = 0
elseif now - last >= window then
  count = 0
elseif count >= max then
  return {0, last + window - now}
end
redis.call('HSET', KEYS[1], 'count', count + 1, 'last', now)
redis.call('PEXPIRE', KEYS[1], window)
redis.call('ZADD', KEYS[2], now + window, KEYS[1])
redis.call('PEXPIRE', KEYS[2], math.max(window, redis.call('PTTL', KEYS[2])))
return {1, 0}`;

export const REDIS_COMMAND_TIMEOUT_MS = 5_000;
export const REDIS_SCAN_TIMEOUT_MS = 10_000;
export const REDIS_READY_TIMEOUT_MS = 10_000;
const REDIS_CONNECT_TIMEOUT_MS = 5_000;
const REDIS_RECONNECT_DELAY_MS = 1_000;

/** Own the deadline: node-redis removes command abort listeners after dispatch. */
export async function boundedRedis<T>(
  name: string,
  op: () => Promise<T>,
  timeoutMs = REDIS_COMMAND_TIMEOUT_MS,
): Promise<T> {
  if (timeoutMs <= 0) throw new Error(`Redis ${name} timed out`);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(op),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`Redis ${name} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Independent publisher/subscriber pairs isolate preview traffic from control RPC. */
export function createRedisIo(url: string, prefix: string): ReplicaIo {
  let stopped = false;
  let initialized = false;
  const isStopped = () => stopped;
  const client = () =>
    createClient({
      url,
      disableOfflineQueue: true,
      commandsQueueMaxLength: 2048,
      socket: {
        connectTimeout: REDIS_CONNECT_TIMEOUT_MS,
        reconnectStrategy: () => (stopped || !initialized ? false : REDIS_RECONNECT_DELAY_MS),
      },
    });
  type Client = ReturnType<typeof client>;
  type Lane = "command" | "control" | "preview" | "previewSubscriber";
  const clients: Record<Lane, Client> = {
    command: client(),
    control: client(),
    preview: client(),
    previewSubscriber: client(),
  };
  const subscribed = new Set<ReplicaLane>();
  const timers = new Map<Lane, ReturnType<typeof setTimeout>>();
  let receive: (text: string) => void = () => undefined;
  let state: (ready: boolean) => void = () => undefined;
  const channel = (lane: ReplicaLane) => `${prefix}:replica:v1:${lane}`;
  const subscriptionLane = (lane: Lane): ReplicaLane | undefined =>
    lane === "control" ? "control" : lane === "previewSubscriber" ? "preview" : undefined;
  const ready = () => {
    state(!stopped && Object.values(clients).every((c) => c.isReady) && subscribed.size === 2);
  };
  const clearTimer = (lane: Lane) => {
    clearTimeout(timers.get(lane));
    timers.delete(lane);
  };
  const retired = new WeakSet<Client>();
  const destroy = (c: Client) => {
    retired.add(c);
    if (c.isOpen) c.destroy();
  };
  const subscribe = async (lane: Lane, c: Client) => {
    const subLane = subscriptionLane(lane);
    if (subLane) {
      await boundedRedis(`${subLane} subscribe`, () => c.subscribe(channel(subLane), receive));
      if (clients[lane] !== c || stopped || !c.isReady) return;
      subscribed.add(subLane);
    }
    ready();
  };
  const replaceClient = async (lane: Lane) => {
    clearTimer(lane);
    if (stopped) return;
    state(false);
    const subLane = subscriptionLane(lane);
    if (subLane) subscribed.delete(subLane);
    const old = clients[lane];
    const c = client();
    clients[lane] = c;
    destroy(old);
    attach(lane, c);
    try {
      await boundedRedis(`${lane} reconnect ready`, () => c.connect(), REDIS_READY_TIMEOUT_MS);
    } catch (error) {
      if (isStopped() || clients[lane] !== c) return;
      console.error(`[redis] ${lane} reconnect failed`, error);
      clearTimer(lane);
      destroy(c);
      scheduleReplacement(lane, c, REDIS_RECONNECT_DELAY_MS);
    }
  };
  const scheduleReplacement = (lane: Lane, c: Client, delay = REDIS_READY_TIMEOUT_MS) => {
    if (stopped || !initialized || clients[lane] !== c || timers.has(lane)) return;
    const timer = setTimeout(() => {
      timers.delete(lane);
      if (!stopped && clients[lane] === c) {
        if (delay === REDIS_READY_TIMEOUT_MS)
          console.error(
            `[redis] ${lane} ready timed out after ${REDIS_READY_TIMEOUT_MS}ms; replacing client`,
          );
        void replaceClient(lane);
      }
    }, delay);
    timer.unref();
    timers.set(lane, timer);
  };
  const attach = (lane: Lane, c: Client) => {
    const unavailable = () => {
      if (clients[lane] !== c || stopped || retired.has(c)) return;
      const subLane = subscriptionLane(lane);
      if (subLane) subscribed.delete(subLane);
      state(false);
      scheduleReplacement(lane, c);
    };
    c.on("error", unavailable);
    c.on("reconnecting", unavailable);
    c.on("end", unavailable);
    c.on("connect", unavailable);
    c.on("ready", () => {
      if (clients[lane] !== c || stopped || retired.has(c)) return;
      clearTimer(lane);
      if (initialized)
        void subscribe(lane, c).catch((error) => {
          if (clients[lane] !== c || stopped || retired.has(c)) return;
          console.error(`[redis] ${lane} subscribe failed`, error);
          state(false);
          clearTimer(lane);
          destroy(c);
          scheduleReplacement(lane, c, REDIS_RECONNECT_DELAY_MS);
        });
    });
  };
  for (const lane of Object.keys(clients) as Lane[]) attach(lane, clients[lane]);
  const keyPrefix = `${prefix}:replica:v1:kv:`;
  const check = () => {
    if (!clients.command.isReady || stopped) throw new Error("Redis unavailable");
  };
  return {
    async start(onReceive, onState) {
      receive = onReceive;
      state = onState;
      try {
        await Promise.all(
          Object.entries(clients).map(([lane, c]) =>
            boundedRedis(`${lane} startup ready`, () => c.connect(), REDIS_READY_TIMEOUT_MS),
          ),
        );
        await subscribe("control", clients.control);
        await subscribe("previewSubscriber", clients.previewSubscriber);
        initialized = true;
        // Reconnect was suppressed until now: a lane lost after its connect
        // settled stays closed unless it is replaced here.
        for (const lane of Object.keys(clients) as Lane[]) {
          const c = clients[lane];
          const subLane = subscriptionLane(lane);
          if (c.isReady && (!subLane || subscribed.has(subLane))) continue;
          console.error(`[redis] ${lane} lost during startup; replacing client`);
          scheduleReplacement(lane, c, REDIS_RECONNECT_DELAY_MS);
        }
        ready();
      } catch (cause) {
        stopped = true;
        for (const lane of Object.keys(clients) as Lane[]) clearTimer(lane);
        for (const c of Object.values(clients)) destroy(c);
        throw new Error("Redis startup failed; check UNC_REDIS_URL and service availability", {
          cause,
        });
      }
    },
    async publish(text, lane, deadline) {
      await boundedRedis(
        `${lane} publish`,
        () => (lane === "preview" ? clients.preview : clients.command).publish(channel(lane), text),
        deadline - Date.now(),
      );
    },
    close() {
      stopped = true;
      state(false);
      for (const lane of Object.keys(clients) as Lane[]) clearTimer(lane);
      for (const c of Object.values(clients)) destroy(c);
      return Promise.resolve();
    },
    async time() {
      check();
      const result = await boundedRedis("EVAL", () =>
        clients.command.eval(
          "local t=redis.call('TIME'); return tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)",
          { keys: [], arguments: [] },
        ),
      );
      if (typeof result !== "number") throw new Error("Invalid Redis time");
      return result;
    },
    async registerCompletion(key, origin, value, expiresAt, capacity) {
      check();
      const result = await boundedRedis("EVAL", () =>
        clients.command.eval(
          `
local t=redis.call('TIME')
local now=tonumber(t[1])*1000+math.floor(tonumber(t[2])/1000)
if tonumber(ARGV[2]) <= now then return 3 end
if redis.call('EXISTS',KEYS[1]) == 1 then return 1 end
redis.call('ZREMRANGEBYSCORE',KEYS[2],'-inf',now)
if not redis.call('ZSCORE',KEYS[2],KEYS[1]) and redis.call('ZCARD',KEYS[2]) >= tonumber(ARGV[3]) then return 2 end
redis.call('PSETEX',KEYS[1],tonumber(ARGV[2])-now,ARGV[1])
redis.call('ZADD',KEYS[2],ARGV[2],KEYS[1])
redis.call('PEXPIRE',KEYS[2],600000)
return 0`,
          {
            keys: [keyPrefix + key, keyPrefix + "completion-capacity:" + origin],
            arguments: [value, String(expiresAt), String(capacity)],
          },
        ),
      );
      if (result === 0) return "registered";
      if (result === 1) return "existing";
      if (result === 2) return "full";
      return "expired";
    },
    async read(key) {
      check();
      return boundedRedis("GET", () => clients.command.get(keyPrefix + key));
    },
    async readLease(key) {
      check();
      const result = await boundedRedis("EVAL", () =>
        clients.command.eval(
          "local v=redis.call('GET',KEYS[1]); if not v then return {} end; return {v,redis.call('PTTL',KEYS[1])}",
          { keys: [keyPrefix + key] },
        ),
      );
      if (
        !Array.isArray(result) ||
        typeof result[0] !== "string" ||
        typeof result[1] !== "number" ||
        result[1] <= 0
      )
        return null;
      return { value: result[0], ttlMs: result[1] };
    },
    async compare(key, expected, value, ttlMs, validUntil) {
      check();
      if (!Number.isSafeInteger(ttlMs) || ttlMs <= 0) throw new Error("Invalid replica lease TTL");
      return (
        (await boundedRedis("EVAL", () =>
          clients.command.eval(CAS, {
            keys: [keyPrefix + key],
            arguments: [
              expected === null ? "0" : "1",
              expected ?? "",
              value === null ? "0" : "1",
              value ?? "",
              String(ttlMs),
              validUntil === undefined ? "" : String(validUntil),
            ],
          }),
        )) === 1
      );
    },
    async consumeRateLimit(key, windowMs, max, capacity) {
      check();
      if (
        !Number.isSafeInteger(windowMs) ||
        windowMs <= 0 ||
        !Number.isSafeInteger(max) ||
        !Number.isSafeInteger(capacity)
      )
        throw new Error("Invalid rate-limit rule");
      const result = await boundedRedis("EVAL", () =>
        clients.command.eval(RATE_LIMIT, {
          keys: [keyPrefix + "auth-rate:" + key, keyPrefix + "auth-rate-index"],
          arguments: [String(windowMs), String(max), String(capacity)],
        }),
      );
      if (
        !Array.isArray(result) ||
        (result[0] !== 0 && result[0] !== 1 && result[0] !== 2) ||
        typeof result[1] !== "number"
      )
        throw new Error("Invalid Redis rate-limit reply");
      if (result[0] === 2) return "full";
      return { allowed: result[0] === 1, retryAfterMs: result[1] };
    },
    async keys(prefix) {
      check();
      const deadline = Date.now() + REDIS_SCAN_TIMEOUT_MS;
      return boundedRedis(
        "SCAN",
        async () => {
          const keys: string[] = [];
          for await (const batch of clients.command.scanIterator({
            MATCH: `${keyPrefix}${prefix}*`,
            COUNT: 100,
          })) {
            if (Date.now() >= deadline) throw new Error("Redis SCAN timed out");
            for (const key of batch) keys.push(key.slice(keyPrefix.length));
          }
          return keys;
        },
        REDIS_SCAN_TIMEOUT_MS,
      );
    },
  };
}
