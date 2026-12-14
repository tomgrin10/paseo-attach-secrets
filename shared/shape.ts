// What the box says about a value without showing it, and the name the box suggests.
// Pure, so the client and the tests can both use it. Mirrors the core's suggestName (a test keeps them equal).

export function suggestName(typed: string): string {
  return typed
    .trim()
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^[^A-Za-z]+/, "")
    .replace(/_+$/, "")
    .toUpperCase()
    .slice(0, 64);
}

const size = (bytes: number) => (bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KiB`);

/** "PEM private key · 27 lines · 1.7 KiB", "JSON · 4 lines", "32 characters". Never any of the value. */
export function describeValue(value: string): string {
  if (!value) return "";
  const bytes = new TextEncoder().encode(value).length;
  const lines = value.replace(/\n$/, "").split("\n").length;
  const pem = value.trim().match(/^-----BEGIN ([A-Z0-9 ]+)-----/);
  if (pem) return `PEM ${pem[1].toLowerCase()} · ${lines} lines · ${size(bytes)}`;
  if (/^\s*[{[]/.test(value)) {
    try {
      JSON.parse(value);
      return `JSON · ${lines} ${lines === 1 ? "line" : "lines"} · ${size(bytes)}`;
    } catch {
      // plain text
    }
  }
  return lines > 1 ? `${lines} lines · ${size(bytes)}` : `${[...value].length} characters`;
}
