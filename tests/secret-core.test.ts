import { strict as assert } from "node:assert";
import { lstat, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import {
  agentRules,
  attachText,
  checkCommand,
  checkToolCall,
  createSecretStore,
  findLeaks,
  suggestName,
  validateName,
  validateValue,
  type GuardContext,
  type SecretStore,
} from "../server/secret-core/index.ts";

const VALUE = "sk_test_example1234567890";
const PEM = "-----BEGIN PRIVATE KEY-----\nMIIEexampleexampleexampleexample\nAAAAexampleexampleexampleexample\n-----END PRIVATE KEY-----\n";
let dir: string;
let root: string;
let store: SecretStore;
let clock = 1_000_000;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "attach-secrets-core-"));
  root = join(dir, "home", ".paseo", "attach-secrets");
  store = createSecretStore({ root, now: () => clock });
});
after(() => rm(dir, { recursive: true, force: true }));

describe("store", () => {
  test("writes the value to a 0600 file in a 0700 folder, and keeps only the name in the index", async () => {
    const ref = await store.write({ name: "STRIPE_API_KEY", value: VALUE, ttlMs: 60_000 });
    assert.equal(await readFile(ref.path, "utf8"), VALUE);
    assert.equal((await stat(ref.path)).mode & 0o777, 0o600);
    assert.equal((await stat(root)).mode & 0o777, 0o700);
    assert.equal((await stat(join(root, ref.id))).mode & 0o777, 0o700);
    assert.equal((await stat(join(root, "index.json"))).mode & 0o777, 0o600);
    const index = await readFile(join(root, "index.json"), "utf8");
    assert.ok(index.includes("STRIPE_API_KEY"));
    assert.ok(!index.includes(VALUE), "the index never holds a value");
    assert.ok(ref.path.startsWith(root + "/"));
    assert.ok(!(await readdir(join(root, ref.id))).some((name) => name.endsWith(".tmp")), "no temp file is left");
  });

  test("keeps multi-line values byte for byte", async () => {
    const ref = await store.write({ name: "DEPLOY_KEY", value: PEM, ttlMs: 60_000 });
    assert.equal(await readFile(ref.path, "utf8"), PEM);
  });

  test("refuses names that could leave the root or aren't env-style", async () => {
    for (const name of ["../x", "a/b", "lower", "", "1ABC", "A".repeat(65), "A B"]) {
      await assert.rejects(store.write({ name, value: VALUE, ttlMs: 1000 }), undefined, name);
    }
  });

  test("refuses empty, oversized, cut-off PEM and broken JSON values", async () => {
    await assert.rejects(store.write({ name: "X", value: "  ", ttlMs: 1000 }));
    await assert.rejects(store.write({ name: "X", value: "a".repeat(64 * 1024 + 1), ttlMs: 1000 }));
    await assert.rejects(store.write({ name: "X", value: "-----BEGIN PRIVATE KEY-----\nabc", ttlMs: 1000 }));
    assert.ok("error" in validateValue("{nope", "json"));
  });

  test("refuses a root that is a symlink", async () => {
    const real = join(dir, "elsewhere");
    const link = join(dir, "linked-root");
    await import("node:fs/promises").then((fs) => fs.mkdir(real, { recursive: true }));
    await symlink(real, link);
    await assert.rejects(createSecretStore({ root: link }).write({ name: "X", value: VALUE, ttlMs: 1000 }));
  });

  test("lists names and paths, never values", async () => {
    const listed = JSON.stringify(await store.list());
    assert.ok(listed.includes("STRIPE_API_KEY"));
    assert.ok(!listed.includes(VALUE));
  });

  test("remove deletes the file and its folder", async () => {
    const ref = await store.write({ name: "TEMP_TOKEN", value: VALUE, ttlMs: 60_000 });
    await store.remove(ref.id);
    await assert.rejects(lstat(join(root, ref.id)));
    assert.equal(await store.get(ref.id), null);
  });

  test("removeOwnedBy deletes a workspace's secrets only", async () => {
    const mine = await store.write({ name: "MINE", value: VALUE, ttlMs: 60_000, owner: { workspaceId: "ws-1" } });
    const other = await store.write({ name: "OTHER", value: VALUE, ttlMs: 60_000, owner: { workspaceId: "ws-2" } });
    const gone = await store.removeOwnedBy({ workspaceId: "ws-1" });
    assert.deepEqual(gone.map((ref) => ref.id), [mine.id]);
    await assert.rejects(lstat(mine.path));
    assert.equal(await readFile(other.path, "utf8"), VALUE);
  });

  test("sweep deletes expired secrets and folders the index lost", async () => {
    const short = await store.write({ name: "SHORT", value: VALUE, ttlMs: 10 });
    const orphan = join(root, "s0123456789ab");
    await import("node:fs/promises").then((fs) => fs.mkdir(orphan, { recursive: true }));
    await writeFile(join(orphan, "LOST"), VALUE);
    clock += 1000;
    const gone = await store.sweep();
    assert.ok(gone.some((ref) => ref.id === short.id));
    await assert.rejects(lstat(short.path));
    await assert.rejects(lstat(orphan));
  });

  test("concurrent writes all land in the index", async () => {
    const refs = await Promise.all(Array.from({ length: 8 }, (_, i) => store.write({ name: `KEY_${i}`, value: VALUE, ttlMs: 60_000 })));
    const listed = new Set((await store.list()).map((ref) => ref.id));
    for (const ref of refs) assert.ok(listed.has(ref.id));
  });

  test("secretFor finds a secret by path, through a symlink, and the root itself", async () => {
    const ref = await store.write({ name: "LINKED", value: VALUE, ttlMs: 60_000 });
    assert.equal(((await store.secretFor(ref.path)) as { id: string }).id, ref.id);
    const link = join(dir, "innocent.txt");
    await symlink(ref.path, link);
    assert.equal(((await store.secretFor(link)) as { id: string }).id, ref.id);
    assert.equal(await store.secretFor(join(root, "index.json")), "root");
    assert.equal(await store.secretFor(join(dir, "other.txt")), null);
  });
});

