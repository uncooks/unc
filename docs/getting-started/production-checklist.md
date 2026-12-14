---
description: "What to set up before unc works on a real project: runtime toolchains, memory, tests, CI, MCP servers, cross-model validation and frontend work."
---

# Production checklist

Work through this list before you point unc at a real project. The setup is tedious and boring, and it is what separates good results from bad ones.

## 1. Add your project's tools to the runtime

The published runtime image ships Claude Code, Codex, and OpenCode, plus [`playwright`](https://github.com/microsoft/playwright) and [`playwright-cli`](https://github.com/microsoft/playwright-cli) with headless Chromium. [Runtime images](/reference/runtime-images) lists the toolchains in each image.

Install what else your project needs with mise, from the runtime's [Toolchains settings](/reference/runtime-images#toolchains-settings). That covers extra toolchains such as Zig or a specific Python, and tools such as `jq` and `psql`. Build your own image only for what mise can't install.

## 2. Populate memory

Ask the manager to populate memories first, and point it at your business-logic docs as a secondary source. Watch the memory kinds, and do not let agents create useless buckets like "misc". Populating memory costs a lot of tokens. In exchange you write one-sentence task briefs instead of explaining the whole project every time.

## 3. Set up tests

Agents need the same verification tools you do: a test suite, a test database with seeding, a way to run the dev server if your project has one, and E2E tests that tie all of it together.

## 4. Set up CI

Whether you use GitHub or GitLab, it must run tests on every pull request. unc automates test fixes and merge conflict resolution, so CI saves you a lot of time later.

CI has to catch the repetitive, boring failures. For unc itself, that means:

- Build, lint, and clippy.
- The Drizzle migration check. Agents like to write migrations by hand, which breaks the journal and every migration job after it.
- The full test suite.
- The full E2E suite.

## 5. Add the MCP servers agents need

Let agents read your production and staging logs, traces, crash reports, staging database, and analytics. Debugging gets much faster.

See [MCP servers](/integrations/mcp-servers) to add one.

## 6. Add cross-model validation

Add a validator role to every workflow above the smallest tasks, and run that role on a strong model from a different provider than the rest of the workflow. unc then validates the plan and the Result of each task. To set how many checks run, use **Validate** in the task's setup. See [Validation](/concepts/validation).

## 7. Put tension in your workflows

Make agents compete. The validator wants to find problems. The developer wants to optimize. The tester wants to find holes in the tests, not to confirm that the happy path works.

## 8. Handle frontend work

Foundational frontend tasks, meaning new features and major refactors, usually go better locally: a hot-reloading dev server, with you in the feedback loop. If you cannot work that way, or do not want to:

- [Set up your project for previews](/concepts/previews#set-up-your-project), so you can view and navigate the agent's running app in unc.
- Point agents at [`playwright-cli`](https://github.com/microsoft/playwright-cli) for UI debugging. It ships in the runtime image and gives them the full Playwright MCP with a headless browser, from bash, at a fraction of the context.
- Write roles that force agents either to write real E2E tests, or to take screenshots and judge their own work, ideally both. A specialized designer role that carries all your requirements does the judging well.

## 9. Connect your local CLI

Click your handle in the bottom left, go to Profile → Client MCP, and click **Generate token**. The dialog shows how to add the unc MCP server and the unc skill to Claude Code, Codex, or OpenCode. See [Client MCP tokens](/concepts/accounts#client-mcp-tokens).

Your local CLI then works as a manager. Use it when a terminal suits the job better than the web UI.

## Next steps

- [Roles](/concepts/roles)
- [Memory](/concepts/memory)
- [Workflows](/concepts/workflows)
