---
description: "Reference for the secrets the unc control plane holds, signing secrets and root keys, and what losing or rotating each one costs."
---

# Secrets

The control plane holds two kinds of secret. Losing each costs you something different.

**Signing secrets** sign what the control plane hands out: user sessions, agent MCP sessions, file download URLs, and Slack action tokens. A changed signing secret invalidates everything signed with the old value. People sign in again, and runtimes need new API keys. No data is lost.

**Root keys** encrypt credentials that the control plane stores in the database. A root key is the only way to read those values back. If you lose it, the credentials it encrypted are gone for good, so a root key needs the same care as the database backup itself.

The database password is neither. It protects only the bundled PostgreSQL.

## Required values

Every Compose stack requires these five values in `.env`:

| Variable                 | Used for                                                                                   | Format                      |
| ------------------------ | ------------------------------------------------------------------------------------------ | --------------------------- |
| `BETTER_AUTH_SECRET`     | Signing user sessions and Slack action tokens, and hashing runtime API keys                | At least 32 characters      |
| `MCP_SESSION_JWT_SECRET` | Signing agent MCP sessions and file download URLs                                          | At least 16 characters      |
| `LOCAL_KBS_MASTER_KEY`   | Encrypting the account private keys the control plane holds. See [Master key](#master-key) | Exactly 64 hex characters   |
| `APP_SECRETS_KEYRING`    | Encrypting the credentials unc uses for its own integrations                               | Comma-separated `kid:hex64` |
| `POSTGRES_PASSWORD`      | The bundled `db` service. Compose puts it into `DATABASE_URL`, so keep it URL-safe         | Any URL-safe string         |

`scripts/init-env.sh` generates every one that is empty in `.env` and keeps every one that is set. It creates `.env` from `.env.example` first if `.env` is missing. It also generates the [Web Push](/reference/configuration#web-push) key pair, `VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY`, when both are empty. A new pair drops every device's push subscription, so the script keeps a pair once set.

```bash
./scripts/init-env.sh
```

To generate a hex secret by hand, use a separate one for each:

```bash
openssl rand -hex 32
```

With `NODE_ENV=production`, the control plane refuses to start if `BETTER_AUTH_SECRET` or `MCP_SESSION_JWT_SECRET` holds a published default.

The control plane stores runtime API keys as hashes keyed on `BETTER_AUTH_SECRET`. If you change that secret, every runtime API key stops working.

## External key broker

By default, the control plane holds every account private key, encrypted under `LOCAL_KBS_MASTER_KEY`. An external key broker keeps account keys out of the control plane, its database, and its backups. [Who holds the private key](/concepts/security#who-holds-the-private-key) explains what that buys you.

An external key broker has these parts:

- **[Trustee](https://github.com/confidential-containers/trustee)**, unmodified: KBS, Attestation Service, and RVPS.
- **`unc-release-authority`**, built from `runtime/src/bin/unc-release-authority.rs`, in front of the KBS. It creates, rotates, and retires account keys. It stores each private key as a Trustee resource and signs each public key under its trust anchor. Point `--upstream` at the KBS. The control plane calls it without credentials, so allow only the control plane's address with `--provision-allow-cidr`.
- **Trustee policies** that accept a launch statement signed by the control plane. The reference values pin the control plane's launch key, the runtime image digest, and the KBS URL.
- **`UNC_HARDENED_LAUNCH_KEY`** on the control plane. See [Launch signing key](#launch-signing-key).
- **Runtimes in Kata VMs.** Each VM gets init data naming the account, the runtime ID, the runtime image digest, and the KBS URL. unc doesn't ship a launcher that writes this init data. Your orchestration has to supply it.

Then set `UNC_HOSTED_KBS` to the broker's URL and trust anchor. From then on, creating an organization asks for **Key custody**. **unc KBS** uses this broker. **Your own KBS** takes the URL and trust anchor of a broker that the organization runs itself. Organizations created earlier keep their custody.

## Launch signing key

You need this key only with an [external key broker](#external-key-broker). There, a runtime in a Kata VM gets its account key from Trustee, not from the control plane. Trustee releases the key only to a runtime that presents a launch statement signed by the control plane. Before it signs, the control plane checks the runtime's API key, its account, its VM's init data, and its pinned image digest.

`UNC_HARDENED_LAUNCH_KEY` holds the signing key, as a multiline PKCS#8 RSA private key in PEM. Generate a dedicated key:

```bash
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:3072 -out launch-key.pem
```

Pin its public key in Trustee's `unc_hardened_launch_key` RVPS reference value. Keep the private key in the control plane's secret configuration only. Never put it in a VM's init data. Without the variable, the control plane signs nothing, and `/api/kbs/v0/launch-statement` returns 503.

## Root keys

Every app instance and every migration job must use the same `LOCAL_KBS_MASTER_KEY` and `APP_SECRETS_KEYRING`. `pnpm db:migrate` needs both, along with `DATABASE_URL`.

Store both keys away from the database, and include them in your backup and restore procedure. Without its key, an encrypted value is unreadable. The encryption protects a leaked database dump or backup. It does not protect a compromised control plane, its environment, or its host.

### Master key

`LOCAL_KBS_MASTER_KEY` matters only for organizations whose account key the control plane holds. Without an [external key broker](#external-key-broker), that is every organization. With one, it is only the organizations created before you set it up. [Who holds the private key](/concepts/security#who-holds-the-private-key) explains the choice.

For those organizations, the master key:

- Encrypts the account private key. That key opens every sealed credential: the git tokens, runtime env variables, and MCP server tokens and headers that users enter.
- Signs the admission tokens that their runtimes connect with.

Without a valid master key, the app still starts. It can't create such an organization, admit its runtimes, or migrate its sealed credentials. An organization whose key an external key broker holds never uses the master key. Compose requires a value either way.

The value is exactly 64 hex characters:

```bash
printf 'LOCAL_KBS_MASTER_KEY=%s\n' "$(openssl rand -hex 32)"
```

The master key can't be rotated. A changed key makes every account private key it encrypted unreadable, and with them every sealed credential of those organizations.

### App secrets keyring

`APP_SECRETS_KEYRING` encrypts these credentials:

- Slack bot tokens and signing secrets
- GitHub and GitLab webhook secrets
- OAuth account tokens
- Web Push authentication secrets
- Saved outgoing-webhook authentication credentials
- Pending MCP OAuth verifiers
- [GitHub App](/integrations/github-app) credentials

Each encrypted value is bound to its own row. An OAuth account token is bound to its user, provider and forge account, so a token copied into another account row does not decrypt. The keyring doesn't protect sealed credentials. The master key does.

The keyring is a comma-separated list of `kid:hex64` entries with no spaces. The first entry encrypts new values, and each entry decrypts the values written under its id. A key id is 1 to 32 lowercase letters, digits, or hyphens, and must be unique. For the first deployment, generate one entry:

```bash
printf 'APP_SECRETS_KEYRING=key1:%s\n' "$(openssl rand -hex 32)"
```

If the keyring is missing or malformed, the app stops before it connects to the database.

### Rotate the keyring

Keep the old key id and key bytes unchanged until the last step.

1. Generate a new key with `openssl rand -hex 32`, and put it first in `.env` under a new id:

   ```bash
   APP_SECRETS_KEYRING=key2:<new>,key1:<old>
   ```

2. Recreate the app with `docker compose up -d app`. New values now use `key2`. The `migrate` job reads the same `.env`.
3. Re-encrypt the existing rows. The app can stay online.

   ```bash
   docker compose run --rm --no-deps migrate npm run app-secrets:rotate
   docker compose run --rm --no-deps migrate npm run app-secrets:rotate -- --check
   ```

   For the production stack, add `-f docker-compose.prod.yml`. From source, run `pnpm app-secrets:rotate` and `pnpm app-secrets:rotate --check` in `app/`, with `DATABASE_URL` and the new keyring set.

4. Repeat both commands until `--check` exits 0. `--check` prints a count per column and exits nonzero while any row is still on another key.
5. Remove `key1` from the keyring and recreate the app. Keep the old key somewhere safe for as long as you keep backups encrypted under it.

Rotation updates rows in small batches with compare-and-set, so it never overwrites a value the app writes at the same time.

#### With several app instances

An instance cannot read values written with a key it does not have. During a rolling redeploy, an instance that already has `key2` first would write values that the instances still on the old keyring cannot read. Replace steps 1 and 2 with two redeploys:

1. Append the new key last, `key1:<old>,key2:<new>`, on every app instance and job, and redeploy every instance. Every instance can now read `key2` values.
2. Move it first, `key2:<new>,key1:<old>`, and redeploy every instance again.

Then continue from step 3. Trust `--check` only once every instance has `key2` first. An instance still on the old order keeps writing `key1` values, even after a check passes.
