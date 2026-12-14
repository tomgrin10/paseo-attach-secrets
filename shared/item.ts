// The composer item a secret becomes. Shared so the tests can read it without a server.

/** The pill and the picker show `identifier title`; the identifier stays empty, the title is the name. */
export function secretItem(input: { id: string; name: string; text: string; subtitle?: string }) {
  return {
    id: input.id,
    identifier: "",
    title: input.name,
    subtitle: input.subtitle,
    url: `https://paseo.invalid/secret/${input.id}`,
    text: input.text,
    resourceType: "secret",
  };
}

export function newSecretRow(query: string) {
  const typed = query.trim();
  return {
    id: `new-secret:${encodeURIComponent(typed)}`,
    identifier: "",
    // Paseo's picker filters rows again by what was typed, so the title carries it verbatim.
    title: typed ? `New secret: ${typed}` : "New secret",
    subtitle: "Paste the value next. It goes to a private file, not the chat.",
    url: "https://paseo.invalid/secret/new",
    text: "(No secret was attached: the secret box did not open. Ask the user to attach it again.)",
    resourceType: "secret",
  };
}

export const typedName = (itemId: string) => {
  try {
    return decodeURIComponent(itemId.slice("new-secret:".length));
  } catch {
    return "";
  }
};