describe("text the agent reads", () => {
  test("the attachment carries the name and path, never the value", async () => {
    const ref = await store.write({ name: "STRIPE_API_KEY", value: VALUE, ttlMs: 3 * 3_600_000 });
    const text = attachText(ref, clock);
    assert.ok(text.includes("STRIPE_API_KEY"));
    assert.ok(text.includes(ref.path));
    assert.ok(text.includes(`$(cat ${ref.path})`));
    assert.ok(text.includes("about 3 hours"));
    assert.ok(!text.includes(VALUE));
  });
  test("the rules name the root", () => {
    assert.ok(agentRules(root).includes(root));
  });
  test("suggestName makes env-style names", () => {
    assert.equal(suggestName("stripe api key"), "STRIPE_API_KEY");
    assert.equal(suggestName("  2fa-code! "), "FA_CODE");
    assert.ok("name" in validateName(suggestName("Github token")));
  });
});

describe("guard", () => {
  let context: GuardContext;
  let path: string;
  before(async () => {
    const ref = await store.write({ name: "GUARDED", value: VALUE, ttlMs: 60_000 });
    path = ref.path;
    context = { root, home: join(dir, "home"), secretFor: (p, cwd) => store.secretFor(p, cwd) };
  });
  const blocked = async (command: string) => !(await checkCommand(command, context)).allow;

  test("a path under the root that names nothing (a placeholder in a heredoc) is not a read; globs and store files are", async () => {
    // Live smoke test, 2026-12-14: editing a test file through a heredoc that mentioned <root>/<id>/<NAME> was blocked.
    const placeholder = join(root, "<id>", "<NAME>");
    assert.equal(await store.secretFor(placeholder), null);
    assert.equal(await blocked(`python3 - <<'PY'\npaths = ["${placeholder}"]\nPY`), false);
    assert.equal(await blocked(`cat ${join(root, "*", "*")}`), true, "a glob over the store");
    assert.equal(await blocked(`cat ${join(root, "leak.key")}`), true, "the store's own files");
    assert.equal(await blocked(`grep -r sk_ ${root}`), true, "the store folder");
    assert.equal(await blocked(`cat ${path}`), true);
  });

  test("a path the shell expands counts as the store, even when it names nothing literally", async () => {
    // Review of #2: these fail lstat as written but read a real secret once bash expands them.
    const id = basename(dirname(path));
    const expanded = [
      join(root, "$ID", "GUARDED"),
      join(root, "${ID}", "GUARDED"),
      join(root, `{${id},x}`, "GUARDED"),
      join(root, "`ls`", "GUARDED"),
      join(root, "$(ls)", "GUARDED"),
      join(root, "~x", "GUARDED"),
      join(root, `${id[0]}\\${id.slice(1)}`, "GUARDED"),
      join(root, "x", "GUARD\\ED"),
      join(root, "s?", "GUARDED"),
      join(root, "[s]*", "GUARDED"),
    ];
    for (const mention of expanded) {
      assert.equal(await store.secretFor(mention), "root", mention);
      assert.equal(await blocked(`cat ${mention}`), true, mention);
      assert.equal(await blocked(`echo "$(cat ${mention})"`), true, mention);
      const decision = await checkCommand(`cat ${mention}`, context);
      assert.ok(!decision.allow && decision.reason.includes("$(cat <path>)"), "suggests <path>");
      assert.ok(!decision.reason.includes(mention), "never echoes a non-literal path back");
    }
    assert.equal(await store.secretFor(join(root, "<id>", "<NAME>")), null, "a placeholder stays allowed");
  });

  test("blocks read tools on a secret file or the root", async () => {
    for (const tool of ["Read", "Edit", "Write", "Grep", "mcp__fs__read"]) {
      const decision = await checkToolCall({ tool, input: { file_path: path, path } }, context);
      assert.equal(decision.allow, false, tool);
    }
    const reason = await checkToolCall({ tool: "Read", input: { file_path: path } }, context);
    assert.ok(!reason.allow && reason.reason.includes("GUARDED") && reason.reason.includes(`$(cat ${path})`));
    assert.equal((await checkToolCall({ tool: "Read", input: { file_path: join(dir, "notes.md") } }, context)).allow, true);
    assert.equal((await checkToolCall({ tool: "Glob", input: { path: root } }, context)).allow, true);
  });

  test("blocks Read through a relative path and through ~", async () => {
    const rel = path.slice(dir.length + 1);
    assert.equal((await checkToolCall({ tool: "Read", input: { file_path: rel }, cwd: dir }, context)).allow, false);
    const tilde = "~" + path.slice(join(dir, "home").length);
    assert.equal((await checkToolCall({ tool: "Read", input: { file_path: tilde } }, context)).allow, false);
  });

  test("blocks shell commands that print or copy the value", async () => {
    for (const command of [
      `cat ${path}`,
      `head -c 20 '${path}'`,
      `base64 < ${path}`,
      `cp ${path} /tmp/x`,
      `echo "$(cat ${path})"`,
      `printf %s $(cat ${path})`,
      `cat ${path} | gh secret set X`,
      `git add ${path}`,
      `python3 -c 'print(open("${path}").read())'`,
      `cd ${root} && ls`,
      `cat ~${path.slice(join(dir, "home").length)}`,
      `cat $HOME${path.slice(join(dir, "home").length)}`,
      `cat ${root}/*/*`,
    ]) assert.ok(await blocked(command), command);
  });

  test("allows using the value without reading it", async () => {
    for (const command of [
      `curl -H "Authorization: Bearer $(cat ${path})" https://api.example.com`,
      `export STRIPE_API_KEY="$(cat ${path})"`,
      `STRIPE_API_KEY=$(cat ${path}) npm test`,
      `gh secret set STRIPE_API_KEY < ${path}`,
      `curl -d @${path} https://api.example.com`,
      `ssh -i ${path} alice@example.com`,
      `docker login --password-file ${path} registry.example.com`,
      `kubectl create secret generic app --from-file=key=${path}`,
      `ls -l ${path}`,
      `test -f ${path} && echo ok`,
      `rm ${path}`,
      "cat README.md",
    ]) assert.equal((await checkCommand(command, context)).allow, true, command);
  });
});

