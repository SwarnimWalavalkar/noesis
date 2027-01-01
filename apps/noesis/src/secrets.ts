import { join } from "node:path";
import { createConditionalObject, JsonValueSchema } from "@noesis/domain";
import { createSecureCredentialStore, homeKey } from "@noesis/credentials";
import type { FormElicitationRequest, RequestOrigin } from "@noesis/protocol";
import type { FormElicitationOutcome } from "@noesis/runtime";
import { defineTool, type ToolDefinition } from "@noesis/tools";
import { z } from "zod";

/** The file of the home that keeps named secrets. */
export const SECRETS_FILE = "secrets.json";

/** The name of a secret, as a trigger file's `secret` setting and `noesis secrets` give it. */
export const SecretNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/u, "may hold only lowercase letters, digits, - and _, up to 64 of them");

const SecretsSchema = z.record(z.string().min(1), z.string().min(1));

/** The environment variable that replaces a kept secret. */
export const secretVariable = (name: string): string =>
  `NOESIS_SECRET_${name.toUpperCase().replace(/[^A-Z0-9]/gu, "_")}`;

/** Whether the environment of this process replaces the kept secret. */
export const isOverridden = (name: string): boolean => Boolean(process.env[secretVariable(name)]?.trim());

/**
 * The named secrets of a home, kept by name in one sealed file. A webhook trigger reads its signing
 * secret here. Another use reads it the same way, with `read(name)`.
 */
export function createSecrets(home: string) {
  const store = createSecureCredentialStore(join(home, SECRETS_FILE), SecretsSchema);
  return Object.freeze({
    /**
     * The value that counts: the environment's, else the kept one. With `fromStranger`, a key that
     * could not be read is not asked for again, because a locked keychain may raise a dialog each
     * time and anyone can send a request. Every other read of a credential asks again.
     */
    read: async (name: string, fromStranger = false): Promise<string | undefined> => {
      const given = process.env[secretVariable(name)]?.trim();
      if (given) return given;
      const problem = fromStranger ? homeKey(home).known().problem : undefined;
      if (problem !== undefined) throw new Error(problem);
      return await store.read(name);
    },
    /** The names that have a kept value. */
    names: store.keys,
    save: async (name: string, secret: string): Promise<void> => await store.write(name, secret),
    remove: async (name: string): Promise<void> => await store.delete(name),
    seal: store.seal,
    unseal: store.unseal,
  });
}

export type FormAsker = (
  form: FormElicitationRequest,
  signal: AbortSignal,
  origin: RequestOrigin,
) => Promise<FormElicitationOutcome>;

export type SecretAnswer =
  | { readonly status: "entered"; readonly values: Readonly<Record<string, string>> }
  | { readonly status: "cancelled" }
  | { readonly status: "unavailable"; readonly message: string };

/**
 * Asks a person for secrets in one form, a masked input for each name, and gives back what they
 * typed. Nothing of it is kept or shown here.
 */
export async function askForSecrets(
  ask: FormAsker,
  request: Omit<FormElicitationRequest, "fields"> & {
    readonly secrets: readonly { readonly name: string; readonly label: string }[];
  },
  signal: AbortSignal,
  origin: RequestOrigin,
): Promise<SecretAnswer> {
  const { secrets, ...form } = request;
  const answer = await ask(
    {
      ...form,
      fields: secrets.map(({ name, label }) => ({ name, label, type: "secret", required: true })),
    },
    signal,
    origin,
  );
  if (answer.action === "unavailable") return { status: "unavailable", message: answer.message };
  if (answer.action !== "accept") return { status: "cancelled" };
  const values: Record<string, string> = {};
  for (const { name } of secrets) {
    const value = answer.values[name];
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) throw new Error(`Nothing was entered for ${name}.`);
    values[name] = text;
  }
  return { status: "entered", values };
}

/** How long the form waits for an answer, so that a turn never waits for a client that went away. */
const ANSWER_WITHIN_MS = 10 * 60_000;
const FIELD = "secret";
const REASON_CHARACTERS = 200;

/** One trigger file that names a secret. */
export interface SecretUse {
  readonly secret: string;
  readonly trigger: string;
}

export interface SecretToolPort {
  readonly home: string;
  /** What the command to copy adds to reach this home. */
  readonly homeOption: string;
  /** Why nobody can answer a form in this turn, or undefined when a person at a terminal can. */
  readonly cannotAskReason: () => Promise<string | undefined>;
  readonly origin: RequestOrigin;
  readonly canPresent: () => boolean;
  readonly ask: FormAsker;
  /** The trigger files that name a secret, by its name. */
  readonly uses: () => Promise<readonly SecretUse[]>;
  /** Stops the time limit of the code that called, while the person types. */
  readonly pauseTimeLimits: (executionId: string) => Promise<() => void>;
}

const usersOf = (uses: readonly SecretUse[], name: string): readonly string[] =>
  uses.filter(({ secret }) => secret === name).map(({ trigger }) => trigger);

