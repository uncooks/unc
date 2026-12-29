# Welcome stranger

This is the repo for unc, first ever agent orchestrator that finally makes sense and MIT.

## WHYYY?

Because agents should talk to each other. And I want to steer from phone. And it's annoying to manage 5 terminals at once just to type "code review" or "read spec".

## Srsly

1. Design your own workflows across multiple cli agents:

- split: plan with Opus -> [develop with Sonnet, test with Kimi, update specs in GPT] -> verify in GPT-mini -> go back to Opus, rinse and repeat;
- iterate: ask Opus to "1. write spec for tamagotchi in TUI. 2. Ask validator-gpt agent to verify it. 3. Fix issues worth fixing. In case validator agent found major issues go to 2. Do a final validation using validator-gemini, go to 2 if it found anything major.";
- parallelize: "analyze this project, split functionality into small groups, make a list of groups, append cross-group items. For each item launch separate validator agent (up to 10 concurrent agents) to find bugs. For each bug found create new task".
- repeat: set a weekly schedule to look for bugs, ask it to create a task per each bug found.

2. Run everything in cloud, self-hosted, in Docker with skipped permissions. Manage on the go from your phone.

3. Automate what can be automated. Don't waste time on tedious prompting, focus on code review instead.

### How it works

2 parts:

**Next.js web app**

Standard web dashboard with a task list and AI chat where you cuckode and set things up.
It also hosts MCP server used by agents to manage tasks, maintain project memory, talk to each other, etc.
There's also a user-scoped MCP version for you to manage tasks and control coordinators from your local agent without going to web ui.

**Runtime**

A rust app which launches agents in PTY, manages git worktrees, watches for agent logs / parses PTY when necessary and forwards that over ws connection to Next.js app. It also pipes PTY bytes to/from the web app when needed so you can actually type into terminals from web if needed.

### Concepts

**Workflow** is one coordinator role and zero or more worker roles.

**Role** is a big md prompt explaining agent what it has to do and what it absolutely can not do.

**Manager** - project-user-unique agent used to configure project (workflows, roles, etc.), do minimal research and manage tasks in chat. Doesn't work at all, but can read repo in detached HEAD to understand your project.

**Coordinator** - plans the task, works directly while solo, and delegates suitable work once a non-validator colleague joins. A task is solo when it has no non-validator colleague other than the coordinator, regardless of workflow declarations. Colleagues in every state count, including stopped and errored agents; validators do not count. Delegation tools are always registered, subject to handler admission and target guards. The ordinary coordinator prompt handles both solo work and delegation; workflow worker-role declarations do not select a separate solo prompt.

**Worker** - not a coordinator. Does stuff.

**MCP** is used by agents to communicate, remember something and coordinate. Each agent has limited set of available methods, hence manager/coordinator/worker split.

**Memory** - shared across all roles tag-based knowledge base. 3 parts: enforced memories you set (dumped in full to prompts, agent's can't change), project-wide ones owned by coordinators and a role-based self-managed shared memory scratchpad. Each agent is asked to update it after each task if they encountered something useful to remember. Coordinators dedupe once worker are done.

**Task** - unit of work: short description and DoD, injected into coordinator prompt.

**Plan** - an md file made by coordinator before spawning agents. Formal description of actionable steps for given task. Requires user approval if you chose to.

**Todo** - subunit of work of workers, used to track progress and handle blockers.

### Features

**Workflows & Roles**

You design workflows either in project settings, or tell manager what you want and then review/modify prompts. The rule of thumb is to keep each agent specialized in something: it can be specs, frontend, backend, etc. Whatever you feel right for your project. Whether to use Claude, Codex or Opencode and corresponding models is set on role level.

**Tasks**

Tasks are what it sounds like. You create them either in manager/coordinator chat, or manually, or with user MCP. Tasks status goes created -> planning -> running -> review -> [rejected, done, cancelled].

Tasks have a flag "requires user review". Coordinators will stop after creating a plan for you to review it when the flag is set. Otherwise they'll go straight to implementation.

**Memory**