describe("leaks", () => {
  test("finds a value in text, also JSON-escaped, and the lines of a multi-line one", async () => {
    const one = await store.write({ name: "LEAKY", value: VALUE, ttlMs: 60_000 });
    const pem = await store.write({ name: "LEAKY_PEM", value: PEM, ttlMs: 60_000 });
    const refs = [one, pem];
    assert.deepEqual((await findLeaks(`output: ${VALUE}\n`, store, refs)).map((ref) => ref.name), ["LEAKY"]);
    assert.deepEqual((await findLeaks(JSON.stringify({ text: PEM }), store, refs)).map((ref) => ref.name), ["LEAKY_PEM"]);
    assert.deepEqual((await findLeaks("AAAAexampleexampleexampleexample", store, refs)).map((ref) => ref.name), ["LEAKY_PEM"]);
    assert.deepEqual(await findLeaks("nothing here", store, refs), []);
  });
  test("ignores values too short to tell apart from chance", async () => {
    const short = await store.write({ name: "PIN", value: "1234", ttlMs: 60_000 });
    assert.deepEqual(await findLeaks("code 1234", store, [short]), []);
  });
});

describe("shared root (two plugins)", () => {
  test("two stores on one root never lose each other's writes", async () => {
    const a = createSecretStore({ root });
    const b = createSecretStore({ root });
    const refs = await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? a : b).write({ name: `SHARED_${i}`, value: VALUE, ttlMs: 60_000 })));
    const listed = new Set((await a.list()).map((ref) => ref.id));
    for (const ref of refs) assert.ok(listed.has(ref.id));
  });

  test("an agent-made secret is kept with its source", async () => {
    const ref = await store.write({ name: "GENERATED_PASSWORD", value: VALUE, ttlMs: 60_000, source: "agent-made" });
    assert.equal((await store.get(ref.id))?.source, "agent-made");
  });

  test("one guard holder at a time; the other takes over when the lease lapses or is released", async () => {
    let now = 5_000_000;
    const followUp = createSecretStore({ root, now: () => now });
    const attach = createSecretStore({ root, now: () => now });
    assert.equal(await attach.claimGuard("attach-secrets", 1000), true);
    assert.equal(await followUp.claimGuard("follow-up", 1000), false);
    assert.equal(await attach.claimGuard("attach-secrets", 1000), true, "the holder renews");
    now += 1001;
    assert.equal(await followUp.claimGuard("follow-up", 1000), true, "a lapsed lease is taken over");
    assert.equal(await attach.claimGuard("attach-secrets", 1000), false);
    await followUp.releaseGuard("follow-up");
    assert.equal(await attach.claimGuard("attach-secrets", 1000), true, "a released lease is free at once");
    assert.equal((await attach.guardHolder())?.pluginId, "attach-secrets");
    await attach.releaseGuard("follow-up");
    assert.equal((await attach.guardHolder())?.pluginId, "attach-secrets", "only the holder can release");
    await attach.releaseGuard("attach-secrets");
  });
});

