import { strict as assert } from "node:assert";
import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";
import { HOOK_MARKER, HOOK_MATCHER, hookCommand, installInto, reconcileSettings } from "../server/claude-hooks.ts";
import { SecretsService } from "../server/service.ts";
import { suggestName as coreSuggest } from "../server/secret-core/index.ts";
import { describeValue, suggestName } from "../shared/shape.ts";
import { newSecretRow } from "../shared/item.ts";

const VALUE = "sk_test_example1234567890";
let dir: string;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "attach-secrets-plugin-"));
});
after(() => rm(dir, { recursive: true, force: true }));

const service = (root: string, notes: string[] = [], guard = false) =>
  new SecretsService({
    root,
    readSettings: async () => ({ lifetime: "24h", guard }),
    notify: async ({ title }) => void notes.push(title),
  });

describe("settings.json entry", () => {
  const others = {
    model: "opus",
    hooks: {
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "node other.mjs # someone-else" }] }],
      Stop: [{ hooks: [{ type: "command", command: "node follow-up.mjs" }] }],
    },
  };

  test("adds one entry, keeps every other hook, and is idempotent", () => {
    const once = reconcileSettings(others, "/home/user/.paseo/secrets/guard-hook.mjs", "/home/user");
    const twice = reconcileSettings(once, "/home/user/.paseo/secrets/guard-hook.mjs", "/home/user");
    assert.deepEqual(once, twice);
    assert.equal(once.model, "opus");
    assert.equal(once.hooks?.Stop?.length, 1);
    const pre = once.hooks?.PreToolUse ?? [];
    assert.equal(pre.length, 2);
    assert.equal(pre[0].hooks?.[0].command, "node other.mjs # someone-else");
    assert.equal(pre[1].matcher, HOOK_MATCHER);
    assert.ok(pre[1].hooks?.[0].command?.endsWith(HOOK_MARKER));
    assert.ok(pre[1].hooks?.[0].command?.includes(`"$HOME"/'.paseo/secrets/guard-hook.mjs'`));
  });

  test("removing takes out only the guard and leaves the file as it was", () => {
    const added = reconcileSettings(others, "/home/user/.paseo/secrets/guard-hook.mjs", "/home/user");
    assert.deepEqual(reconcileSettings(added, null, "/home/user"), others);
    assert.deepEqual(reconcileSettings({}, null), {});
  });

  test("installInto writes through a symlinked settings file, backs it up once, and skips one it can't parse", async () => {
    const config = join(dir, "claude-account");
    await mkdir(config, { recursive: true });
    const real = join(dir, "dotfiles-settings.json");
    await writeFile(real, JSON.stringify(others));
    await symlink(real, join(config, "settings.json"));
    const script = join(dir, "secrets", "guard-hook.mjs");
    assert.equal(await installInto(join(config, "settings.json"), script, { storeRoot: join(dir, "secrets") }), "changed");
    assert.equal(await installInto(join(config, "settings.json"), script, { storeRoot: join(dir, "secrets") }), "unchanged");
    assert.ok((await lstat(join(config, "settings.json"))).isSymbolicLink(), "the link survives");
    assert.equal(await readlink(join(config, "settings.json")), real);
    assert.ok((await readFile(real, "utf8")).includes(HOOK_MARKER));
    assert.deepEqual(JSON.parse(await readFile(`${real}.attach-secrets.bak`, "utf8")), others);
    assert.equal(await installInto(join(config, "settings.json"), null, { storeRoot: join(dir, "secrets") }), "changed");
    assert.deepEqual(JSON.parse(await readFile(real, "utf8")), others);
    await writeFile(join(dir, "broken.json"), "{ not json");
    assert.equal(await installInto(join(dir, "broken.json"), script, { storeRoot: join(dir, "secrets") }), "skipped");
    assert.equal(await readFile(join(dir, "broken.json"), "utf8"), "{ not json");
  });

  test("a store under the temp dir never writes a settings file outside it", async () => {
    const outside = join(process.cwd(), ".not-written.json");
    assert.equal(await installInto(outside, join(dir, "x.mjs"), { storeRoot: join(dir, "secrets") }), "skipped");
    await assert.rejects(stat(outside));
  });
});

