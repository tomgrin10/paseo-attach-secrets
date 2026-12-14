// Secret core: a self-contained module for passing secrets to agents through files.
// Imports only `node:` modules and its own files, so it can move to paseo-plugin-kit unchanged.
export { createSecretStore, GUARD_LEASE_MS, inside, type GuardLease, type SecretOwner, type SecretRef, type SecretStore, type WriteInput } from "./store.ts";
export { detectKind, MAX_VALUE_BYTES, NAME_PATTERN, suggestName, validateName, validateValue, type ValueKind } from "./validate.ts";
export { blockedText, checkCommand, checkToolCall, type GuardContext, type GuardDecision, type ToolCall } from "./guard.ts";
export { agentRules, attachText, usageLines } from "./text.ts";
export { findLeaks } from "./leaks.ts";
export { fingerprints, leakNeedles, matchesAny, MIN_LEAK_LENGTH, type Fingerprint } from "./fingerprint.ts";