Agents need context. Projects usually change a lot. After each task agents are asked if they discovered something worth remembering and update their memories. Next time they'll be able to read those memories via MCP.

Memories are organized via tags - single words used to search memories in a token-efficient manner.

Some memories are user-enforced, that is they're always fed into context in the very beginning - a good place to specify project do's and dont's.

**MCP**

That's what powers the whole orchestration. Agents talk to each other using MCP, manage their memory, tasks, todos, plans, etc.

**Git**

Manager works in detached head directory - it sees code but can't commit or push.

Coordinator works in a worktree branch called `unc/<slug>-<number>/coordinator` by default. It pulls changes of workers, merges everything together and pushes to remote.

Workers also have worktrees, `unc/<slug>-<number>/<wire>` by default. They work on their assignments and commit. Projects can set a branch name template in Settings → General → Repository, which names the pushed coordinator branch, with workers on `<name>-<wire>`.

Creating new project requires PAT token for Github or Gitlab. It's used to pull, push and manage webhooks.

Task in review status has branch and PR/MR in your repo. Once you close it, it automatically goes to done or rejected. Once you comment with `@<role>` mention, agent is brought back to life and notified.

**Agent auth**

Generally it's handled well right in UI, i.e. it'd ask you to login if needed. In case it doesn't work you can always set it up wherever your runtime is manually - just launch claude/codex/opencode and make sure they're fine.

**Terminal**

In case something doesn't work (we parse PTY and it's fragile), hit terminal button, it'd open xterm in your browser so you could unlock it by hand. Hit that save button, ask your agent to fix the issue, add a test / modify existing one and open a PR if you ever needed it.

**Spend control**

TODO, add limits per agent per runtime:

- limited mode: set max daily spend in $$$ for API_KEY case or max plan %%% for dev plans case.
- yolo mode with no restrictions - detects waits for 5h limits to lift to continue.

### How to run it

```bash
docker compose up -d
```

... or, if you want to help, run it locally:

```bash
cd app
pnpm install && pnpm db:migrate && pnpm dev
```

Copy the `runtime connect` command from onboarding. In a separate shell at the repository root, build and run it with the native CLIs on the agents' `PATH`:

```bash
cargo build
PATH="$PWD/target/debug:$PATH" runtime connect ...
```

Both need Postgres, that's the only dependency.

### How to use it

Once you finish onboarding you'll have a user, project and connected runtime. You'll end up on project page with manager chat. Ask it to create a workflow for you. Then ask to create first task.

Then go to the task and hit start.

### Fun fact

Many people are asking why red? The answer is dead simple:

▎ 0.7 × ~~#00C4C5 + 0.01 × (~~#F76842 + ~#00A0FF)

Or, in bare human terms, take codex color and invert it (aint codex), take those two other kids and invert them too (fun fact #2 - claude's color is almost identical to inverted opencode color) and voila! unc is 70% not codex and 1% of (not claude + not opencode).

## Dead-code checks

Run `pnpm knip` from `app/`; `pnpm check` runs it after oxlint and the docs check.
Knip covers application code, tests and executable scripts, not generated Drizzle migrations.
Locally used exports are allowed; unused exported declarations still fail the check.

The configuration records these non-import consumers:

- `public/sw.js`: the browser registers it by URL.
- `e2e/fake-agent/*.mjs`: the harness and CI copy these executables into fake-agent bins.
- `tests/helpers/replica-process.ts`: the replica helper launches it as a child process.
- `src/server/task-state/seams/{index,api-webhooks,goals-collab,validation-completion-gate}.ts`: source-reading task-state contract tests validate the seam registry, its definition paths and lifecycle gate.
- `drizzle.config.ts` and `src/server/db/schema.ts`: static entries keep schema/config imports checked without loading the Drizzle config and requiring database credentials.
- `ignoreDependencies: ["oxfmt"]`: `scripts/format.mjs` and the repository pre-commit hook invoke its computed binary path.
- `ignoreBinaries: ["magick", "setpriv", "openssl"]`: these are system executables used by icon generation and the E2E harness, not npm packages.
