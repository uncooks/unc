import { fixturePageEnabled } from "@/lib/e2e-mode";

export function isTaskStateFixturePageEnabled(env: {
  E2E_DB?: string;
  NODE_ENV?: string;
}): boolean {
  return fixturePageEnabled(env);
}
