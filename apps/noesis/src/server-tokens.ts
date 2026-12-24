import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createSecureCredentialStore } from "@noesis/credentials";
import { z } from "zod";

const TokensSchema = z.record(z.string().min(1), z.string().min(1));
const newToken = (): string => randomBytes(32).toString("base64url");

/** The two files of tokens: the one this home's server asks for, and those of other servers by URL. */
export const serverTokenStores = (home: string) =>
  [
    createSecureCredentialStore(join(home, "server-token.json"), TokensSchema),
    createSecureCredentialStore(join(home, "server-tokens.json"), TokensSchema),
  ] as const;

/** The tokens of a home: the one its own server asks for, and those it was given for other servers. */
export function createServerTokens(home: string) {
  const [ownStore, store] = serverTokenStores(home);
  return Object.freeze({
    /** What clients on other devices need to reach this home's server. Created on first use. */
    async own(): Promise<string> {
      await ownStore.update("token", (current) => current ?? newToken());
      return (await ownStore.read("token")) ?? "";
    },
    /** Replaces this home's own token. A running server takes it when it starts again. */
    async renew(): Promise<string> {
      const token = newToken();
      await ownStore.write("token", token);
      return token;
    },
    read: async (url: string): Promise<string | undefined> => await store.read(url),
    save: async (url: string, token: string): Promise<void> => await store.write(url, token),
  });
}
