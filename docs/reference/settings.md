---
description: "Reference for the project and profile settings that change how unc behaves."
---

# Settings

This page lists the settings that change how unc behaves. Open project settings from the cog next to a project name. Open Profile settings from the menu under your name at the bottom left. Settings that manage records, such as members, memories, workflows, loops, and integrations, are covered on their concept pages.

## Project

| Setting                                  | Where                      | Default      | Description                                                                                                                                                                            |
| ---------------------------------------- | -------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Memory system**                        | Memory                     | On           | Off hides the project's memory tools and prompt content from its agents and skips memory-review dreaming. Linked projects with memory on stay readable. See [Memory](/concepts/memory) |
| **Forge automation**                     | General → Repository & Git | Not set up   | Adds the default loops for the repository's forge. See [GitHub App](/integrations/github-app#default-loops) and [GitLab bot](/integrations/gitlab-bot#default-loops)                   |
| **Nudge coordinator on merge conflict**  | Behavior → Nudges          | On           | Nudges the coordinator when its pull request has a merge conflict. See [Nudges](/concepts/nudges)                                                                                      |
| **Pre-push hook timeout**                | Behavior → Pushes          | 10 minutes   | 1 to 120 minutes. A `pre-push` hook still running at this limit is killed and the push fails. See [Pre-push hooks](/concepts/git#pre-push-hooks)                                       |
| **Cleanup command**                      | General → Limits           | None         | Shell command that frees disk space in an agent's retained git worktree. See [Cleanup command](#cleanup-command)                                                                       |
| **Clear stale tasks**                    | General → Limits           | On, 30 days  | 1 to 3650 days from completion, cancellation, or archival of a failed task. Off keeps tasks, uploads, and conversations. See [Retention](/concepts/tasks#retention).                   |
| **Auto-resume agents after quota reset** | Models → Agent sessions    | On           | Resumes an agent parked on an API quota limit once the quota refills. New nudges wait off that runtime until it does                                                                   |
| **Validator context limit**              | Models → Agent sessions    | 2            | 1 to 50. Todos a validator completes before it starts a fresh session under the same name                                                                                              |
| **Model compaction**                     | Models → Model compaction  | No overrides | Per-model overrides for context compaction. See [Model compaction](#model-compaction)                                                                                                  |

The repository settings show only in a project with a repository.

### Cleanup command

The runtime runs the command through a shell, in a git worktree that unc is keeping, for at most five minutes. Cleanup starts once per stopped execution, for example when a validator finishes or a failed task keeps its worktree for resuming. If the agent starts again and later stops, the command can run again. The runtime sweep catches missed runs. The command does not run in scratch folders or in checkouts marked for removal.

If the command fails and the worktree has directories owned by a container user, the runtime takes them back and runs the command once more. This needs a runtime that manages its own Docker daemon, and it changes the owner of every such directory in the worktree, not only of build output. Both runs share the five minutes. When the command still fails, the end of its error output is in the runtime log, with secrets masked.

Delete build output, such as `target/` or `dist/`. Leave the git state and the installed dependencies in place. For a Rust and pnpm repository:

```sh
cargo clean && pnpm -C app clean && pnpm -C docs clean
```

See [Clean up worktrees](/concepts/runtimes#clean-up-worktrees) for why.

### Model compaction

Each override matches comma-separated text in model IDs. The longest match among enabled overrides wins. Models with no match use the defaults.

| Field               | Default     | Range                 | Description                                |
| ------------------- | ----------- | --------------------- | ------------------------------------------ |
| **Model contains**  | All models  |                       | Text to match in the model ID              |
| **Auto compact**    | 300k tokens | 100k to 1,000k tokens | Context size that triggers compaction      |
| **Max compactions** | 3           | 1 to 100              | Completed compactions a session may accept |

## Profile

| Setting                 | Where                    | Default            | Description                                                                                                                            |
| ----------------------- | ------------------------ | ------------------ | -------------------------------------------------------------------------------------------------------------------------------------- |
| **Git email**           | Profile                  | Your account email | Email on agent commits made for you. Expand its project list to override it per project. See [Git email](/concepts/accounts#git-email) |
| **Theme**               | Preferences → Appearance | **B&W**            | **Gradient** or **B&W**                                                                                                                |
| **Mode**                | Preferences → Appearance | **System**         | **Light**, **Dark**, or **System**                                                                                                     |
| **Default view**        | Preferences → Tasks      | **Coordinator**    | Whose chat a task opens on: **Coordinator** or **Team**                                                                                |
| **Show agent activity** | Preferences → Tasks      | Off                | Shows tool calls, MCP activity, subagent runs, and [nudges](/concepts/nudges) in the task chat                                         |
| **Validation effort**   | Preferences → Tasks      | **Light**          | Preselected for new tasks and for workflows with a validator. See [Validation effort](/concepts/validation#validation-effort)          |
| **Send with**           | Preferences → Tasks      | **⌘/Ctrl+Enter**   | **⌘/Ctrl+Enter** sends and Enter starts a new line, or **Enter** sends and Alt+Enter starts a new line                                 |
| Push categories         | Notifications            | All on             | See [Notifications](#notifications)                                                                                                    |

### Notifications

unc sends web push to every device you enabled under **Notifications**. See [Turn on push](/getting-started/mobile-app#turn-on-push). The categories apply to all your devices.

A notification shows up as a card in the app right away. unc pushes it to your devices 5 minutes later, unless it's gone by then. A notification goes away when you open its task in a focused window and use the page, or when its cause goes away, such as a question someone else answered. unc doesn't check whether you have the app open, so push still arrives if you ignore the card.

| Category                  | Fires when                                 |
| ------------------------- | ------------------------------------------ |
| **Mentions**              | Someone mentions you in a task             |
| **Questions**             | An agent asks you a question               |
| **Plan approvals**        | A plan is waiting for your approval        |
| **Task ready for review** | A task has finished and is ready to review |
| **Task errored**          | A task hits an error                       |
| **Goal reached**          | A goal reaches its target                  |
| **Goal needs your input** | A goal waits on your answer                |
| **Goal progress**         | A goal hits a milestone                    |

## Instance

An instance admin sees an **Instance** group in Profile settings.

| Tab                      | Holds                                                                                                                                     |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **GitHub App**           | The instance's GitHub App. See [GitHub App](/integrations/github-app)                                                                     |
| **Private GitLab hosts** | GitLab hosts on a private network that unc may reach. See [GitLab on a private network](/integrations/gitlab#gitlab-on-a-private-network) |
| **unc cloud**            | Registration, capabilities and [telemetry](/reference/telemetry) status. Configure telemetry through environment variables.               |
