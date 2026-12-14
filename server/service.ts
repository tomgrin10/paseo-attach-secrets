import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";
import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { lifetimeLabel, lifetimeMs, PLUGIN_ID, type Lifetime } from "../shared/contracts.ts";
import { newSecretRow, secretItem } from "../shared/item.ts";
import { discoverClaudeDirs, HOOK_SCRIPT, hookSource, installInto } from "./claude-hooks.ts";

import {
  agentRules,
  attachText,
  checkToolCall,
  createSecretStore,
  findLeaks,
  suggestName,
  validateName,
  validateValue,
  type SecretRef,
  type SecretStore,
} from "./secret-core/index.ts";

/** Each holder listens on its own socket and points the shared hook script at it, so a takeover never unlinks the other's. */
const SOCKET = `guard-${PLUGIN_ID}.sock`;

/**
 * Unix socket paths are capped near 104 bytes. Under a long home the socket moves to a private
 * per-user folder in /tmp, named by a hash of the root.
 */
async function socketPath(root: string): Promise<string> {
  const preferred = join(root, SOCKET);
  if (Buffer.byteLength(preferred) <= 100) return preferred;
  const folder = join("/tmp", `paseo-secrets-${process.getuid?.() ?? "user"}`);
  await mkdir(folder, { recursive: true, mode: 0o700 });
  await chmod(folder, 0o700);
  return join(folder, `${createHash("sha256").update(root).digest("hex").slice(0, 12)}-${PLUGIN_ID}.sock`);
}

export const README_HOW = "https://github.com/tomgrin10/paseo-attach-secrets#how-it-works";
const SWEEP_MS = 10 * 60_000;
const LEASE_RENEW_MS = 30_000;
const SCAN_DEBOUNCE_MS = 60_000;
/** A chip that left the composer without a sure sign it was sent waits this long for its message. */
const UNSENT_GRACE_MS = 10 * 60_000;

export function paseoHome(): string {
  const raw = process.env.PASEO_HOME ?? "~/.paseo";
  if (raw === "~") return homedir();
  return resolve(raw.startsWith("~/") ? join(homedir(), raw.slice(2)) : raw);
}

export interface Options {
  root?: string;
  readSettings(): Promise<{ lifetime: Lifetime; guard: boolean }>;
  notify(input: { title: string; body: string; key: string; agentId: string }): Promise<void>;
  log?(message: string): void;
}

export type GuardState = "on" | "idle" | "off" | "other-plugin" | "no-claude";

/** Everything the plugin does on the daemon: the store, the guard and the lifecycle around them. */
export class SecretsService {
  readonly store: SecretStore;
  private socket: Server | null = null;
  private timers: NodeJS.Timeout[] = [];
  private seenDirs = new Set<string>();
  private installedDirs = new Set<string>();
  private lastScan = 0;
  private holding = false;
  /** The hook entry is in the Claude settings files: only while the lease is ours AND a live secret exists. */
  private armed = false;
  private warned = new Set<string>();
  private stopped = false;
  private syncing: Promise<unknown> = Promise.resolve();

  private options: Options;

  constructor(options: Options) {
    this.options = options;
    this.store = createSecretStore({ root: options.root ?? join(paseoHome(), "secrets") });
  }

  get root(): string {
    return this.store.root;
  }