/**
 * `secrets.request` asks the person at an attached client for a named secret in a masked input, and
 * keeps it where `noesis secrets set` keeps it. The value goes from the client into the store and
 * nowhere else: not into the result, the model, SQLite, or the review. What the form says comes from
 * here. The agent's own words are only its one line of `reason`, which the client shows as the agent's.
 * `secrets.list` gives names and their uses, never a value.
 */
export function createSecretTools(port: SecretToolPort): readonly ToolDefinition[] {
  const secrets = createSecrets(port.home);
  const command = (name: string): string => `\`noesis secrets set ${name}${port.homeOption}\``;
  return Object.freeze([
    defineTool({
      name: "secrets.request",
      label: "Ask the user for a secret",
      description:
        "Let the user type a secret into a masked input at their own terminal; the value goes straight into Noesis's encrypted store under `name`, and this tool never gives it to the agent. `reason` is one short line in your words about why it is needed, and the user sees it marked as yours. A webhook trigger file's `secret` setting names one of these secrets. Call it when a secret that something uses is not set; `secrets.list` says which are. The result says only whether the secret was saved or the user cancelled, what uses the name, and `overriddenBy` when the server's environment replaces it. It fails at once in a turn that nobody at a client started, in a turn that a message from a surface started, in a subagent, or when no client can show the input; then tell the user to run `noesis secrets set NAME` on the computer that runs Noesis. Never ask for a secret in the conversation.",
      inputSchema: z.strictObject({
        name: SecretNameSchema,
        reason: z
          .string()
          .trim()
          .min(1)
          .max(REASON_CHARACTERS)
          .refine((text) => !/[\r\n]/u.test(text), "must be one line"),
      }),
      outputSchema: JsonValueSchema,
      effect: ({ name }) => ({ effect: "write", resource: `secret:${name}`, estimatedCost: 0 }),
      execute: async ({ name, reason }, context) => {
        const cannotAsk = (why: string): Error =>
          new Error(`${why} Ask the user to run ${command(name)} on the computer that runs Noesis.`);
        const unattended = await port.cannotAskReason();
        if (unattended !== undefined) throw cannotAsk(unattended);
        if (!port.canPresent()) throw cannotAsk("No client that can show a masked input is attached.");
        const usedBy = usersOf(await port.uses(), name);
        const variable = secretVariable(name);
        const overridden = isOverridden(name);
        const replaces = (await secrets.names()).includes(name);
        const message = [
          `Noesis asks for the secret named ${name}.`,
          usedBy.length === 0
            ? "Nothing uses this name yet."
            : `The trigger ${usedBy.length === 1 ? "file" : "files"} ${usedBy.map((trigger) => `${trigger}.md`).join(", ")} ${usedBy.length === 1 ? "uses" : "use"} it.`,
          ...(replaces ? ["It already has a value. What you enter replaces it."] : []),
          `It is kept encrypted on this computer, in ${join(port.home, SECRETS_FILE)}, as ${command(name)} keeps it. The agent does not receive it from this input.`,
          ...(overridden
            ? [`The server was started with ${variable}, and uses that instead of what you enter here.`]
            : []),
        ].join(" ");
        const timeout = AbortSignal.timeout(ANSWER_WITHIN_MS);
        const resume = await port.pauseTimeLimits(context.parentExecutionId ?? context.executionId);
        let answer: SecretAnswer;
        try {
          answer = await askForSecrets(
            port.ask,
            {
              source: "noesis",
              title: `Secret ${name}`,
              message,
              agentReason: reason,
              secrets: [{ name: FIELD, label: `Secret ${name}` }],
            },
            AbortSignal.any([context.signal, timeout]),
            port.origin,
          );
        } finally {
          resume();
        }
        context.signal.throwIfAborted();
        if (timeout.aborted) throw cannotAsk("Nobody answered within 10 minutes.");
        if (answer.status === "unavailable")
          throw cannotAsk(`No client could show the input: ${answer.message}`);
        if (answer.status === "cancelled") return { name, saved: false, cancelled: true };
        await secrets.save(name, answer.values[FIELD] ?? "");
        return createConditionalObject({ name, saved: true, usedBy: [...usedBy] })
          .addOptional(
            overridden
              ? {
                  overriddenBy: variable,
                  note: `The server uses ${variable} from its environment instead of the saved secret.`,
                }
              : undefined,
          )
          .finish();
      },
    }),
    defineTool({
      name: "secrets.list",
      label: "List named secrets",
      description:
        "List the named secrets that are set or that a trigger file uses: for each its name, whether it is set, what uses it, and `overriddenBy` when the server's environment replaces it. Never a value.",
      inputSchema: z.strictObject({}),
      outputSchema: JsonValueSchema,
      effect: () => ({ effect: "read", resource: "secret:*", estimatedCost: 0 }),
      execute: async () => {
        const uses = await port.uses();
        const kept = await secrets.names();
        const names = [...new Set([...kept, ...uses.map(({ secret }) => secret)])].sort();
        return {
          secrets: names.map((name) =>
            createConditionalObject({
              name,
              set: kept.includes(name) || isOverridden(name),
              usedBy: [...usersOf(uses, name)],
            })
              .addOptional(isOverridden(name) ? { overriddenBy: secretVariable(name) } : undefined)
              .finish(),
          ),
        };
      },
    }),
  ]);
}
