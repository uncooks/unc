# Contributing

Open pull requests against `dev`. `main` holds the latest release and moves only when a version is tagged.

## How a pull request lands

Pull requests aren't merged with the merge button. We pick each one up with unc itself. An agent checks the change against the project's memory, fixes what doesn't fit, and regenerates database migrations if the schema changed. The result lands on `dev` as a new commit, with you as its author, or as co-author when the rework is large. We then close the pull request with a link to that commit.

Expect your change to come back edited. Almost every contribution does.

## Before you open one

- Agree to the [CLA](CLA.md) by writing "I have read and agree to the CLA" in the pull request. We can't take a change without it.
- For anything bigger than a fix, open an issue or a discussion first, so you don't build something we'd do differently.
- In `app/`, `pnpm install` turns on the pre-commit hook that checks formatting. Run `pnpm check`, then `pnpm test:affected --run` for the tests your branch touches.
- In `runtime/`, run `cargo fmt` and `cargo test`.
- If you change the database schema, generate the migration with `pnpm db:generate`. Never write migration SQL or snapshots by hand.