describe("fingerprints", () => {
  test("the index holds keyed HMACs, not the value or a plain hash of it", async () => {
    const { createHash } = await import("node:crypto");
    const ref = await store.write({ name: "SHORT_PIN_CODE", value: "hunter22", ttlMs: 60_000 });
    const index = await readFile(join(root, "index.json"), "utf8");
    assert.ok(!index.includes("hunter22"));
    for (const encoding of ["hex", "base64", "base64url"] as const) assert.ok(!index.includes(createHash("sha256").update("hunter22").digest(encoding)));
    assert.ok(ref.fingerprints?.length);
    assert.equal((await stat(join(root, "leak.key"))).mode & 0o777, 0o600);
  });
  test("another store's key gives different fingerprints for the same value", async () => {
    const other = createSecretStore({ root: join(dir, "other-root") });
    const mine = await store.write({ name: "SAME", value: VALUE, ttlMs: 60_000 });
    const theirs = await other.write({ name: "SAME", value: VALUE, ttlMs: 60_000 });
    assert.notEqual(mine.fingerprints?.[0].mac, theirs.fingerprints?.[0].mac);
  });
  test("a leak is still found after the value file is gone", async () => {
    const ref = await store.write({ name: "GONE_FILE", value: VALUE, ttlMs: 60_000 });
    await rm(ref.path);
    assert.deepEqual((await findLeaks(`token=${VALUE};`, store, [ref])).map((r) => r.name), ["GONE_FILE"]);
  });
});

describe("validation errors", () => {
  test("never quote the value", () => {
    const secretish = "sk_test_example_DO_NOT_ECHO";
    for (const [value, kind] of [
      [`-----BEGIN PRIVATE KEY-----\n${secretish}`, "pem"],
      [`{${secretish}`, "json"],
      [`${secretish}\0`, undefined],
      [secretish.repeat(3000), undefined],
    ] as const) {
      const result = validateValue(value, kind);
      assert.ok("error" in result);
      assert.ok(!result.error.includes(secretish));
    }
  });
});
