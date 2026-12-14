import { useComposer, useComposers, useRpc, useSettings, type PluginChatFooterItemProps, type PluginComposer, type PluginComposerItemProps, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useEffect, useMemo, useRef, useState } from "react";
import { Platform, Text, View, type TextInput as NativeTextInput } from "react-native";
import { createRpc, discardRpc, lifetimeLabel, NEW_ITEM_PREFIX, settings, SOURCE_ID } from "../shared/contracts.ts";
import { typedName } from "../shared/item.ts";
import { describeValue, suggestName } from "../shared/shape.ts";
import { Button, IconButton, errorText, text } from "./kit";
import { mono, withAlpha } from "./theme";
import { maskField } from "./web";

/**
 * A composer item draws nothing in the toolbar. It watches its composer: the + menu's "New secret"
 * row arrives as a placeholder attachment, which this swaps for the box; a secret chip that leaves
 * the composer unsent has its file deleted.
 *
 * Paseo can mount an item twice (the toolbar and the overflow sheet), so the first instance to see
 * a placeholder claims it and only that one opens the box.
 */
const claims = new Map<string, symbol>();

type FieldError = { field: "name" | "value"; error: string } | null;

/**
 * The composer item: tracks chips (a removed one has its file deleted) in every composer, and hosts
 * the box for drafts and the New workspace screen. Agent chats host it in their footer instead
 * (SecretFooter): on web Paseo presents a modal only from an active surface, and an item that draws
 * nothing sits in the toolbar's hidden measuring slot. While its box is open the item draws a 1 px
 * mark so the toolbar counts it and keeps it active.
 */
export function SecretItem(props: PluginComposerItemProps) {
  const composer = useComposer();
  useChipTracking(composer);
  if (composer.context === "agent") return null;
  return <SecretBox {...props} composer={composer} />;
}

/** The box's host in an agent chat: always mounted and active while the chat is on screen. */
export function SecretFooter({ agentId, theme, host, layout }: PluginChatFooterItemProps) {
  const [composer] = useComposers({ agentId });
  if (!composer) return null;
  return <SecretBox theme={theme} host={host} layout={layout} composer={composer} />;
}

function useChipTracking(composer: PluginComposer) {
  const discard = useRpc(discardRpc);
  const ours = composer.attachments.filter((attachment) => attachment.sourceId === SOURCE_ID);
  const previous = useRef<{ ids: string[]; prompt: string }>({ ids: [], prompt: composer.prompt });
  useEffect(() => {
    const ids = ours.filter((attachment) => !attachment.item.id.startsWith(NEW_ITEM_PREFIX)).map((attachment) => attachment.item.id);
    const before = previous.current;
    previous.current = { ids, prompt: composer.prompt };
    const gone = before.ids.filter((id) => !ids.includes(id));
    if (!gone.length) return;
    // Sending clears every attachment and the prompt at once. Anything else is the user removing the chip.
    const certain = ids.length > 0 || (composer.prompt === before.prompt && before.prompt.trim() !== "");
    for (const id of gone) void discard({ id, certain }).catch(() => undefined);
  }, [ours.map((attachment) => attachment.item.id).join(","), composer.prompt]);
}

