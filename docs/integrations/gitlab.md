---
description: "Let members sign in to unc with their GitLab account, on gitlab.com or a self-hosted GitLab."
---

# GitLab sign-in

Members can sign in to unc with their GitLab account, on gitlab.com or on a self-hosted GitLab. Sign-in finds an existing unc user and never creates one. Invite the user first.

GitLab sign-in doesn't give unc access to repositories. For that, use a [GitLab bot](./gitlab-bot.md) or a personal access token.

## gitlab.com

The operator of the unc instance sets this up.

1. On gitlab.com, create an OAuth application with the redirect URI `UNC_PUBLIC_URL/api/auth/callback/gitlab` and the scopes `openid`, `email`, `read_user`, and `write_repository`.
2. Set [`GITLAB_COM_OAUTH_CLIENT_ID` and `GITLAB_COM_OAUTH_CLIENT_SECRET`](/reference/configuration#integrations) on the control plane and restart it.

The sign-in page then offers **Continue with GitLab**. To use GitLab for sign-in, first sign in to unc and link it from **Profile settings → Profile → Linked accounts**. Matching email addresses do not link accounts.

## Self-hosted GitLab

An owner or admin of the unc organization adds the instance.

1. Open **Organization settings → Integrations → Add integration → GitLab instance**. unc shows the **Redirect URI** for this instance.
2. On your GitLab, create an OAuth application with that redirect URI and the scopes `openid`, `email`, `read_user`, and `write_repository`.
3. Enter the **GitLab URL**, the **Application ID**, and the **Secret**. Click **Add GitLab instance**.

Each member links their GitLab identity once from **Profile settings → Profile → Linked accounts**. A self-hosted instance never links an identity on its own. After that, members sign in with **Continue with self-hosted GitLab**, entering the organization slug and the GitLab URL.

Removing the instance also removes every identity linked through it.

### GitLab on a private network

unc refuses a GitLab URL that resolves to a private address. To allow one, an instance admin opens **Profile settings → Instance → Private GitLab hosts** and enters one rule per line:

```text
gitlab.corp=10.0.0.0/8|fd00::/8
forge.internal
```

A rule is an exact lowercase hostname, with no wildcard or port. To limit the addresses a host may resolve to, add `=` and CIDRs separated by `|`. A loopback or link-local address needs an explicit CIDR. Saving applies the rules without a restart. An empty list allows no private host.
