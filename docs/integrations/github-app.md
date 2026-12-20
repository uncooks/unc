---
description: "Connect unc to GitHub with a GitHub App: repository access without a personal access token, repository events and Continue with GitHub sign-in."
---

# GitHub App

The GitHub App gives unc access to GitHub repositories without a personal access token. It also delivers repository events and powers **Continue with GitHub** sign-in.

Each unc instance has at most one App, on github.com. An instance admin creates it. Organizations then install it on their GitHub accounts.

## Create the App

Only an [instance admin](/reference/configuration#control-plane) can create the App.

1. Open **Profile settings → Instance → GitHub App**.
2. Pick the **Owner**. **Organization** creates the App in a GitHub organization you own. **My GitHub account** creates it under your personal account.
3. Choose **Who can install**. Pick **Any GitHub account** if more than one GitHub account will install it. **Only &lt;owner&gt;** makes the App private to its owner.
4. Click **Create GitHub App**. GitHub shows the App form, filled in. Keep or change the name, then confirm.

GitHub then returns you to unc, which stores the App. Finish the round trip in the same browser within 30 minutes. If it fails after GitHub created the App, delete the App in the owner's **Developer settings** on GitHub and start again.

A private App can later be made public in its settings on GitHub. unc keeps showing the visibility you picked at creation.

### What the App registers

| Setting      | Value                                                   |
| ------------ | ------------------------------------------------------- |
| Webhook URL  | `https://<host>/api/webhooks/github-app`                |
| Setup URL    | `https://<host>/api/integrations/github-app/setup`      |
| Callback URL | `https://<host>/api/auth/callback/github`               |
| Redirect URL | `https://<host>/api/admin/github-app/manifest/callback` |

`<host>` is `UNC_PUBLIC_URL`. GitHub delivers webhooks only to `https://`. On a plain `http://` instance the webhook stays inactive.

The App asks for these permissions:

- **Read and write:** contents, pull requests, issues, workflows.
- **Read:** metadata, administration, checks, actions, deployments, commit statuses, email addresses. An App owned by an organization also reads members.

It subscribes to issues, comments, pull requests and their reviews, pushes, tags, releases, CI runs and statuses, and deployments.

### Branch-protection access

An App created before unc asked for **Administration** can't read branch protection. Its projects show: "The GitHub App can't read branch protection. Grant Administration (read) in the App's permissions on GitHub."

1. On GitHub, open the App owner's **Developer settings → GitHub Apps → the App → Permissions & events**.
2. Set repository **Administration** to **Read-only** and save.
3. Each installation owner approves the new permission on GitHub.
4. In unc, click **Refresh coverage** on the installation.

### Configure the App from the environment

You can create the App by hand and give unc its credentials through the six [`GITHUB_APP_*` variables](/reference/configuration#integrations). Register the URLs from the table above on it. The environment wins over an App created in settings. The settings tab then shows **Env override active**.

### Remove the App

**Remove** deletes the App's credentials from unc. The App stays on GitHub. Delete it there from the owner's **Developer settings**. An App configured from the environment can't be removed in settings. Unset the variables and restart.

## Sign in with GitHub

Once the App exists, the sign-in page offers **Continue with GitHub**. It signs in an existing unc user and never creates one. Invite the user first.

To use GitHub for sign-in, first sign in to unc and link it from **Profile settings → Profile → Linked accounts**. Matching email addresses do not link accounts.

## Install the App on an organization

An owner or admin of the unc organization opens **Organization settings → Integrations → Add integration → GitHub App**.

1. If your GitHub account isn't linked yet, click **Link GitHub**. unc uses it to check that you can access the installation.
2. Click **Install on GitHub**. Pick the GitHub account and repositories.
3. GitHub returns you to unc, which connects the installation to the organization.

If a GitHub organization owner has to approve the install, GitHub sends them the request. After they approve, open **Add integration → GitHub App → Connect existing installation** and pick the installation.

**Connect existing installation** also covers an App installed straight from GitHub. It lists every installation your GitHub account can access. One installation belongs to one unc organization. An installation connected elsewhere shows **Bound to another organization**.

A private App installs only on its owner's GitHub account. To install it elsewhere, [make it public](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/making-a-github-app-public-or-private) on GitHub.

## Manage an installation

**Organization settings → Integrations** lists each installation with its repositories and health:

| Health      | Meaning                                                                                             |
| ----------- | --------------------------------------------------------------------------------------------------- |
| Active      | The installation works.                                                                             |
| Suspended   | GitHub suspended the installation. Projects can't use it.                                           |
| Sync failed | unc couldn't read the installation from GitHub. It covers no repositories until a refresh succeeds. |
| Uninstalled | The App was uninstalled on GitHub. Only **Remove installation** is left.                            |

- **Refresh coverage** reads the repository list from GitHub again.
- **Project access** picks which projects may use the installation: **All projects** or **Selected projects**.
- **Open on GitHub** opens the installation's settings on GitHub, where you change its repositories.
- **Remove installation** disconnects it from unc. The App stays installed on GitHub and keeps sending events until an owner uninstalls it there.

## Repositories and webhooks

A GitHub App with a matching repository and project grant takes precedence over a PAT. If two installations are equally eligible, narrow one installation’s **Project access**. Only **All projects** coverage applies during new project creation. For repositories outside the App’s coverage, add and verify a PAT in **Organization settings → Integrations**. **Selected projects** grants apply to existing projects.

The App delivers the repository’s events. If a direct webhook needs cleanup after cutover, unc checks the original registration and credential. A different token does not establish ownership. If settings report a possible orphan, inspect the repository’s webhook settings on GitHub.

To resend an event, open the App's **Advanced → Recent Deliveries** on GitHub and click **Redeliver**.

## Examples

### Default loops

When you set up **Forge automation** under **Project → General → Repository & Git**, unc adds these loops to the project. They are all on:

| Loop                     | What it does                                                                                                    |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- |
| **@unc implement**       | `@unc implement`, `@unc do` or `@unc fix` in an issue, a pull request, a comment or a review starts a Code task |
| **@unc collab**          | Any other `@unc` mention starts a [collab](/concepts/collab)                                                    |
| **Issue labeled unc**    | Adding the `unc` label to an issue starts a Code task                                                           |
| **PR follow-up**         | Comments and reviews on a task's pull request go to that task                                                   |
| **CI failure follow-up** | A failed CI run on a commit a task pushed sends the failure to that task                                        |
| **Deployment follow-up** | A deployment of a task's commit is reported to that task                                                        |
| **Release follow-up**    | A release of a task's commit is reported to that task                                                           |
| **Tag follow-up**        | A tag on a task's commit is reported to that task                                                               |

See [Comments](/concepts/git#comments) for the `@unc` syntax. Edit or disable any of them under **Project → Loops**.

The examples below are loops you add yourself, in **Project → Loops** with **Source** set to GitHub. Events from CI, releases, and tags come from no person, so these tasks run as the loop's **Run as** member.

### Fix a failed build on main

The default loop only reacts to commits a task pushed. This one starts a task when CI fails on `main`, whoever pushed:

- **Event:** **CI run**.
- **Conditions:** `payload.outcome` `eq` `failed`, and `payload.branch` `eq` `main`.
- **Brief:** `CI failed on main. Find the cause and fix it.` followed by `{payload.failureSummary}` on its own line.
- **Result:** **Code**, with **Base branch** `main`.

### Draft release notes

When you publish a release, an agent drafts its notes as a document:

- **Event:** **Release**.
- **Conditions:** `payload.action` `eq` `published`.
- **Title:** `Release notes for {payload.tag}`.
- **Brief:** `Write release notes for {payload.tag} from the changes since the previous release, as a document titled "Release notes {payload.tag}". {payload.url}`.
- **Result:** **Other**.

### Triage new issues

When someone labels an issue `needs-triage`, an agent investigates and answers on the issue:

- **Event:** **Issue updated**.
- **Conditions:** `payload.action` `eq` `labeled`, and `payload.label` `eq` `needs-triage`.
- **Title:** `{payload.title}`.
- **Brief:** `Triage this issue. Find the code involved and the likely cause, and estimate the fix. Don't change code.` followed by `{payload.body}`.
- **Result:** **Other**.
- **Channels:** leave **Result** on for **Where it was triggered**, the default, so the answer goes back to the issue.
