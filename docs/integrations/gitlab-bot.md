---
description: "Give unc access to GitLab repositories through a bot user on gitlab.com or self-hosted GitLab. The bot also registers webhooks for repository events."
---

# GitLab bot

A GitLab bot gives unc access to GitLab repositories without a personal access token per project. It is a GitLab bot user whose token unc uses for every repository the bot is a member of. It also registers the webhooks that deliver repository events.

A bot works with gitlab.com and with self-hosted GitLab. An organization can add several bots.

## Pick a token

| Token                | Bot user                    | Availability                                                                   |
| -------------------- | --------------------------- | ------------------------------------------------------------------------------ |
| Project access token | `project_<id>_bot_<suffix>` | gitlab.com: Premium or Ultimate. Self-hosted: every tier.                      |
| Group access token   | `group_<id>_bot_<suffix>`   | gitlab.com: Premium or Ultimate. Self-hosted: every tier.                      |
| Service account      | Any username you pick       | Every tier from GitLab 18.11. Use the service account's personal access token. |

The token needs the `api` scope and the Developer role or higher. To let the bot manage webhooks, give it Maintainer. unc refuses a token that belongs to a person.

## Add the bot

An owner or admin of the unc organization opens **Organization settings → Integrations → Add integration → GitLab bot**.

1. Enter the **GitLab URL** and the **Bot token**. The browser seals the token before it leaves the page. unc never shows it again.
2. unc checks the token and lists the bot's **Memberships**: each group or project with the bot's role in it. A membership below Developer shows **Cannot push**.
3. Pick the **Project access**: **All projects** or **Selected projects**.
4. Click **Add GitLab bot**.

unc talks to GitLab through a connected runtime of the organization, so connect one first.

## Coverage

The bot covers a repository when it is a direct member of the repository's project, or of a group above it, with Developer or higher. Access through a shared group or a shared project doesn't count. For repositories outside the bot’s coverage, add and verify a PAT in **Organization settings → Integrations**. Only **All projects** coverage applies to a new project; **Selected projects** grants apply to existing projects.

New repositories under a covered group are covered at once. Other membership changes on GitLab show up after you click **Refresh** on the bot.

## Manage a bot

**Organization settings → Integrations** lists each bot with its login, host, and health.

- **Token expired** means GitLab rejected the token or it passed its expiry date. The bot covers nothing until you remove it and add it again with a new token.
- **Refresh** reads the bot's memberships from GitLab again.
- **Project access** picks which projects may use the bot.
- **Remove bot** deletes the bot and its token from unc. Nothing changes on GitLab. Revoke the token there.

## Repositories and webhooks

When a bot covers the repository and has a project grant, it takes precedence over an eligible PAT. A project membership beats a group membership. A deeper group beats a shallower one. If two bots cover a repository equally, git operations stop until you narrow one bot's **Project access**.

GitLab requires Maintainer to register a direct webhook. If the bot cannot register it, promote the bot and click **Refresh** in **Organization settings → Integrations**. You can also verify a PAT that has webhook permission and grant it to the project. In **Repository & Git**, check the webhook status on the attachment before registering.

When a bot is removed or stops covering a project, unc registers the webhook again with whatever the project uses next.

unc ignores comments written by its own bot users, so it doesn't answer itself.

## Examples

### Default loops

When you set up **Forge automation** under **Project → General → Repository & Git**, unc adds these loops to the project. They are all on:

| Loop                     | What it does                                                                                                     |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------- |
| **@unc implement**       | `@unc implement`, `@unc do` or `@unc fix` in an issue, a merge request, a comment or a review starts a Code task |
| **@unc collab**          | Any other `@unc` mention starts a [collab](/concepts/collab)                                                     |
| **Issue labeled unc**    | Adding the `unc` label to an issue, or opening an issue with it, starts a Code task                              |
| **MR follow-up**         | Comments and reviews on a task's merge request go to that task                                                   |
| **CI failure follow-up** | A failed pipeline on a commit a task pushed sends the failure to that task                                       |
| **Deployment follow-up** | A deployment of a task's commit is reported to that task                                                         |
| **Release follow-up**    | A release of a task's commit is reported to that task                                                            |
| **Tag follow-up**        | A tag on a task's commit is reported to that task                                                                |

See [Comments](/concepts/git#comments) for the `@unc` syntax. Edit or disable any of them under **Project → Loops**.

The examples below are loops you add yourself, in **Project → Loops** with **Source** set to GitLab. Events from pipelines, releases, and tags come from no person, so these tasks run as the loop's **Run as** member.

### Fix a failed pipeline on main

The default loop only reacts to commits a task pushed. This one starts a task when the pipeline fails on `main`, whoever pushed:

- **Event:** **CI run**.
- **Conditions:** `payload.outcome` `eq` `failed`, and `payload.branch` `eq` `main`.
- **Brief:** `The pipeline failed on main. Find the cause and fix it.` followed by `{payload.failureSummary}` on its own line.
- **Result:** **Code**, with **Base branch** `main`.

### Draft release notes

When you create a release, an agent drafts its notes as a document:

- **Event:** **Release**.
- **Conditions:** `payload.action` `eq` `create`.
- **Title:** `Release notes for {payload.tag}`.
- **Brief:** `Write release notes for {payload.tag} from the changes since the previous release, as a document titled "Release notes {payload.tag}". {payload.url}`.
- **Result:** **Other**.

### Triage new issues

When someone labels an issue `needs-triage`, an agent investigates and answers on the issue:

- **Event:** **Issue updated**.
- **Conditions:** `payload.action` `eq` `labeled`, and `payload.label` `eq` `needs-triage`. Add the label after the issue is created. An issue opened with the label doesn't match.
- **Title:** `{payload.title}`.
- **Brief:** `Triage this issue. Find the code involved and the likely cause, and estimate the fix. Don't change code.` followed by `{payload.body}`.
- **Result:** **Other**.
- **Channels:** leave **Result** on for **Where it was triggered**, the default, so the answer goes back to the issue.
