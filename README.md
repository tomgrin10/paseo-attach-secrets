<img src="https://raw.githubusercontent.com/tomgrin10/paseo-attach-secrets/main/assets/icon.png" width="80" height="80" alt="Attach Secrets icon">

# Attach Secrets

[![npm version](https://img.shields.io/npm/v/paseo-attach-secrets?color=cb3837)](https://www.npmjs.com/package/paseo-attach-secrets)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.21-8A63D2)](https://paseo.sh)
[![License](https://img.shields.io/github/license/tomgrin10/paseo-attach-secrets?color=2563eb)](LICENSE)

Give an agent an API key, a password or a certificate without pasting it into the chat.

![The composer's + menu open, with Attach Secret next to Add image, Add issue or PR and Upload file](docs/media/attach-secrets-menu.png)

Pick **Attach Secret** in the composer's **+** menu, name it, paste the value. The value goes to a private file on the
agent's host. The message carries only the name, the file's path and how to use it, so the value never lands in the
chat, the transcript or the model's context.

![The secret box: a name, a masked value, and where the value goes](docs/media/attach-secrets-box.png)

## Install

```sh
paseo plugin install npm:paseo-attach-secrets
```

You need Paseo 0.21 or later on the machine Paseo runs on.

## How it works

1. **+ → Attach Secret.** Type a name, like `stripe api key` (it becomes `STRIPE_API_KEY`), and paste the value in the box.
   The value is masked; the eye shows it. Multi-line keys and certificates keep their line breaks, and a cut-off PEM
   or broken JSON is caught before anything is saved.
2. **Attach.** The value is written to `~/.paseo/secrets/<id>/STRIPE_API_KEY` (folders `0700`, file `0600`, written to
   a temporary file and renamed, never through a symlink). The composer shows a chip with the name only.
3. **Send.** The agent reads:

   ```
   Secret STRIPE_API_KEY is in the file ~/.paseo/secrets/s3f9c2a7d41e0/STRIPE_API_KEY (the user attached it; the value is not in this conversation).
   Use it without reading it: pass "$(cat …)" as an argument, use the tool's file flag (--password-file …, ssh -i …), or feed it on stdin (gh secret set NAME < …).
   Never print, echo, log, copy, commit or write the value into code, and never open the file with a read tool.
   The file is deleted in about 24 hours or when this workspace is archived. If you need it longer, ask the user.
   ```

![What the agent does with it: the blocked read, then the key used through its file](docs/media/attach-secrets-agent.png)

Remove the chip before sending and the file is deleted right away.

## What keeps the value out of the chat

- **The message never has it.** Only the name and the path cross to the agent.
- **A guard for Claude Code.** A `PreToolUse` hook stops `Read`, `Grep`, `Edit` and shell reads (`cat`, `head`,
  `base64`, `cp`, `echo "$(cat …)"`) of a secret file, and tells the agent the forms that use it without printing it.
  It is in Claude's settings only while at least one secret is attached on the host, so with no secrets no tool call
  pays for it. While it is in, it is added to every Claude Code config folder Paseo's Claude agents use, including
  per-account folders, merged next to your own hooks, and taken out when the last secret goes (expiry, removal,
  archive) or the plugin is turned off.
- **A backstop for everything else.** After each turn the plugin looks for attached values in what the agent said
  and ran. If one shows up, you get a notification naming the secret, so you can rotate it. It compares keyed
  fingerprints (HMAC with a random key kept beside the store), never the values themselves.

Be clear about what this is: the guard stops accidents, not an agent that is set on reading a value it is allowed to
use. A command that can use a secret can also print it. Codex and other agents get the same instructions but no
hook; the leak check covers them.

## Lifetime

A secret's file is deleted after 24 hours (1 hour, 8 hours or 7 days in Settings), when its workspace is archived,
or at once when you remove its chip before sending. Settings → Plugins → Attach Secrets shows the lifetime, the
guard and how many secrets are on the host.

![Settings: lifetime and the guard](docs/media/attach-secrets-settings.png)

## For agents

- `attach_secrets_list` lists the secrets attached in the agent's workspace: name, file and when it is deleted.
  Never a value.
- `attach_secrets_delete` deletes one of them by name, as removing its chip would. An agent can delete only the
  secrets of its own workspace.

## Other plugins

- [Follow-up](https://github.com/tomgrin10/paseo-follow-up): every agent, one inbox.
- [Transcript Search](https://github.com/tomgrin10/paseo-transcript-search): find what was said in any past session.
- [Defer](https://github.com/tomgrin10/paseo-defer): send a message later.
- [Vitals](https://github.com/tomgrin10/paseo-vitals): host meters and per-agent memory.
