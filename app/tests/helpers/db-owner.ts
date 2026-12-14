/**
 * Per-test ownership of databases handed out by `createTestDatabase()`.
 *
 * `tests/setup.ts` opens an owner before each test and closes it from
 * `onTestFinished`, which Vitest runs after every `afterEach` hook, including
 * when one of them throws. Closing destroys whatever the test still holds and
 * reports the count, so a spec that never calls `destroyTestDatabase()` fails
 * by name. The instance cannot outlive its test: a leaked shared instance stays
 * checked out, the next `createTestDatabase()` builds a dedicated ~300 MB
 * PGlite instead, and a file of such cases grows one fork past 8 GB.
 *
 * Databases created while no owner is open (`beforeAll`) are not tracked; their
 * spec tears them down in `afterAll`.
 *
 * This module imports nothing from the server so the setup file stays cheap for
 * specs that never touch a database.
 */

type Destroy = () => Promise<void>;

export interface TestDatabaseOwner {
  readonly held: Map<object, Destroy>;
}

let current: TestDatabaseOwner | null = null;
const ownerOf = new Map<object, TestDatabaseOwner>();

export function beginTestDatabaseOwner(): TestDatabaseOwner {
  const owner: TestDatabaseOwner = { held: new Map() };
  current = owner;
  return owner;
}

/** Record a database handed out to the running test, if one is open. */
export function trackTestDatabase(instance: object, destroy: Destroy): void {
  if (!current) return;
  current.held.set(instance, destroy);
  ownerOf.set(instance, current);
}

/** Forget a database its owner has destroyed. */
export function untrackTestDatabase(instance: object): void {
  const owner = ownerOf.get(instance);
  if (!owner) return;
  owner.held.delete(instance);
  ownerOf.delete(instance);
}

/**
 * Close the owner and destroy every database it still holds. Returns how many
 * there were. Every one is destroyed even when an earlier destroy throws; the
 * first failure is then thrown as the `cause` of one error.
 */
export async function endTestDatabaseOwner(owner: TestDatabaseOwner): Promise<number> {
  if (current === owner) current = null;
  const leaked = [...owner.held.values()];
  // One at a time: teardown flips the shared-instance slot in `db.ts`.
  const results: PromiseSettledResult<void>[] = [];
  for (const destroy of leaked) results.push(...(await Promise.allSettled([destroy()])));
  for (const instance of [...owner.held.keys()]) untrackTestDatabase(instance);
  const failure = results.find((r) => r.status === "rejected");
  if (failure) {
    throw new Error("destroying a leaked test database failed", { cause: failure.reason });
  }
  return leaked.length;
}
