There're NO PRE EXISTING ISSUES in this repository. When you see an issue, fix it.
DO NOT jump into conclusions. Ask the user if unsure.
Cut the bs, answer in a short summary paragraph instead of a page of text.

Commands in `app` folder:

- check: `pnpm check` - returns both typescript and lint issues;
- typecheck: `pnpm typecheck` and `pnpm lint` are deprecated and run `pnpm check`;
- run tests: `pnpm test [test-file.ts]`, `pnpm test:e2e [test-spec.ts]`, or `pnpm test` / `pnpm test:e2e` to run all.
- concurrency tests: `pnpm test:postgres-concurrency` (needs `UNC_TEST_POSTGRES_URL` pointing at a real PostgreSQL with pgvector). The default `pnpm test` lane runs on PGlite, which is one backend behind one connection — there `FOR UPDATE` never blocks and `SKIP LOCKED` never skips, so **every lock/race/commit-order claim belongs in a `*.postgres.test.ts` spec**.
- unwedge e2e: `pnpm e2e:reset` clears the port/lock registry when a crashed run left state behind (every e2e failure that could be caused by it names this command). Only run it when no e2e run is active.

Commands in `runtime` folder:

- format: `cargo fmt`, or `cargo fmt --all --check` for what CI runs. Rust formatting here does not depend on your rustfmt version: `runtime/Cargo.toml` sets edition 2021, rustfmt takes its style edition from that, and the 2021 style rules are frozen. So a `cargo fmt --check` failure is unformatted code, never a version disagreement.
- run tests: `cargo test`, or `cargo test --lib` for the engine and adapter unit tests.

Formatting is checked twice. `pnpm install` in `app/` points `core.hooksPath` at `.githooks`, whose pre-commit hook refuses a commit that stages unformatted files. It also refuses one when the formatter is missing, since it cannot check what it cannot run, so install oxfmt or rustfmt rather than working around it. CI runs `pnpm format:check` and `cargo fmt --all --check`, and that is the gate that actually holds the branch.

No outbound call without a timeout: connect + total/read-idle in a named constant; coalescing loops awaiting external I/O run under a tick watchdog.
