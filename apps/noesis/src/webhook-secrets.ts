import { join } from "node:path";
import { createSecureCredentialStore } from "@noesis/mcp";
import { z } from "zod";

const SecretsSchema = z.record(z.string().min(1), z.string().min(1));

/** The environment variable that replaces a kept secret. */
export const webhookSecretVariable = (name: string): string =>
  `NOESIS_WEBHOOK_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`;

/** The secrets that senders of webhooks sign with, by the name that trigger files call them. */
export function createWebhookSecrets(home: string) {
  const store = createSecureCredentialStore(join(home, "webhook-secrets.json"), SecretsSchema);
  return Object.freeze({
    read: async (name: string): Promise<string | undefined> =>
      process.env[webhookSecretVariable(name)]?.trim() || (await store.read(name)),
    save: async (name: string, secret: string): Promise<void> => await store.write(name, secret),
    remove: async (name: string): Promise<void> => await store.delete(name),
  });
}
