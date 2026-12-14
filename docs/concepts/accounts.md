---
description: "Every project, runtime, task and memory in unc belongs to an account: a personal space or a shared organization with members and roles."
---

# Accounts

unc is multi-tenant. Every resource, whether a project, a runtime, a task, or a memory, is owned by an **account**. An account is either one user's personal space or a shared **organization** with several members and roles.

## Accounts versus organizations

Every user gets a **personal account** automatically. An account with a single member shows as **Personal**. Invite a second person and it becomes **Shared**. Structurally the two are the same thing, and only the member count differs.

- **Personal account.** Your own projects and account runtimes. Nobody else has access.
- **Organization.** A shared account with a URL slug, several members, org-owned runtimes, and role-based access. Create one from **Organizations → New organization** in Profile settings, and you become the owner.

## Your profile

### Git email

Only you can change your handle and git email. When an agent commits on your behalf, it uses your git email override for the project, if set. Otherwise it uses your global git email, or your login email if both settings are blank.

In **Profile → Git email**, expand the project list to set or clear overrides across your organizations.

### Client MCP tokens

Personal access tokens let an external MCP client authenticate to the unc MCP server as you. Tokens can be named and revoked, and the secret is shown once, at creation, so store it somewhere safe. See the [PAT auth flow](/reference/mcp-tools) for how a token is exchanged for a session.

Go to **Profile → Client MCP**, click **Generate token**, and copy it.

Token format: `unc_pat_<24 random bytes, base64url>`

The token creation dialog has setup steps for Claude Code, Codex, and OpenCode: a snippet that registers the unc MCP server, then an instruction to paste into your agent so it installs the unc skill from `https://unc.sh/lib/skills/unc/SKILL.md` in its own skill format.

## Organization

### Member roles

Organization membership has three roles, and they govern who can administer the organization.

| Role       | Capabilities                                                                                                |
| ---------- | ----------------------------------------------------------------------------------------------------------- |
| **owner**  | Everything, including rename and delete. Cannot be removed or demoted from the UI. Each org has exactly one |
| **admin**  | Manage members, invitations, runtimes, and project links. Cannot touch the owner                            |
| **member** | Read access to org resources. Can use projects and runtimes                                                 |

An admin can set another member's role to `admin` or `member`, never to `owner`, and can remove any non-owner member except themselves.

### Invitations

Admins invite by email address or by existing user handle, and pick the invitee's role. With email delivery enabled, unc sends the acceptance link directly to the invitee. Without email delivery, copy the link and share it privately with the intended recipient. Admins can revoke either kind before it is accepted. It also has an expiry date, and expired invitations drop out of the pending list. An email can have only one pending invitation per organization; once it expires, inviting the same email again replaces it.

If a handle matches more than one user, unc refuses the invitation. Invite that person by email instead.

### Danger zone

Only the owner can rename the slug, which changes the org URL. Only the owner can click **Remove organization**, which asks you to type the slug to confirm. Removing an organization permanently deletes every project, task, agent, and member.