  async start(): Promise<void> {
    await this.sweep();
    await this.tickGuard();
    this.timers.push(setInterval(() => void this.sweep(), SWEEP_MS));
    this.timers.push(setInterval(() => void this.tickGuard(), LEASE_RENEW_MS));
    for (const timer of this.timers) timer.unref?.();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const timer of this.timers) clearInterval(timer);
    this.timers = [];
    if (this.holding) await this.dropGuard();
  }

  // ---- composer -------------------------------------------------------------------------------

  search(query: string) {
    return { items: [newSecretRow(query)] };
  }

  async create(input: { name: string; value: string }) {
    const name = validateName(suggestName(input.name) || input.name);
    if ("error" in name) return { ok: false as const, field: "name" as const, error: name.error };
    const value = validateValue(input.value);
    if ("error" in value) return { ok: false as const, field: "value" as const, error: value.error };
    const { lifetime } = await this.options.readSettings();
    const ref = await this.store.write({ name: name.name, value: input.value, ttlMs: lifetimeMs(lifetime) });
    await this.syncHooks();
    return { ok: true as const, item: this.itemFor(ref) };
  }

  itemFor(ref: SecretRef) {
    return { ...secretItem({ id: ref.id, name: ref.name, text: attachText(ref), subtitle: "Secret" }), url: README_HOW };
  }

  /** The chip left the composer. Sure it wasn't sent: delete now. Not sure: give the message time to show up. */
  async discard(id: string, certain: boolean) {
    const ref = await this.store.get(id);
    if (!ref || ref.sentAt) return { ok: false };
    if (certain) {
      await this.store.remove(id);
      await this.syncHooks();
      return { ok: true };
    }
    const timer = setTimeout(async () => {
      const latest = await this.store.get(id).catch(() => null);
      if (latest && !latest.sentAt) await this.store.remove(id).catch(() => undefined);
      await this.syncHooks();
    }, UNSENT_GRACE_MS);
    timer.unref?.();
    this.timers.push(timer);
    return { ok: true };
  }

  // ---- lifecycle ------------------------------------------------------------------------------

  async sweep(): Promise<SecretRef[]> {
    try {
      const gone = await this.store.sweep();
      await this.syncHooks();
      return gone;
    } catch (error) {
      this.options.log?.(`sweep failed: ${(error as Error).message}`);
      return [];
    }
  }

  /** After a turn: bind secrets the turn's message carried to its workspace, and look for leaked values. */
  async afterTurn(agent: { id: string; workspaceId: string | null; title: string | null }, turnText: string): Promise<{ bound: SecretRef[]; leaked: SecretRef[] }> {
    const bound = await this.bind(agent, turnText);
    const refs = await this.store.list();
    const leaked = await findLeaks(turnText, this.store, refs);
    for (const ref of leaked) {
      const key = `${ref.id}:${agent.id}`;
      if (this.warned.has(key)) continue;
      this.warned.add(key);
      await this.options
        .notify({
          title: `${ref.name} showed up in the chat`,
          body: `${agent.title ?? "An agent"} printed the secret's value, so it is now in the transcript. Treat it as exposed and rotate it.`,
          key: `leak:${ref.id}`,
          agentId: agent.id,
        })
        .catch(() => undefined);
    }
    return { bound, leaked };
  }

  /**
   * Binds the secrets a turn's message carried to the agent's workspace. Runs when a turn starts (so the agent
   * tools see them during the very turn that brought them) and again when it ends.
   */
  async bind(agent: { id: string; workspaceId: string | null }, turnText: string): Promise<SecretRef[]> {
    const bound: SecretRef[] = [];
    for (const ref of await this.store.list()) {
      if (ref.sentAt || !(turnText.includes(ref.id) || turnText.includes(ref.path))) continue;
      const owner = { workspaceId: agent.workspaceId ?? undefined, agentId: agent.id };
      const updated = await this.store.update(ref.id, { owner, sentAt: Date.now() });
      if (updated) bound.push(updated);
    }
    return bound;
  }

  async workspaceArchived(workspaceId: string) {
    const gone = await this.store.removeOwnedBy({ workspaceId });
    await this.syncHooks();
    return gone;
  }

  async agentArchived(agentId: string, workspaceId: string | null) {
    if (workspaceId) return [];
    const gone = await this.store.removeOwnedBy({ agentId });
    await this.syncHooks();
    return gone;
  }

  /** An agent removes a secret of its own workspace (or, without a workspace, one bound to it). */
  async deleteFor(agent: { id: string; workspaceId: string | null }, name: string) {
    const [ref] = await this.store.list(
      (ref) => ref.name === name && ((agent.workspaceId && ref.owner.workspaceId === agent.workspaceId) || ref.owner.agentId === agent.id),
    );
    if (!ref) return { deleted: false as const, reason: `No secret named ${name} belongs to this workspace.` };
    await this.store.remove(ref.id);
    this.options.log?.(`agent ${agent.id} deleted secret ${ref.name}`);
    await this.syncHooks();
    return { deleted: true as const, name: ref.name };
  }

  /** The secrets an agent may use: its workspace's, its own, and ones attached but not yet bound. */
  async secretsFor(agent: { id: string; workspaceId: string | null }) {
    const refs = await this.store.list(
      (ref) => (agent.workspaceId && ref.owner.workspaceId === agent.workspaceId) || ref.owner.agentId === agent.id,
    );
    return refs.map((ref) => ({ name: ref.name, path: ref.path, expiresAt: new Date(ref.expiresAt).toISOString() }));
  }

  // ---- guard ----------------------------------------------------------------------------------

  /** An agent opened with its own Claude config folder (accounts plugins set one per agent). */
  noteClaudeDir(dir: string | undefined) {
    if (!dir || this.seenDirs.has(dir)) return;
    this.seenDirs.add(dir);
    if (this.armed) void this.installHooks();
  }

  /** Before a turn: look for Claude processes using folders not seen yet (at most once a minute). */
  async scanForNewDirs() {
    if (!this.armed || Date.now() - this.lastScan < SCAN_DEBOUNCE_MS) return;
    this.lastScan = Date.now();
    await this.installHooks();
  }

  rulesForAgents(): string | null {
    return this.holding ? agentRules(this.root) : null;
  }

  async status() {
    const { guard } = await this.options.readSettings();
    const holder = await this.store.guardHolder().catch(() => null);
    let state: GuardState = "off";
    if (guard) {
      if (holder && holder.pluginId !== PLUGIN_ID) state = "other-plugin";
      else if (!this.armed) state = "idle";
      else state = this.installedDirs.size ? "on" : "no-claude";
    }
    const home = homedir();
    return {
      root: this.root.startsWith(home + "/") ? `~${this.root.slice(home.length)}` : this.root,
      count: (await this.store.list()).length,
      guard: { state, holder: holder?.pluginId ?? null, dirs: [...this.installedDirs].sort() },
    };
  }

  async lifetimeText(): Promise<string> {
    return lifetimeLabel((await this.options.readSettings()).lifetime);
  }

  async tickGuard(): Promise<void> {
    if (this.stopped) return;
    try {
      const { guard } = await this.options.readSettings();
      if (!guard) {
        if (this.holding) await this.dropGuard();
        return;
      }
      const held = await this.store.claimGuard(PLUGIN_ID);
      if (held && !this.holding) {
        this.holding = true;
        await this.startSocket();
      } else if (!held && this.holding) {
        // Another plugin took the lease over (ours lapsed): it serves the same hook now.
        this.holding = false;
        this.armed = false;
        this.installedDirs.clear();
        await this.stopSocket();
      }
      // Also picks up secrets another plugin wrote to the shared root, and ones that just expired.
      await this.syncHooks();
    } catch (error) {
      this.options.log?.(`guard: ${(error as Error).message}`);
    }
  }

  /**
   * The hook spawns node on every Read/Grep/Edit/Bash of every Claude agent, so it is in the settings files
   * only while there is something to guard: a live secret on this host and the lease held by this plugin.
   */
  async syncHooks(): Promise<void> {
    if (this.stopped) return;
    const run = this.syncing.then(async () => {
      const at = Date.now();
      const live = this.holding && (await this.store.list((ref) => ref.expiresAt > at)).length > 0;
      if (live && !this.armed) {
        this.armed = true;
        await this.installHooks();
      } else if (!live && this.armed) {
        this.armed = false;
        await this.removeHooks();
      }
    });
    this.syncing = run.catch((error) => this.options.log?.(`guard: ${(error as Error).message}`));
    await this.syncing;
  }

  private async installHooks(): Promise<void> {
    const script = join(this.root, HOOK_SCRIPT);
    await rm(script, { force: true });
    await writeFile(script, hookSource(await socketPath(this.root), this.root), { mode: 0o600 });
    const known = await readFile(join(this.root, "guard-dirs.json"), "utf8").then((text) => JSON.parse(text) as string[], () => []);
    const dirs = await discoverClaudeDirs([...this.seenDirs, ...known], paseoHome());
    for (const dir of dirs) {
      try {
        const result = await installInto(join(dir, "settings.json"), script, { storeRoot: this.root });
        if (result !== "skipped") this.installedDirs.add(dir);
      } catch (error) {
        this.options.log?.(`guard: ${dir}: ${(error as Error).message}`);
      }
    }
    await this.rememberDirs();
  }

  private async rememberDirs() {
    const path = join(this.root, "guard-dirs.json");
    await writeFile(path, JSON.stringify([...this.installedDirs].sort(), null, 2) + "\n", { mode: 0o600 });
  }

  /** Off, or the plugin stops: take the hook out of every folder it went into, and free the lease. */
  private async dropGuard(): Promise<void> {
    this.holding = false;
    this.armed = false;
    await this.stopSocket();
    await this.removeHooks();
    await this.store.releaseGuard(PLUGIN_ID).catch(() => undefined);
  }

  /** Takes the entry out of every folder it went into; the lease and the socket stay. */
  private async removeHooks(): Promise<void> {
    const known = await readFile(join(this.root, "guard-dirs.json"), "utf8").then((text) => JSON.parse(text) as string[], () => []);
    for (const dir of new Set([...known, ...this.installedDirs])) {
      await installInto(join(dir, "settings.json"), null, { storeRoot: this.root }).catch((error) => this.options.log?.(`guard: ${dir}: ${error.message}`));
    }
    this.installedDirs.clear();
    await rm(join(this.root, "guard-dirs.json"), { force: true });
    await rm(join(this.root, HOOK_SCRIPT), { force: true });
  }

  private async startSocket(): Promise<void> {
    const path = await socketPath(this.root);
    await rm(path, { force: true });
    const server = createServer({ allowHalfOpen: true }, (connection) => {
      let raw = "";
      connection.setEncoding("utf8");
      connection.setTimeout(5000, () => connection.destroy());
      connection.on("data", (chunk) => {
        raw += chunk;
        if (raw.length > 1_000_000) connection.destroy();
      });
      connection.on("end", async () => {
        let decision: { allow: boolean; reason?: string } = { allow: true };
        try {
          const call = JSON.parse(raw);
          decision = await checkToolCall(
            { tool: String(call.tool ?? ""), input: call.input ?? {}, cwd: typeof call.cwd === "string" ? call.cwd : undefined },
            { root: this.root, home: homedir(), secretFor: (p, cwd) => this.store.secretFor(p, cwd) },
          );
        } catch {
          // a malformed ask is allowed: the guard never breaks a tool call it doesn't understand
        }
        connection.end(JSON.stringify(decision));
      });
      connection.on("error", () => undefined);
    });
    await new Promise<void>((done, fail) => {
      server.once("error", fail);
      server.listen(path, () => done());
    });
    await chmod(path, 0o600);
    this.socket = server;
  }

  private async stopSocket(): Promise<void> {
    const server = this.socket;
    this.socket = null;
    if (server) await new Promise<void>((done) => server.close(() => done()));
    await rm(await socketPath(this.root), { force: true }).catch(() => undefined);
  }
}
