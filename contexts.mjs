import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const DEFAULT_CONTEXT = 200000;
export const DEFAULT_OUTPUT = 32000;

// Magpie's plugin config hook can receive provider metadata without the saved
// user contexts. Read only this provider's contexts from its canonical config.
export function withSavedWindows(provider, id = "12zx") {
  if (provider?.contexts && typeof provider.contexts === "object" && Object.keys(provider.contexts).length) return provider;
  try {
    const root = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
    const saved = JSON.parse(readFileSync(join(root, "magpie", "providers.json"), "utf8"))
      .providers?.find(item => item.id === id)?.contexts;
    if (saved && typeof saved === "object") return { ...provider, contexts: saved };
  } catch { /* Use Magpie/plugin defaults when the config is absent or locked. */ }
  return provider;
}

export function resolveContext(provider, model, displayId, limits = {}) {
  const contexts = provider?.contexts && typeof provider.contexts === "object" ? provider.contexts : {};
  for (const key of [displayId, model]) {
    const value = Number(contexts[key]);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  const all = Number(contexts["*"]);
  if (Number.isSafeInteger(all) && all > 0) return all;
  const configured = Number(limits.contextWindow);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_CONTEXT;
}

export function resolveOutput(provider, model, displayId, limits = {}) {
  const contexts = provider?.contexts && typeof provider.contexts === "object" ? provider.contexts : {};
  for (const key of [displayId, model]) {
    const value = Number(contexts[key]);
    if (Number.isSafeInteger(value) && value > 0) return value;
  }
  const all = Number(contexts["*"]);
  if (Number.isSafeInteger(all) && all > 0) return all;
  const configured = Number(limits.outputWindow);
  return Number.isSafeInteger(configured) && configured > 0 ? configured : DEFAULT_OUTPUT;
}
