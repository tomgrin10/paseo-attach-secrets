import { defineAgentTool, type AgentToolContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createRpc, discardRpc, searchRpc, settings, statusRpc } from "./shared/contracts.ts";
import { SecretsService } from "./server/service.ts";
import { usageLines } from "./server/secret-core/index.ts";

type Paseo = AgentToolContext["paseo"];

/** The agent's latest turn as JSON text (only `turnId`'s entries when given): where an attachment's id and path show up. */
async function latestTurn(paseo: Paseo, agentId: string, turnId?: string): Promise<string> {
  const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
  const entries = (page as { entries?: { turnId?: string | null }[] }).entries;
  return JSON.stringify(Array.isArray(entries) && turnId ? entries.filter((entry) => !entry.turnId || entry.turnId === turnId) : page);
}

export default function contribute(server: PluginServerContext) {
  const stored = server.registerSettings(settings);
  const service = new SecretsService({
    async readSettings() {
      const state = await stored.read();
      return state.status === "ready" ? state.values : { lifetime: "24h", guard: true };
    },
    async notify({ title, body, key, agentId }) {
      await server.notifications.send({ title, body, key, open: { type: "agent", agentId } });
    },
    log: (message) => console.error(`[attach-secrets] ${message}`),
  });
  const started = service.start().catch((error) => console.error(`[attach-secrets] start: ${error.message}`));
  const stopSettings = stored.subscribe(() => void service.tickGuard());

  server.handle(searchRpc, ({ query }) => service.search(query));
  server.handle(createRpc, (input) => service.create(input));
  server.handle(discardRpc, ({ id, certain }) => service.discard(id, certain));
  server.handle(statusRpc, () => service.status());

  const listTool = defineAgentTool({
    name: "attach_secrets_list",
    title: "List attached secrets",
    description:
      "Lists the secrets the user attached for this workspace: each one's name, the file that holds it, and when it is deleted. Never returns a value. Use a secret through its file, never by reading it.",
    input: z.object({}),
    async execute(_input, { agent, paseo }) {
      // The turn that attached a secret may still be running: bind it first, so it is listed.
      await service.bind(agent, await latestTurn(paseo, agent.id)).catch(() => []);
      const secrets = await service.secretsFor(agent);
      if (!secrets.length) return { text: "No secrets are attached in this workspace. Ask the user to attach one from the composer's + menu (Attach Secret).", structuredContent: { secrets } };
      const lines = secrets.map((secret) => `- ${secret.name}: ${secret.path} (deleted ${secret.expiresAt})`);
      return { text: [...lines, "", ...usageLines("<path>")].join("\n"), structuredContent: { secrets } };
    },
  });

  const deleteTool = defineAgentTool({
    name: "attach_secrets_delete",
    title: "Delete an attached secret",
    description:
      "Deletes one secret the user attached in this workspace, by name (as attach_secrets_list shows it), as removing its chip would. Use it once the secret is no longer needed. Only secrets of this workspace can be deleted.",
    input: z.object({ name: z.string().min(1).max(64).describe("The secret's name, like STRIPE_API_KEY") }),
    async execute({ name }, { agent, paseo }) {
      await service.bind(agent, await latestTurn(paseo, agent.id)).catch(() => []);
      const result = await service.deleteFor(agent, name.trim());
      if (!result.deleted) return { text: result.reason, structuredContent: result };
      return { text: `Deleted ${result.name}. Its file is gone.`, structuredContent: result };
    },
  });

  server.addHook("agent.open.before", async ({ request }) => {
    service.noteClaudeDir(request.env?.CLAUDE_CONFIG_DIR);
    if (request.purpose === "history") return;
    const rules = service.rulesForAgents();
    return {
      ...request,
      ...(request.capabilities.tools ? { tools: [...request.tools, listTool, deleteTool] } : {}),
      ...(rules && request.capabilities.appendSystemPrompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), rules] } : {}),
    };
  });

  server.addHook("agent.turn.before", async ({ agent }, { paseo }) => {
    await service.scanForNewDirs();
    if (!agent.background) await service.bind(agent, await latestTurn(paseo, agent.id)).catch(() => []);
  });

  server.addHook("agent.turn.after", async ({ agent, turnId }, { paseo }) => {
    if (agent.background) return;
    await service.afterTurn(agent, await latestTurn(paseo, agent.id, turnId ?? undefined));
  });

  server.addHook("workspace.archive.after", async ({ workspace }) => {
    await service.workspaceArchived(workspace.id);
  });

  server.addHook("agent.archive.after", async ({ agent }) => {
    await service.agentArchived(agent.id, agent.workspaceId);
  });

  return async () => {
    stopSettings();
    await started;
    await service.stop();
  };
}
