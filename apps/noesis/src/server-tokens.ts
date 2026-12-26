import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { createSecureCredentialStore } from "@noesis/mcp";
import { z } from "zod";

/** The entry of this home's own server. Every other entry is the URL of a server elsewhere. */
const OWN_SERVER = "this-server";

/** The tokens of a home: the one its own server asks for, and those it was given for other servers. */
export function createServerTokens(home: string) {
  const store = createSecureCredentialStore(
    join(home, "server-tokens.json"),
    z.record(z.string().min(1), z.string().min(1)),
  );
  return Object.freeze({
    /** What clients on other devices need to reach this home's server. Created on first use. */
    async own(): Promise<string> {
      await store.update(OWN_SERVER, (current) => current ?? randomBytes(32).toString("base64url"));
      return (await store.read(OWN_SERVER)) ?? "";
    },
    read: async (url: string): Promise<string | undefined> => await store.read(url),
    save: async (url: string, token: string): Promise<void> => await store.write(url, token),
  });
}
