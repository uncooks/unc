---
description: "How unc protects your credentials and code. The control plane, database and backups never hold an account credential they can read."
---

# Security

unc handles two things worth stealing: the credentials that reach your repositories and services, and your code. The design aims at one rule. The control plane, the database, and its backups never hold a sealed account credential they can read. Only a runtime belonging to the account opens it, for the request it was meant for. What agents print is a separate case. See [Inside the runtime](#inside-the-runtime).

## What it defends against

The model defends against two attackers:

- **A leaked database dump or backup.** Every stored credential is ciphertext, so the credential records in a dump contain no usable tokens.
- **A compromised control plane.** An attacker with code execution in the app finds ciphertext it cannot open. It also cannot send a token anywhere except the destination the token was sealed for.

On a self-hosted deployment, the operator runs the control plane and holds its root key. The model does not protect your data from the operator. If you run unc yourself, you are the operator.

## Two kinds of credentials

**Sealed credentials** are the ones your users enter for their projects:

- Git tokens
- Runtime env variables, such as LLM keys
- MCP server bearer tokens, static headers, and OAuth tokens

The control plane stores them and passes them around, but cannot read them. SSH keys go one step further. The browser seals an SSH key for a single push. unc doesn't store it.

**unc's own credentials** are the ones it needs to run its integrations: Slack bot tokens and signing secrets, GitHub App credentials, webhook secrets, and OAuth sign-in tokens. The control plane has to use these itself, for example to verify an incoming webhook, so it can decrypt them. They are encrypted under [`APP_SECRETS_KEYRING`](/reference/secrets#root-keys), which protects a leaked dump and nothing more.

## How sealing works

Each account has a key pair. When someone enters a credential, the browser seals it with the account's public key before sending it. Sealing needs only the public key, so you can enter or change a credential while no runtime is connected. The database keeps the ciphertext and the last four characters, which the UI shows so you can tell credentials apart.

For an account with an [external key broker](#who-holds-the-private-key), the broker signs the account public key under its trust anchor. The browser checks that signature before it seals, so the control plane can't swap in a key of its own. The control plane also delivers the trust anchor, so compare it with the one your broker publishes.

Each sealed value is bound to a purpose and a destination. A git token is bound to its repository's origin. An MCP credential is bound to the exact server URL, and a header to its name. The runtime checks the binding before it opens the value, so a git token cannot be replayed as an MCP header or sent to another host.

## Why the runtime makes the upstream calls

A credential that the control plane uses is a credential the control plane can read. So the control plane uses none of them. Everything that needs a sealed credential runs in the runtime:

- Clone, fetch, and push
- Repository probes and credential checks
- Pull requests, comments, CI checks and logs, and other GitHub and GitLab API calls
- Calls to the MCP servers you add, and their OAuth token refresh

The control plane sends the runtime the ciphertext and the request parameters, such as a repository URL, a branch, or a pull request title. The runtime opens the credential in memory, makes the call, and returns only the result. When an OAuth refresh returns new tokens, the runtime seals them with the account's public key before it sends them back.

This has a cost. Repository operations and MCP calls fail when no runtime belonging to the account is connected, even if the control plane is healthy. We think that is the right trade. The alternative is a control plane that holds every token in plaintext.

## Who holds the private key

The account private key opens sealed credentials, so where it lives decides who can read them. The component that holds it and hands it out is the key broker.

By default, the control plane is the key broker. It stores each account private key encrypted under [`LOCAL_KBS_MASTER_KEY`](/reference/secrets#root-keys). When a runtime connects and authenticates with its API key, the control plane decrypts its account's private keys. It sends them encrypted to a key pair that the runtime generated and keeps only in memory.

For these accounts, `LOCAL_KBS_MASTER_KEY` is the root of the scheme. A database dump alone can't open the sealed credentials. A dump together with the master key exposes every sealed credential. Lose the master key and every sealed credential is gone. Your users then have to enter them again.

An account can instead keep its private key in an [external key broker](/reference/secrets#external-key-broker). The control plane then stores only the public key. The broker releases the private key directly to a runtime that runs in a Kata VM and presents a launch statement that the control plane signed. A runtime outside such a VM can't serve that account. The master key plays no part for such an account.

Custody is fixed when the organization is created. Once you configure an external key broker, new organizations must use it. The master key then matters only for organizations created before.

## Inside the runtime

The runtime keeps the account private key in its own process memory. It never writes the key to disk, puts it in an environment variable, or hands it to an agent. An agent that gets one opened credential has that credential. An agent that got the private key would have every credential of the account, so the runtime guards the key more closely than the credentials it opens.

- The runtime process is non-dumpable, so other processes of the same user cannot read its memory or environment.
- On Linux, agents run in a [Landlock sandbox](/concepts/runtimes#isolation) that cannot reach the runtime's memory or its private files.
- Agents get an [explicit environment](/concepts/runtimes#agent-environment). The runtime's own environment doesn't reach them.
- The runtime's [Docker filter](/reference/runtime-images#docker) refuses privileged containers, host namespaces, and devices, so an agent cannot use a container to get around the sandbox.
- The runtime registers every value it opens that is at least 8 bytes long. It redacts registered values from events before they leave the runtime, so an agent that prints one into a transcript doesn't put it into the database. A shorter credential isn't registered. If an agent or process prints it, it reaches transcripts, diagnostics, and the database in plaintext.

## Limits

- **Agents can read the credentials they are given.** An LLM key in the runtime env reaches the agent's environment, because the agent has to use it. A malicious agent or toolchain can read and misuse that key.
- **Code is stored in plaintext.** Diffs, file contents, and transcripts are stored unencrypted in the database. The task chat, search, memory indexing, and Slack all need to read them.
- **Only a Kata runtime encrypts its disk.** A runtime from the Kata image keeps repositories, home directories, and Docker data on a store encrypted under the account key. See [Kata and dind images](/reference/configuration#kata-and-dind-images). Other runtimes keep them on plain disk.
- **The OAuth authorization-code exchange runs in the control plane.** The control plane receives the code in the browser redirect, exchanges it, and seals the returned tokens before it stores them. The tokens pass through the control plane's memory once.
- **Without Landlock, the sandbox is gone.** On kernels older than 6.2 and on macOS, agents run without the sandbox and can read the runtime's private files. See [Isolation](/concepts/runtimes#isolation).
- **The operator is trusted.** Whoever holds `LOCAL_KBS_MASTER_KEY` and the database can read every sealed credential of an account that the control plane brokers.
