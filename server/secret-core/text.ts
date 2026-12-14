// Secret core: what agents read. Never a value. No imports but types.
import type { SecretRef } from "./store.ts";

const quote = (path: string) => (/^[\w./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);

/** How to use a secret file without reading it. Shared by the attachment, the rules and the guard. */
export function usageLines(path: string): string[] {
  const p = quote(path);
  return [
    `Use it without reading it: pass "$(cat ${p})" as an argument, use the tool's file flag (--password-file ${p}, -i ${p}, curl -d @${p}), or feed it on stdin (gh secret set NAME < ${p}).`,
    "Never print, echo, log, copy, commit or write the value into code, and never open the file with a read tool.",
  ];
}

/** The text a message carries for an attached secret: the name, the path and how to use it. */
export function attachText(ref: Pick<SecretRef, "name" | "path" | "expiresAt">, now = Date.now()): string {
  const hours = Math.max(1, Math.round((ref.expiresAt - now) / 3_600_000));
  return [
    `Secret ${ref.name} is in the file ${ref.path} (the user attached it; the value is not in this conversation).`,
    ...usageLines(ref.path),
    `The file is deleted in about ${hours} ${hours === 1 ? "hour" : "hours"} or when this workspace is archived. If you need it longer, ask the user.`,
  ].join("\n");
}

/** Standing rules for every session, so an agent handles a secret path right even before it sees one. */
export function agentRules(root: string): string {
  return [
    `Files under ${root} are secrets the user attached (API keys, passwords, certificates). Each message that attaches one names its file.`,
    ...usageLines(`${root}/<id>/<NAME>`),
    "Reads of these files are blocked where the harness allows it. If a command needs the value in a way these forms can't give, ask the user instead of working around the block.",
  ].join("\n");
}
