import type { PluginClientContext } from "@getpaseo/plugin/client";
import { SecretFooter, SecretItem } from "./client/secret-box";
import { SettingsScreen } from "./client/settings";
import { secretSource } from "./shared/contracts.ts";

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addAttachmentSource(secretSource),
    client.addComposerItem({ id: "secret-box", Component: SecretItem }),
    client.addChatFooterItem({ id: "secret-box", Component: SecretFooter }),
    client.addSettingsScreen({ id: "settings", title: "Attach Secrets", icon: "KeyRound", Component: SettingsScreen }),
  ];
  return () => {
    for (const remove of removers) void remove();
  };
}
