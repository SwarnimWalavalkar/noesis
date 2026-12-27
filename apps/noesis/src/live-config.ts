import { type NoesisConfig, readNoesisConfig } from "@noesis/config";

/**
 * Reads config.json each time, for the parts a change to counts at once. While somebody saves a mistake
 * in it, what it said before holds.
 */
export function createLiveConfig(home: string): () => Promise<NoesisConfig | undefined> {
  let last: { readonly config: NoesisConfig | undefined } | undefined;
  return async () => {
    const loaded = await readNoesisConfig(home);
    if (loaded.ok) last = { config: loaded.value.config };
    else if (!last) throw loaded.error;
    return last?.config;
  };
}
