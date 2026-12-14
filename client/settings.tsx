import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { LIFETIMES, settings, statusRpc, type Lifetime } from "../shared/contracts.ts";
import { text } from "./kit";

const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

function guardLine(status: { state: string; holder: string | null; dirs: string[] } | undefined): string {
  if (!status) return "";
  switch (status.state) {
    case "on":
      return `Active now, in ${plural(status.dirs.length, "Claude Code config folder")}.`;
    case "idle":
      return "Idle: no secret is attached, so the hook is out of Claude's settings.";
    case "other-plugin":
      return `Run by ${status.holder ?? "another plugin"}, which shares the same secrets folder.`;
    case "no-claude":
      return "No Claude Code config folder found yet. It's added when a Claude agent starts.";
    default:
      return "Off.";
  }
}

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const state = useSettings(settings);
  const status = useRpc(statusRpc);
  const info = useQuery({ queryKey: ["attach-secrets", "status"], queryFn: () => status({}), refetchInterval: 15_000 });
  const t = text(theme.colors);
  if (state.status !== "ready") return <Text style={t.meta}>{state.status === "loading" ? "Loading…" : state.error}</Text>;
  const values = state.values;
  const save = async (patch: Partial<typeof values>) => {
    await state.save({ ...values, ...patch }, state.revision);
    void info.refetch();
  };
  return (
    <View style={{ gap: 20 }}>
      <SettingsSection title="Lifetime">
        <SettingsSelect<Lifetime>
          label="Delete secret files after"
          hint="A secret's file is also deleted when its workspace is archived, and right away when you remove its chip before sending."
          value={values.lifetime}
          options={LIFETIMES.map((option) => ({ label: option.label, value: option.value }))}
          onValueChange={(lifetime) => void save({ lifetime })}
          disabled={state.saving}
        />
      </SettingsSection>
      <SettingsSection title="Guard">
        <SettingsSwitch
          label="Stop agents from reading secret files"
          hint={`Claude Code only. While a secret is attached, a hook blocks Read, Grep and cat of its file and tells the agent how to use it instead. It catches accidents, not an agent determined to get around it: if a value still shows up in a chat, you get a notification to rotate it. ${guardLine(info.data?.guard)}`}
          value={values.guard}
          onValueChange={(guard) => void save({ guard })}
          disabled={state.saving}
        />
      </SettingsSection>
      <SettingsSection title="On this host">
        <SettingsRow
          label={info.data ? plural(info.data.count, "secret") : "Secrets"}
          hint={info.data ? `Stored in ${info.data.root}, folders 0700, files 0600.` : info.error ? String(info.error) : "Loading…"}
        />
      </SettingsSection>
    </View>
  );
}
