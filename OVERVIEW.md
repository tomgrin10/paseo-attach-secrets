Attach Secrets lets you give an agent an API key, a password or a certificate without the value entering the chat.

Pick **Attach Secret** in the composer's **+** menu, name the secret and paste its value into a masked box. The value is saved to a private file on the agent's host. The message carries only the name, the file's path and how to use it in a command, so the value never reaches the chat, the transcript or the model.

## How it works

- Files live in the Paseo home's `secrets` folder: folders `0700`, files `0600`, written atomically and never through a symlink. Multi-line keys and certificates keep their line breaks; a cut-off PEM or broken JSON is caught before saving. Values are limited to 64 KiB.
- The agent is told to use the file without reading it: `"$(cat <path>)"` as an argument, a tool's file flag, or stdin.
- For Claude Code agents, a `PreToolUse` hook blocks reads of a secret file (Read, Grep, Edit, `cat` and similar) and explains the alternatives. While a secret is attached, it is merged into each Claude Code config folder Paseo's Claude agents use; it is taken out when the last secret goes or the plugin is turned off. It stops accidents, not an agent determined to print a value it can use.
- After each turn the plugin checks what the agent said and ran for attached values, using keyed fingerprints rather than the values, and notifies you if one appears so you can rotate it.

## Lifetime

Files are deleted after 24 hours by default (1 hour, 8 hours or 7 days in the plugin's settings), when their workspace is archived, or at once when you remove the chip before sending.

## Agent tools

`attach_secrets_list` returns the names, paths and deletion times of the secrets attached in the agent's workspace, never a value. `attach_secrets_delete` deletes one of them by name; an agent can delete only its own workspace's secrets.

## Requirements

Paseo 0.21 or newer, on Linux or macOS. The read guard needs Claude Code; other agents get the instructions and the leak check. No accounts or network access.
