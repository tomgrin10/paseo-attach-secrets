// Web-only DOM access. Native clients get no-ops.
import { Platform } from "react-native";

type Styled = { style?: { setProperty?(name: string, value: string): void } };

/**
 * Masks a multi-line field on web, where a password input would drop the line breaks of a pasted
 * key or certificate. Chromium (the desktop app) and Safari honour text-security on a textarea.
 */
export function maskField(node: unknown, masked: boolean): void {
  if (Platform.OS !== "web" || !node) return;
  const style = (node as Styled).style;
  style?.setProperty?.("-webkit-text-security", masked ? "disc" : "none");
  style?.setProperty?.("text-security", masked ? "disc" : "none");
}
