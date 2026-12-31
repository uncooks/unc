import { z } from "zod";
import { ACCOUNT_SUBDOMAINS_SPEC, accountSubdomainsScenario } from "./account-subdomains";

/**
 * Project-remote journeys that each need a fresh server of their own.
 *
 * `onboarding_progress` is a single-row table and only an instance's first user
 * gets first-run onboarding, so a spec that walks that journey cannot share an
 * instance with `onboarding-first-run.spec.ts` or with the other scenario. The
 * scenario is part of `serverKey`, which gives each one its own process, port,
 * scratch database and CA.
 */
export const REMOTE_SCENARIO_ENV = "UNC_E2E_REMOTE_SCENARIO";
export const ONBOARDING_REMOTE_FIXTURES_SPEC = /(?:^|[/\\])onboarding-remote-fixtures\.spec\.ts$/;
export const PROJECT_REMOTES_CUTOVER_SPEC = /(?:^|[/\\])project-remotes-cutover\.spec\.ts$/;

export const REMOTE_SCENARIO_SPECS = {
  "onboarding-fixtures": ONBOARDING_REMOTE_FIXTURES_SPEC,
  cutover: PROJECT_REMOTES_CUTOVER_SPEC,
} as const;
export type RemoteScenario = keyof typeof REMOTE_SCENARIO_SPECS;

/** A CLI filter naming the spec: bare name, `.spec`, `.spec.ts`, optional `:line[:col]`. */
const REMOTE_SCENARIO_ARGS: Record<RemoteScenario, RegExp> = {
  "onboarding-fixtures":
    /(?:^|[/\\])onboarding-remote-fixtures(?:\.spec(?:\.ts)?)?(?::\d+(?::\d+)?)?$/,
  cutover: /(?:^|[/\\])project-remotes-cutover(?:\.spec(?:\.ts)?)?(?::\d+(?::\d+)?)?$/,
};

function isRemoteScenario(value: string): value is RemoteScenario {
  return Object.hasOwn(REMOTE_SCENARIO_SPECS, value);
}

/** The selected scenario, or null for the baseline run. */
export function remoteScenario(): RemoteScenario | null {
  const value = process.env[REMOTE_SCENARIO_ENV];
  if (value === undefined || value === "") return null;
  if (isRemoteScenario(value)) return value;
  throw new Error(
    `${REMOTE_SCENARIO_ENV} must be ${Object.keys(REMOTE_SCENARIO_SPECS)
      .map((name) => JSON.stringify(name))
      .join(" or ")} (received ${JSON.stringify(value)}).`,
  );
}

/** One server runs one scenario: tenant routing and a remote journey never share it. */
export function assertRemoteScenarioExclusive(): void {
  const scenario = remoteScenario();
  if (scenario !== null && accountSubdomainsScenario()) {
    throw new Error(
      `[e2e] the ${scenario} remote scenario cannot run with the account-subdomains scenario: ` +
        `each needs its own server. Run them separately.`,
    );
  }
}

/**
 * Select before the launcher derives the server key, claims a port or starts a
 * fake. The `cutover` journey proves real provider operations, so it turns the
 * e2e Git bypass off here, ahead of the key that records it.
 */
export function selectRemoteScenario(args: readonly string[]): void {
  const named = (Object.keys(REMOTE_SCENARIO_ARGS) as RemoteScenario[]).filter((scenario) =>
    args.some((arg) => REMOTE_SCENARIO_ARGS[scenario].test(arg)),
  );
  if (named.length > 1) {
    throw new Error(
      `[e2e] ${named.map((scenario) => `${scenario} (${REMOTE_SCENARIO_SPECS[scenario].source})`).join(" and ")} ` +
        `each need a fresh server. Run one spec per invocation.`,
    );
  }
  const explicit = remoteScenario();
  const [chosen] = named;
  if (explicit !== null && chosen !== undefined && explicit !== chosen) {
    throw new Error(
      `[e2e] ${REMOTE_SCENARIO_ENV}=${explicit} but the arguments name the ${chosen} spec. ` +
        `Unset ${REMOTE_SCENARIO_ENV} or name the matching spec.`,
    );
  }
  const scenario = chosen ?? explicit;
  if (scenario === null) return;
  process.env[REMOTE_SCENARIO_ENV] = scenario;
  assertRemoteScenarioExclusive();
  if (scenario === "cutover") process.env.UNC_E2E_REAL_GIT = "1";
}

export function cutoverCase() {
  return z
    .enum(["pat-desktop", "pat-mobile", "skip-desktop", "skip-mobile"])
    .parse(process.env.UNC_E2E_CUTOVER_CASE ?? "pat-desktop");
}

/** Partition the literal spec list passed by the CI sharder, not arbitrary CLI filters. */
export function splitCiSpecs(args: readonly string[]) {
  const [command, ...specs] = args;
  if (command !== "test" || !specs.length || !specs.every((arg) => /^[\w-]+\.spec\.ts$/.test(arg)))
    return null;

  const baseline: string[] = [];
  const isolated: { specs: string[]; accountSubdomains?: "1" | "rollback" }[] = [];
  for (const spec of specs) {
    if (ACCOUNT_SUBDOMAINS_SPEC.test(spec)) {
      isolated.push(
        { specs: [spec], accountSubdomains: "1" },
        { specs: [spec], accountSubdomains: "rollback" },
      );
    } else if (Object.values(REMOTE_SCENARIO_SPECS).some((pattern) => pattern.test(spec))) {
      isolated.push({ specs: [spec] });
    } else {
      baseline.push(spec);
    }
  }
  const runs = baseline.length ? [{ specs: baseline }, ...isolated] : isolated;
  return runs.length > 1 ? runs : null;
}
