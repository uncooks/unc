---
description: "Reference for the MCP tools unc agents use, which tools each kind of agent gets and how to call them from your own MCP client."
---

# MCP tools

Agents talk to unc through MCP tools. Each agent sees only the tools its role can call. Runtime agents authenticate automatically. To call the manager tools from your own MCP client, use a [client MCP token](/concepts/accounts#client-mcp-tokens).

Every agent gets [`read`](#read). Runtime agents also get the [dev server](#dev-server) and [file](#files) tools. They handle task todos through the [todos CLI](#todos-cli), not through their ordinary MCP connection.

## Manager

| Tool                      | Description                                                |
| ------------------------- | ---------------------------------------------------------- |
| `create_role`             | Create a new agent role                                    |
| `update_role`             | Update name, description, prompt, adapter, or model        |
| `delete_role`             | Soft-delete a role                                         |
| `restore_role`            | Restore a soft-deleted role                                |
| `list_roles`              | List active roles, excluding the manager's own role        |
| `get_role`                | Fetch full role details                                    |
| `create_workflow`         | Create a workflow from a coordinator role and worker roles |
| `update_workflow`         | Update workflow composition                                |
| `delete_workflow`         | Soft-delete a workflow                                     |
| `restore_workflow`        | Restore a soft-deleted workflow                            |
| `list_workflows`          | List all workflows                                         |
| `create_memory_kind`      | Create a new memory kind                                   |
| `update_memory_kind`      | Update a kind's name or description                        |
| `delete_memory_kind`      | Delete a kind. Fails while memories still use it           |
| `create_task`             | Create a task with full details                            |
| `update_task`             | Update a backlog task                                      |
| `cancel_task`             | Cancel a task                                              |
| `list_tasks`              | List tasks by status                                       |
| `fill_task_details`       | Fill in a task that has only a brief                       |
| `get_project`             | Fetch project configuration                                |
| `set_project_description` | Set the project description agents read as context         |
| `get_models`              | List available models from connected runtimes              |
| `list_loop_options`       | List what a loop definition can reference                  |
| `list_loops`              | List loops in evaluation order                             |
| `get_loop`                | Show a loop and write its definition to a file             |
| `create_loop`             | Create a disabled loop from a definition                   |
| `update_loop`             | Publish a new loop revision                                |

The manager also configures the project:

| Tool                      | Description                                                                       |
| ------------------------- | --------------------------------------------------------------------------------- |
| `list_prompt_rules`       | List the project's [prompt rules](/concepts/rules) in injection order             |
| `create_prompt_rule`      | Add a prompt rule at the end of the order                                         |
| `update_prompt_rule`      | Change a rule's name, content, model match, audiences, or enabled state           |
| `delete_prompt_rule`      | Delete a prompt rule                                                              |
| `reorder_prompt_rules`    | Set the injection order. The list must name every rule once                       |
| `list_task_labels`        | List the project's task labels                                                    |
| `create_task_label`       | Create a task label. Names are unique within the project                          |
| `update_task_label`       | Rename or redescribe a label. Tasks keep it                                       |
| `delete_task_label`       | Delete a label. Its tasks stay, without a label                                   |
| `create_document_kind`    | Create a document kind. The name can't change later                               |
| `update_document_kind`    | Update a kind's description                                                       |
| `delete_document_kind`    | Delete a kind. Fails for reserved kinds and kinds that documents use              |
| `get_model_policy`        | Show auto-resume, the validator context limit, and the model compaction overrides |
| `update_model_policy`     | Change auto-resume and the validator context limit                                |
| `create_model_compaction` | Add a compaction override for models whose id contains a match term               |
| `update_model_compaction` | Change an override's match, tokens, max compactions, or enabled state             |
| `delete_model_compaction` | Delete an override. Matching models fall back to other overrides or the defaults  |

These match the settings in [Settings](/reference/settings#project).

The manager also gets the [memory](#memory) and [document](#documents) tools over MCP, for client MCP sessions. In its chat it gets `ask_user` and [`present_wireframe`](#wireframes).

## Coordinator

| Tool                         | Description                                                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `submit_plan`                | Submit the plan. Waits for your approval when the task requires it                                                    |
| `submit_result`              | Submit the task's Result. See [Results](#results)                                                                     |
| `finding_decision`           | Mark a validation finding fixed, won't fix, or needs decision. Each open finding needs one before the next submission |
| `ask_user`                   | Ask you 1 to 20 questions at once                                                                                     |
| `create_task`                | Create a related task in the project backlog                                                                          |
| `update_task`                | Update a related task that has not started                                                                            |
| `cancel_task`                | Cancel a related task                                                                                                 |
| `list_tasks`                 | List tasks by status                                                                                                  |
| `list_workflows`             | List workflows available for related tasks                                                                            |
| `fill_task_details`          | Fill in its own task when it has only a brief                                                                         |
| `get_project`                | Fetch project configuration                                                                                           |
| `memory_changelog`           | List the memory changes made on this task                                                                             |
| `request_document_access`    | Ask a member to grant this task access to documents                                                                   |
| `request_channel_attachment` | Ask a member to attach the project's forge issues and pull requests to the task as channels                           |

A coordinator does not request validation: passes run automatically at the task's validation effort, or when a member requests one. A goalie requests validation for its children with its own tool. A child of a goal gets neither `request_document_access` nor `request_channel_attachment`. It asks its goalie.

`list_tasks` filters by `created`, `planning`, `running`, `review`, `completed`, `cancelled`, or `failed`. With no filter it lists every task.

### Results

`submit_result` takes a `command_id`, a markdown summary and, optionally, refs to include, such as documents. Resending the same `command_id` does not submit twice. On a resubmission, the previous attempt's documents carry over unless you list them in `exclude`.

What happens next depends on the workflow. See [Validation](/reference/task-lifecycle#validation) and [Result completion](/reference/task-lifecycle#result-completion). A task `read` shows the current attempt's pull request publication: `not_applicable`, `pending`, `designated` with the pull request and head it names, or `failed` with the reason and whether a retry is allowed. An accepted Result also goes to every [outgoing webhook](/integrations/webhooks) channel with **Result** checked.

### Goal tasks

The coordinator of a goal task, the goalie, also gets:

| Tool                      | Description                                                                                                    |
| ------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `create_child`            | Create and start a child on the goalie's runtime. It branches off the goal branch and runs a non-goal workflow |
| `update_child`            | Update the title, content, or brief of a child that has not started                                            |
| `cancel_child`            | Cancel a child, or retire one that failed                                                                      |
| `request_validation`      | Ask validators to review a child's plan or Result. At most 3 validators run for a goal at once                 |
| `accept`                  | Accept a child's plan or Result. Final: it stops any running validation and closes open findings               |
| `request_changes`         | Send a child back to work with new instructions. A Result can go back at most four times                       |
| `finding_decision`        | Answer or reject a finding a child escalated to the goalie                                                     |
| `promote_task_to_backlog` | Move a child that has not started to the project backlog. It outlives the goal                                 |
| `set_task_progress`       | Report progress from 0 to 99. 100 moves the goal to review once no child is active                             |
| `ask_child`               | Ask a running child's coordinator a question. The answer arrives as a todo                                     |

### Collab tasks

The coordinator of a [collab](/concepts/collab) gets its own set of child tools:

| Tool                      | Description                                                                                                   |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `create_child`            | Create a child in this project or a directly linked one. A Code child waits in setup until a member starts it |
| `update_child`            | Update a child during setup                                                                                   |
| `cancel_child`            | Cancel a child                                                                                                |
| `accept`                  | Accept a child's plan or Result                                                                               |
| `request_changes`         | Send a child back to work with new instructions                                                               |
| `promote_task_to_backlog` | Move a task that the collab's work created to your backlog                                                    |
| `set_task_progress`       | Report the collab's progress                                                                                  |
| `ask_child`               | Ask a running child's coordinator a question                                                                  |
| `list_linked_dev_targets` | List this project and its linked projects, whether each has a repository, and their workflows                 |

## Workers CLI

Runtime coordinators use the shell command `workers` to manage colleagues on the same task. This includes goalies, collab coordinators, and coordinators working alone. Manager tasks cannot add or fork workers. Client MCP sessions do not have these commands.

| Command                                 | What it does                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `workers` or `workers list`             | List this task's agents, with their state and context usage                                                           |
| `workers get AGENT`                     | Read an agent's details, including its branch                                                                         |
| `workers add AGENT --content TEXT ...`  | Start fresh workers of an existing worker's role, with separate branches and assignments                              |
| `workers fork AGENT --content TEXT ...` | Copy an idle or eligible stopped worker's conversation into separate workers, each with its own branch and assignment |
| `workers stop AGENT`                    | Stop a worker. See [Worker shutdown](/reference/agent-states)                                                         |

Use `--content TEXT` for a short body. For a long or multi-line body, or one with backticks or `$`, use stdin in the same call without writing a file first:

```sh
workers add AGENT --file - <<'EOF'
Describe the assignment here.
EOF
```

Repeat one body flag per new worker (one to eight bodies, in order); don't mix `--content` and `--file` in one command. Only one body can use stdin. Use `--file PATH` only for bodies that already exist as files, including the other bodies when one comes from stdin. With `fork`, use `--source-content TEXT` or `--source-file PATH` (for an existing file) to give the source an assignment after capture. Run `workers --help` for details.

Use `workers add` for work that needs no earlier context. Use `workers fork` when the work needs an existing conversation. Fork supports Claude Code and Codex and can take up to six minutes; give the shell command a longer timeout.

Both commands report `spawned` or `failed` per new worker. Only `fork` reports `waiting`: the fork keeps its assignment and starts automatically when the runtime has room. A fork of a stopped worker needs [agent slots](/concepts/runtimes#agent-limit) for both the fork and its source.

If the command reports an unknown outcome, do not repeat it immediately. It tells you where to check whether the work was accepted or whether you should wait for a reply.

## Channel tools

Coordinators and workers post to the channels attached to their task, such as a Slack thread or a pull request. Loops, matching follow-up events, and a person's **Continue in DM** attach them. A coordinator can also ask a member to attach forge items with `request_channel_attachment`.

| Tool                | Description                                                                               |
| ------------------- | ----------------------------------------------------------------------------------------- |
| `list_channels`     | List the task's attached channels and what each one supports                              |
| `read_channel`      | Read one attached channel, or a forge issue or pull request of this project by ref or URL |
| `list_participants` | List the people in one channel. A person not mapped to a unc user grants no authority     |
| `post_to_channel`   | Post text, files, or a progress update to one channel                                     |
| `set_progress`      | Set the progress line on the task's DM channel                                            |

Validators don't get `set_progress`. An agent can post to any attached channel. unc's own lifecycle and Result messages go only to channels with **Result** checked. A DM breakout gets them only if the task started there. See [Loops](/concepts/loops).

## Validator

A validator is a worker whose role is marked as a validator. While it reviews, it gets:

| Tool                  | Description                                                      |
| --------------------- | ---------------------------------------------------------------- |
| `report_finding`      | Report one finding. Call once per finding                        |
| `update_finding`      | Record whether an earlier finding is now fixed, when re-checking |
| `complete_validation` | Finish the review with a summary                                 |

A validator works only on the assignment it is reviewing. It can't ask you questions. Its only [todos commands](#todos-cli) are `todos ask` and `todos raise`. It reads the task's todos, including your answers, with [`read`](#read). It doesn't get `present_wireframe`. With memory on, it also gets `memory_changelog` to read the memory changes it reviews.

## Todos CLI

Runtime agents use `todos` in their shell to track work, delegate, ask colleagues questions, and report outcomes. Client MCP sessions don't have these commands. Asking a user or a child task still uses `ask_user` or `ask_child` when those tools are available.

| Command                                             | Who can use it                 | What it does                                                                                |
| --------------------------------------------------- | ------------------------------ | ------------------------------------------------------------------------------------------- |
| `todos` or `todos list`                             | Coordinator, worker            | List todo IDs, kinds, and statuses; defaults to open todos                                  |
| `todos get ID [--summary]`                          | Coordinator, worker            | Fetch a todo. With `--summary`, omit the body and show completion status and any resolution |
| `todos create --content TEXT`                       | Coordinator, worker            | Create a self-tracking todo                                                                 |
| `todos complete ID [--content TEXT] [--commit SHA]` | Coordinator, worker            | Complete a self-tracking todo, optionally recording a resolution or commit                  |
| `todos assign AGENT --content TEXT`                 | Coordinator                    | Give a worker an assignment                                                                 |
| `todos ask AGENT --content TEXT`                    | Coordinator, worker, validator | Ask a colleague a question; the answer arrives when the asker goes idle                     |
| `todos answer ID --content TEXT`                    | Coordinator, worker            | Answer a question addressed to you                                                          |
| `todos raise --content TEXT`                        | Worker, validator              | Escalate a blocker to the coordinator                                                       |
| `todos resolve ID --content TEXT [--commit SHA]`    | Coordinator                    | Resolve a worker's blocker                                                                  |
| `todos finish ID --content TEXT [--commit SHA]`     | Coordinator, worker            | Finish an assignment addressed to you                                                       |

Use `--content TEXT` for a short body. For a long or multi-line body, or one with backticks or `$`, send it on stdin in the same call without writing a file first:

```sh
todos finish ID --file - <<'EOF'
Describe the outcome here.
EOF
```

Use `--file PATH` only for a body that already exists as a file. Choose one body option. A body is optional only for `todos complete` among the commands that take one. Use `--blocker ID` with `todos assign` or `todos ask` to link work to an open blocker you hold.

After an explicit `todos list`, use `--agent AGENT` to filter by agent, `--status` to select `open`, `done`, or `all`, and `--limit` and `--offset` to page. Without an agent filter, a worker's list separates `yours` from `others`. A full `todos get` prints a file path for assignment bodies and question or blocker bodies of at least 500 characters. Self-created todos stay inline.

If a mutation reports an unknown outcome, follow its recovery hint. Don't resend just because a reply is late or a todo is not yet visible. Run `todos --help` for syntax.

## Read

`read` fetches anything in unc by its `unc://` ref: a task, plan revision, todo, document, artifact, wireframe, Result, or validation. A runtime agent gets long content as files on disk. A client MCP session gets it inline.

A task can read refs attached by a user citation or by its collab parent, even in an unlinked project in the same account. A task ref also covers that task’s todos, Plans and revisions, Results and attempts and items, and validations and findings. An attachment does not open the whole source project, grant editing rights, or authorize unrelated uploads or evidence cited inside the response.

## Documents

Agents use these through `doc`, a command on every agent's `PATH` that calls them for the agent. They are also MCP tools on the manager, across the whole project, so a [client MCP](/concepts/accounts#client-mcp-tokens) session can call them. Read a document's content with [`read`](#read).

| Tool                  | Description                                        |
| --------------------- | -------------------------------------------------- |
| `list_documents`      | List documents in this task or the project         |
| `list_document_kinds` | List the project's document kinds                  |
| `diff_document`       | Write a document diff to a file                    |
| `create_document`     | Create a document with a title, a kind, and a body |
| `update_document`     | Update a document or a proposal                    |

Whether a write edits the document or creates a proposal depends on the task. See [How agent edits land](/concepts/documents#how-agent-edits-land).

## Dev server

Every runtime agent gets these:

| Tool              | Description                                                   |
| ----------------- | ------------------------------------------------------------- |
| `run_dev_server`  | Start a dev server in the agent's worktree and return its URL |
| `stop_dev_server` | Stop the agent's dev server                                   |

See [Previews](/concepts/previews).

## Files

Every runtime agent gets `present_file`. It shows a file in the task chat, such as a screenshot or a self-contained HTML page. See [Artifacts](/concepts/artifacts#files).

## Wireframes

Every runtime agent except a validator, the manager included, gets `present_wireframe`. It creates or revises a wireframe. See [Wireframes](/concepts/wireframes).

## Memory

Agents use these through `mem`, a command on every agent's `PATH` that calls them for the agent. They are also MCP tools on the manager, so a [client MCP](/concepts/accounts#client-mcp-tokens) session can call them. All of them need memory turned on for the project or a linked project.

| Tool                     | Description                                                               |
| ------------------------ | ------------------------------------------------------------------------- |
| `memory_search`          | Search memories by query, by kind, or both                                |
| `get_memory`             | Fetch a memory. Workers must call it before an update or delete           |
| `save_memory`            | Create a memory                                                           |
| `update_memory`          | Update a memory. Refused if it changed since you read it                  |
| `patch_memory`           | Replace one passage in a memory. Same check                               |
| `delete_memory`          | Delete a memory. Refused while another memory links to it                 |
| `list_memory_kinds`      | List the project's memory kinds                                           |
| `list_memory_projects`   | List this project and its linked projects, each with whether memory is on |
| `repair_memory_conflict` | Resolve a conflict on a restricted memory, as its project's manager       |
| `memory_changelog`       | List the memory changes made on a task                                    |

`repair_memory_conflict` is for the manager only. `memory_changelog` is for the manager, coordinators, and validators.