function SecretBox({ theme, host, layout, composer }: Pick<PluginHostProps, "theme" | "host" | "layout"> & { composer: PluginComposer }) {
  const create = useRpc(createRpc);
  const prefs = useSettings(settings);
  const me = useRef(Symbol("secret-box")).current;
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [value, setValue] = useState("");
  const [shown, setShown] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<FieldError>(null);
  const valueRef = useRef<NativeTextInput>(null);
  /** When the box opened. The press that picked the row also lands on the new box as an outside press; ignore that one. */
  const openedAt = useRef(0);
  const openTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const ours = composer.attachments.filter((attachment) => attachment.sourceId === SOURCE_ID);
  const pending = ours.find((attachment) => attachment.item.id.startsWith(NEW_ITEM_PREFIX));

  // The picker's "New secret" row: take it out of the composer and open the box instead.
  useEffect(() => {
    if (!pending) return;
    const id = pending.item.id;
    if (claims.has(id) && claims.get(id) !== me) return;
    claims.set(id, me);
    composer.removeAttachment({ sourceId: SOURCE_ID, itemId: id });
    setName(suggestName(typedName(id)));
    setValue("");
    setShown(false);
    setError(null);
    // Open once the picker has closed, so its closing press doesn't dismiss the box.
    // (The removal above re-runs this effect, so the timer lives in a ref, not in this effect's cleanup.)
    openTimer.current = setTimeout(() => {
      openedAt.current = Date.now();
      setOpen(true);
    }, 120);
    setTimeout(() => claims.delete(id), 1000);
  }, [pending?.item.id]);
  useEffect(() => () => clearTimeout(openTimer.current), []);

  useEffect(() => {
    maskField(valueRef.current, !shown);
  }, [shown, open, value === ""]);

  const c = theme.colors;
  const t = text(c);
  const lifetime = prefs.status === "ready" ? lifetimeLabel(prefs.values.lifetime) : "24 hours";
  const shape = useMemo(() => describeValue(value), [value]);
  const native = Platform.OS !== "web";
  const multiline = !native || shown;

  async function attach() {
    const finalName = suggestName(name);
    setName(finalName);
    if (!finalName) return setError({ field: "name", error: "Give the secret a name, like STRIPE_API_KEY." });
    if (!value.trim()) return setError({ field: "value", error: "Paste the secret's value." });
    setBusy(true);
    setError(null);
    try {
      const result = await create({ name: finalName, value });
      if (!result.ok) return setError({ field: result.field, error: result.error });
      composer.addAttachment({ sourceId: SOURCE_ID, item: result.item });
      setValue("");
      setOpen(false);
      void composer.focus().catch(() => undefined);
    } catch (failure) {
      setError({ field: "value", error: `Couldn't save it: ${errorText(failure)}` });
    } finally {
      setBusy(false);
    }
  }

  function close() {
    setValue("");
    setOpen(false);
  }

  const field = (failed: boolean) => ({
    ...mono,
    color: c.foreground,
    fontSize: 13,
    lineHeight: 19,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: 6,
    borderWidth: 1,
    borderColor: failed ? c.statusDanger : c.border,
    backgroundColor: c.surface1,
  });
  const fieldError = (which: "name" | "value") =>
    error?.field === which ? (
      <Text accessibilityRole="alert" style={{ ...t.meta, color: c.statusDanger }}>
        {error.error}
      </Text>
    ) : null;

  return (
    <>
    {open && composer.context !== "agent" ? <View style={{ width: 1, height: 1 }} /> : null}
    <Modal title="Attach a secret" icon={<Icon name="KeyRound" size={18} color={c.foreground} />} open={open} onOpenChange={(next) => (next ? setOpen(true) : Date.now() - openedAt.current > 300 && close())}>
      <Modal.Content contentContainerStyle={{ padding: layout.compact ? 16 : 20, gap: 14 }}>
        <View style={{ gap: 6 }}>
          <Text style={t.label}>Name</Text>
          <TextInput
            accessibilityLabel="Secret name"
            value={name}
            onChangeText={(next) => {
              setName(next.toUpperCase().replace(/[\s-]+/g, "_"));
              if (error?.field === "name") setError(null);
            }}
            onBlur={() => setName((current) => suggestName(current))}
            onSubmitEditing={() => valueRef.current?.focus()}
            placeholder="STRIPE_API_KEY"
            placeholderTextColor={c.foregroundMuted}
            autoCapitalize="characters"
            autoCorrect={false}
            autoFocus={!name}
            spellCheck={false}
            style={field(error?.field === "name")}
          />
          {fieldError("name") ?? <Text style={t.meta}>The agent sees this name and a file path.</Text>}
        </View>

        <View style={{ gap: 6 }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Text style={t.label}>Value</Text>
            <IconButton icon={shown ? "EyeOff" : "Eye"} label={shown ? "Hide value" : "Show value"} on={shown} onPress={() => setShown((now) => !now)} theme={theme} compact={layout.compact} size={layout.compact ? 36 : 26} />
          </View>
          <TextInput
            ref={valueRef}
            accessibilityLabel="Secret value"
            value={value}
            onChangeText={(next) => {
              setValue(next);
              if (error?.field === "value") setError(null);
            }}
            placeholder="Paste the key, token, password or certificate"
            placeholderTextColor={c.foregroundMuted}
            secureTextEntry={native && !shown}
            multiline={multiline}
            autoFocus={!!name}
            autoCapitalize="none"
            autoCorrect={false}
            autoComplete="off"
            spellCheck={false}
            textContentType="none"
            style={{ ...field(error?.field === "value"), minHeight: multiline ? 92 : 40, maxHeight: 220, textAlignVertical: "top" }}
          />
          {fieldError("value") ?? <Text style={t.meta}>{shape || "Multi-line keys and certificates keep their line breaks."}</Text>}
        </View>

        <View style={{ flexDirection: "row", gap: 8, padding: 10, borderRadius: 8, backgroundColor: withAlpha(c.foreground, 0.05) }}>
          <Icon name="LockKeyhole" size={14} color={c.foregroundMuted} />
          <Text style={{ ...t.meta, flex: 1 }}>
            Saved to a private file on the agent's host. The agent gets the path, never the value. Deleted after {lifetime} or when the workspace is archived.
          </Text>
        </View>

        <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 8 }}>
          <Button title="Cancel" kind="ghost" onPress={close} theme={theme} compact={layout.compact} />
          <Button title="Attach" kind="primary" icon="Paperclip" onPress={() => void attach()} loading={busy} disabled={!name.trim() || !value.trim()} theme={theme} compact={layout.compact} />
        </View>
      </Modal.Content>
    </Modal>
    </>
  );
}
