# Attach Secrets

Paseo 0.21.0 or newer. A trusted plugin with client and server entries.

- `server/secret-core/` is the **secret core**: the store, the guard, the leak scan and the agent text. It imports only
  `node:` modules and its own files (with `.ts` extensions), never Paseo, so it can move to paseo-plugin-kit as-is and
  Follow-up can share it. Keep it that way; `tests/secret-core.test.ts` covers it.
- The store root is shared: `<PASEO_HOME>/secrets`. Another plugin (Follow-up) may write to it too, so every index
  change goes through the cross-process lock, and only the guard lease holder (`claimGuard`) installs the Claude Code
  hook and appends `agentRules()`.
- **A value never leaves its file**: not in an attachment, an RPC reply, an error message, a log line, the index or a
  tool result. Errors describe the problem without quoting the value. Tests assert this; keep them.
- The + menu is `addAttachmentSource`: its picker returns one "New secret" row, which arrives as a placeholder
  attachment. The box is hosted by `addChatFooterItem` in agent chats and by the composer item elsewhere: on web,
  Paseo presents a modal only from an active surface, and an item that draws nothing sits in the toolbar's hidden
  measuring slot (`client/secret-box.tsx`).
- The Claude Code hook (`server/claude-hooks.ts`) asks the plugin over a unix socket and fails open when nobody
  answers. It is merged into every Claude config folder Paseo's Claude agents use: the daemon's, `~/.claude`, any
  `CLAUDE_CONFIG_DIR` an agent opens with, and (Linux) folders of running Claude processes whose `PASEO_HOME` is ours.
  Write through symlinks, keep one `.attach-secrets.bak`, never clobber other hooks, never write a settings file
  outside the temp dir from a store inside it (tests and harness runs).
- Be honest in UI and docs: the guard stops accidental reads, not a determined agent; the leak scan is the backstop.
- Client code: React Native primitives only; DOM access only in `client/web.ts`.
- Verify with `npm ci`, `npm run verify`, `npm pack --dry-run`, then renders through `~/paseo-harness/tools/harness-slot`.

## Public repo: no real identifiers

This repository and everything built from it are public. Never write the developer's employer, its domains, real
hostnames, colleagues, customers, work emails or absolute home paths in code, tests, docs, screenshots, commits or PR
text. Use `example`, `alice@example.com`, `/home/user`. Example secrets are invented (`sk_test_example…`).

## Releases

Betas ship as `X.Y.Z-beta.N` on npm's `beta` tag. This plugin needs no rc (Tom, 2026-12-14: "a simple one, just
test and release"): a beta is tested live, then the stable ships. Tag the exact main commit;
`.github/workflows/publish-npm.yml` publishes with npm trusted publishing. It is self-contained, because the kit is not
on npm and `allow-git=none` bans git dependencies. Keep its filename: npm's trusted publisher names it. Stable tags need
`release-notes/<version>.md`.

**After every stable, update the plugin's listing.** As soon as npm's `latest` shows the new stable (never a beta or an rc), open a PR on [getpaseo/plugins](https://github.com/getpaseo/plugins) titled `Bump tomgrin10/attach-secrets to X.Y.Z`. Don't wait for the registry's bump bot. In `plugins/tomgrin10/attach-secrets.json`, repin the artifact (version, `resolved` and `integrity` from npm), set `repository.commit` to the commit `vX.Y.Z` points to and `reviewedAt` to now. Replace the previous release's review evidence: rewrite every `passed` entry that names the old version (the `integrity` summary at least) for the new tarball, and point `review.reviewUrl` at the new PR once it is open (a second commit on the same branch). Then compare the old and new npm tarballs and update the `review` block to match what the new version does: a `changes` entry, plus every capability, note or dependency entry the release widens ([REVIEW.md](https://github.com/getpaseo/plugins/blob/main/REVIEW.md)). Never understate it. Run `npm run validate -- --changed --online` there, open the PR, and never merge it or nudge the maintainers. If the icon, name, description or screenshots changed, check that https://paseo.sh/plugins/tomgrin10/attach-secrets shows the new ones too.
