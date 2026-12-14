import { defineAttachmentSource, defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";

export const PLUGIN_ID = "attach-secrets";
export const SOURCE_ID = "secret";
/** The id prefix of the picker's "New secret" row. The composer item swaps it for the box. */
export const NEW_ITEM_PREFIX = "new-secret:";

export const LIFETIMES = [
  { value: "1h", label: "1 hour", ms: 3_600_000 },
  { value: "8h", label: "8 hours", ms: 8 * 3_600_000 },
  { value: "24h", label: "24 hours", ms: 24 * 3_600_000 },
  { value: "7d", label: "7 days", ms: 7 * 24 * 3_600_000 },
] as const;
export type Lifetime = (typeof LIFETIMES)[number]["value"];
export const lifetimeMs = (value: Lifetime) => LIFETIMES.find((option) => option.value === value)?.ms ?? 24 * 3_600_000;
export const lifetimeLabel = (value: Lifetime) => LIFETIMES.find((option) => option.value === value)?.label ?? "24 hours";

export const settings = defineSettings({
  id: "attach-secrets",
  scope: "host",
  version: 1,
  schema: z.object({
    lifetime: z.enum(["1h", "8h", "24h", "7d"]).default("24h"),
    guard: z.boolean().default(true),
  }),
});

const item = z.object({
  id: z.string(),
  identifier: z.string(),
  title: z.string(),
  subtitle: z.string().optional(),
  url: z.string().url(),
  text: z.string(),
  resourceType: z.string(),
});

export const searchRpc = defineRpc({
  name: "attach-secrets.search",
  input: z.object({ query: z.string() }),
  output: z.object({ items: z.array(item) }),
});

export const secretSource = defineAttachmentSource({
  id: SOURCE_ID,
  title: "Secret",
  icon: "KeyRound",
  pickerTitle: "Attach a secret",
  searchPlaceholder: "Name it, like STRIPE_API_KEY",
  search: searchRpc,
});

export const createRpc = defineRpc({
  name: "attach-secrets.create",
  input: z.object({ name: z.string(), value: z.string() }),
  output: z.union([z.object({ ok: z.literal(true), item }), z.object({ ok: z.literal(false), field: z.enum(["name", "value"]), error: z.string() })]),
});

export const discardRpc = defineRpc({
  name: "attach-secrets.discard",
  input: z.object({ id: z.string(), certain: z.boolean() }),
  output: z.object({ ok: z.boolean() }),
});

export const statusRpc = defineRpc({
  name: "attach-secrets.status",
  input: z.object({}),
  output: z.object({
    root: z.string(),
    count: z.number(),
    guard: z.object({
      state: z.enum(["on", "idle", "off", "other-plugin", "no-claude"]),
      holder: z.string().nullable(),
      dirs: z.array(z.string()),
    }),
  }),
});