describe("composer flow", () => {
  test("the message carries the name, path and how to use it, never the value", async () => {
    const secrets = service(join(dir, "flow"));
    const created = await secrets.create({ name: "stripe api key", value: VALUE });
    assert.ok(created.ok);
    const item = created.item;
    assert.equal(item.title, "STRIPE_API_KEY");
    assert.ok(!JSON.stringify(item).includes(VALUE), "no field of the attachment holds the value");
    assert.ok(item.text.includes("$(cat "));
    const [ref] = await secrets.store.list();
    assert.ok(item.text.includes(ref.path));
    assert.equal((await stat(ref.path)).mode & 0o777, 0o600);
    assert.equal(await readFile(ref.path, "utf8"), VALUE);
  });

  test("the attachment text never mentions the file with an at-sign (Claude Code would read it in)", async () => {
    const secrets = service(join(dir, "mention"));
    const created = await secrets.create({ name: "MENTION", value: VALUE });
    assert.ok(created.ok);
    assert.ok(!/@['"]?[~/.$]|@\S*\//.test(created.item.text), created.item.text);
  });

  test("a secret is listed for its agent during the turn that brought it", async () => {
    const secrets = service(join(dir, "during"));
    const created = await secrets.create({ name: "DURING", value: VALUE });
    assert.ok(created.ok);
    const agent = { id: "agent-7", workspaceId: "ws-7" };
    assert.deepEqual(await secrets.secretsFor(agent), [], "unbound: no agent sees it");
    // What the turn-start hook and the tools do: bind from the running turn's timeline.
    await secrets.bind(agent, JSON.stringify({ entries: [{ type: "user_message", attachments: [{ id: created.item.id }] }] }));
    assert.deepEqual((await secrets.secretsFor(agent)).map((s) => s.name), ["DURING"]);
    assert.deepEqual(await secrets.secretsFor({ id: "agent-8", workspaceId: "ws-8" }), []);
  });

  test("bad input comes back on the right field, without the value", async () => {
    const secrets = service(join(dir, "flow-errors"));
    const noName = await secrets.create({ name: "!!!", value: VALUE });
    assert.ok(!noName.ok && noName.field === "name");
    const cut = await secrets.create({ name: "KEY", value: "-----BEGIN PRIVATE KEY-----\nsk_test_cut" });
    assert.ok(!cut.ok && cut.field === "value" && !cut.error.includes("sk_test_cut"));
  });

  test("removing the chip before sending deletes the file", async () => {
    const secrets = service(join(dir, "discard"));
    const created = await secrets.create({ name: "TEMP", value: VALUE });
    assert.ok(created.ok);
    const [ref] = await secrets.store.list();
    await secrets.discard(created.item.id, true);
    await assert.rejects(lstat(ref.path));
  });

  test("a sent secret is bound to its workspace and deleted when it is archived", async () => {
    const secrets = service(join(dir, "archive"));
    const created = await secrets.create({ name: "DEPLOY_TOKEN", value: VALUE });
    assert.ok(created.ok);
    const turn = JSON.stringify({ entries: [{ type: "user_message", attachments: [{ id: created.item.id, text: created.item.text }] }] });
    const { bound } = await secrets.afterTurn({ id: "agent-1", workspaceId: "ws-1", title: "Fix deploy" }, turn);
    assert.equal(bound.length, 1);
    assert.equal(bound[0].owner.workspaceId, "ws-1");
    assert.deepEqual((await secrets.secretsFor({ id: "agent-2", workspaceId: "ws-1" })).map((s) => s.name), ["DEPLOY_TOKEN"]);
    assert.deepEqual(await secrets.secretsFor({ id: "agent-3", workspaceId: "ws-2" }), []);
    assert.ok(!JSON.stringify(await secrets.secretsFor({ id: "agent-2", workspaceId: "ws-1" })).includes(VALUE));
    const sentDiscard = await secrets.discard(created.item.id, true);
    assert.equal(sentDiscard.ok, false, "a sent secret is never deleted as a dropped chip");
    await secrets.workspaceArchived("ws-1");
    assert.deepEqual(await secrets.store.list(), []);
  });

  test("a value that shows up in a turn raises one notification", async () => {
    const notes: string[] = [];
    const secrets = service(join(dir, "leak"), notes);
    await secrets.create({ name: "LEAKED_KEY", value: VALUE });
    const turn = JSON.stringify({ entries: [{ type: "tool_call", output: `token is ${VALUE}` }] });
    await secrets.afterTurn({ id: "agent-1", workspaceId: "ws-1", title: "Debug" }, turn);
    await secrets.afterTurn({ id: "agent-1", workspaceId: "ws-1", title: "Debug" }, turn);
    assert.deepEqual(notes, ["LEAKED_KEY showed up in the chat"]);
  });

  test("the picker's row carries what was typed, and names match the core's rule", () => {
    assert.ok(newSecretRow("stripe key").title.includes("stripe key"));
    for (const typed of ["stripe api key", "  2fa-code! ", "Github token", "a.b.c"]) assert.equal(suggestName(typed), coreSuggest(typed));
    assert.ok(describeValue("-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n").startsWith("PEM private key · 3 lines · "));
    assert.ok(!describeValue(VALUE).includes("sk_"));
  });
});

describe("guard end to end", () => {
  test("the hook script blocks cat of a secret and allows $(cat …) through the plugin's socket", async () => {
    const root = join(dir, "guarded");
    const secrets = service(root, [], true);
    await secrets.start();
    try {
      const created = await secrets.create({ name: "GUARDED", value: VALUE });
      assert.ok(created.ok);
      const [ref] = await secrets.store.list();
      const script = join(root, "guard-hook.mjs");
      assert.ok((await stat(script)).isFile());
      // Async: the plugin answers on this process's event loop, so a sync spawn would wait on itself.
      const ask = (tool_name: string, tool_input: unknown) =>
        new Promise<{ status: number | null; stdout: string }>((done) => {
          const child = spawn("node", [script]);
          let stdout = "";
          child.stdout.on("data", (chunk) => (stdout += chunk));
          child.on("close", (status) => done({ status, stdout }));
          child.stdin.end(JSON.stringify({ tool_name, tool_input, cwd: dir }));
        });
      const blocked = await ask("Bash", { command: `cat ${ref.path}` });
      assert.equal(blocked.status, 0);
      const decision = JSON.parse(blocked.stdout);
      assert.equal(decision.hookSpecificOutput.permissionDecision, "deny");
      assert.ok(decision.hookSpecificOutput.permissionDecisionReason.includes("GUARDED"));
      assert.ok(!blocked.stdout.includes(VALUE));
      assert.equal(JSON.parse((await ask("Read", { file_path: ref.path })).stdout).hookSpecificOutput.permissionDecision, "deny");
      assert.equal((await ask("Bash", { command: `curl -H "Authorization: Bearer $(cat ${ref.path})" https://api.example.com` })).stdout, "");
      assert.equal((await ask("Read", { file_path: join(dir, "README.md") })).stdout, "");
      assert.ok(secrets.rulesForAgents()?.includes(root));
    } finally {
      await secrets.stop();
    }
    // Stopped: the hook fails open and the lease is free.
    assert.equal(await secrets.store.guardHolder(), null);
  });
});

describe("hook only while a secret is live", () => {
  test("the entry goes in with the first secret and out with the last (removal, agent delete, expiry, archive)", async () => {
    const root = join(dir, "armed");
    const claude = join(dir, "claude-armed");
    await mkdir(claude, { recursive: true });
    await writeFile(join(claude, "settings.json"), "{}\n");
    const hooked = async () => (await readFile(join(claude, "settings.json"), "utf8")).includes(HOOK_MARKER);
    const secrets = service(root, [], true);
    secrets.noteClaudeDir(claude);
    await secrets.start();
    try {
      assert.equal(await hooked(), false, "no secret: no hook, so no tool call pays for it");
      assert.equal((await secrets.status()).guard.state, "idle");

      const first = await secrets.create({ name: "FIRST", value: VALUE });
      const second = await secrets.create({ name: "SECOND", value: VALUE + "2" });
      assert.ok(first.ok && second.ok);
      assert.equal(await hooked(), true);
      assert.equal((await secrets.status()).guard.state, "on");

      await secrets.discard(first.item.id, true);
      assert.equal(await hooked(), true, "one secret is still live");

      const turn = JSON.stringify({ attachments: [{ id: second.item.id }] });
      await secrets.afterTurn({ id: "agent-1", workspaceId: "ws-1", title: null }, turn);
      const foreign = await secrets.deleteFor({ id: "agent-9", workspaceId: "ws-2" }, "SECOND");
      assert.equal(foreign.deleted, false, "an agent can't delete another workspace's secret");
      assert.equal(await hooked(), true);
      const own = await secrets.deleteFor({ id: "agent-2", workspaceId: "ws-1" }, "SECOND");
      assert.equal(own.deleted, true);
      assert.equal(await hooked(), false, "the last secret went: the hook is out");
      assert.equal((await secrets.status()).guard.state, "idle");

      const expiring = await secrets.create({ name: "EXPIRING", value: VALUE });
      assert.ok(expiring.ok);
      assert.equal(await hooked(), true);
      await secrets.store.update(expiring.item.id, { expiresAt: Date.now() - 1 });
      await secrets.sweep();
      assert.equal(await hooked(), false, "expiry takes it out");

      const archived = await secrets.create({ name: "ARCHIVED", value: VALUE });
      assert.ok(archived.ok);
      await secrets.afterTurn({ id: "agent-3", workspaceId: "ws-3", title: null }, JSON.stringify({ id: archived.item.id }));
      assert.equal(await hooked(), true);
      await secrets.workspaceArchived("ws-3");
      assert.equal(await hooked(), false, "archive takes it out");
    } finally {
      await secrets.stop();
    }
  });
});
