import { defineAgentTool, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { createRpc, discardRpc, searchRpc, settings, statusRpc } from "./shared/contracts.ts";
import { SecretsService } from "./server/service.ts";
import { usageLines } from "./server/secret-core/index.ts";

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
    async execute(_input, { agent }) {
      const secrets = await service.secretsFor(agent);
      if (!secrets.length) return { text: "No secrets are attached in this workspace. Ask the user to attach one from the composer's + menu (Secret).", structuredContent: { secrets } };
      const lines = secrets.map((secret) => `- ${secret.name}: ${secret.path} (deleted ${secret.expiresAt})`);
      return { text: [...lines, "", ...usageLines("<path>")].join("\n"), structuredContent: { secrets } };
    },
  });

  server.addHook("agent.open.before", async ({ request }) => {
    service.noteClaudeDir(request.env?.CLAUDE_CONFIG_DIR);
    if (request.purpose === "history") return;
    const rules = service.rulesForAgents();
    return {
      ...request,
      ...(request.capabilities.tools ? { tools: [...request.tools, listTool] } : {}),
      ...(rules && request.capabilities.appendSystemPrompt ? { appendSystemPrompt: [...(request.appendSystemPrompt ?? []), rules] } : {}),
    };
  });

  server.addHook("agent.turn.before", async () => {
    await service.scanForNewDirs();
  });

  server.addHook("agent.turn.after", async ({ agent, turnId }, { paseo }) => {
    if (agent.background) return;
    const page = await paseo.agents.ref(agent.id).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const entries = (page as { entries?: { turnId?: string | null }[] }).entries;
    const turn = Array.isArray(entries) && turnId ? entries.filter((entry) => !entry.turnId || entry.turnId === turnId) : page;
    await service.afterTurn(agent, JSON.stringify(turn));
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
