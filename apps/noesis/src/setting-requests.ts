import type { FormElicitationRequest, RequestOrigin, SurfaceSummary } from "@noesis/protocol";
import { defineTool, type ToolDefinition } from "@noesis/tools";
import { z } from "zod";
import type { FormAsker } from "./secrets.ts";

/** How long the input waits for an answer, so that a turn never waits for a client that went away. */
const ANSWER_WITHIN_MS = 10 * 60_000;
const FIELD = "value";
/** What the user picks to have no surface asked. */
const NOBODY = "(none)";

export interface SettingRequestPort {
  /** What the command to copy adds to reach this home. */
  readonly homeOption: string;
  /** Why the user cannot be asked in this turn, or undefined when they sit at the client that started it. */
  readonly cannotAskReason: () => Promise<string | undefined>;
  readonly origin: RequestOrigin;
  readonly canPresent: () => boolean;
  readonly ask: FormAsker;
  /** Stops the time limit of the code that called, while the person types. */
  readonly pauseTimeLimits: (executionId: string) => Promise<() => void>;
  readonly surfaces: () => Promise<readonly SurfaceSummary[]>;
  readonly setOwner: (surface: string, owner: string) => Promise<void>;
  readonly notify: () => Promise<string | undefined>;
  readonly setNotify: (surface: string | null) => Promise<void>;
}

/** One setting that only the user decides: what the input says, and what is done with the answer. */
interface Asked {
  /** The command that does the same in a terminal, for when the input cannot be shown. */
  readonly command: string;
  readonly form: Omit<FormElicitationRequest, "source" | "agentReason" | "onThisComputer">;
  readonly apply: (value: string) => Promise<void>;
}

const reasonInput = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .refine((text) => !/[\r\n]/u.test(text), "must be one line");

const InputSchema = z.discriminatedUnion("setting", [
  z.strictObject({
    setting: z.literal("surfaces.owner"),
    surface: z.string().trim().min(1).max(64),
    reason: reasonInput,
  }),
  z.strictObject({ setting: z.literal("surfaces.notify"), reason: reasonInput }),
]);

/**
 * `settings.request` lets the user decide a setting that no agent may decide. The agent names the
 * setting and never a value: the user types or picks it in an input at their own terminal, and it goes
 * from there into Noesis and not through the model. What the input says comes from here. The agent's
 * own words are only its one line of `reason`, which the client shows as the agent's.
 */
export function createSettingRequestTools(port: SettingRequestPort): readonly ToolDefinition[] {
  const known = async (name: string): Promise<SurfaceSummary> => {
    const found = (await port.surfaces()).find((surface) => surface.name === name);
    if (!found) throw new Error(`There is no surface named ${name}. surfaces.list gives them.`);
    return found;
  };
  const asked = async (input: z.infer<typeof InputSchema>): Promise<Asked> => {
    if (input.setting === "surfaces.owner") {
      const { name, owner } = await known(input.surface);
      return {
        command: `\`noesis surfaces owner ${name} ID${port.homeOption}\``,
        form: {
          title: `Owner of ${name}`,
          message: [
            `Noesis asks which account on ${name} is you.`,
            "What that account writes there counts as your own words, and it can approve actions there. Every other account is ignored.",
            "As long as no owner is set, the surface answers a message with the ID of its sender. Write to it from your account and enter the ID that it answers with.",
            ...(owner === null ? [] : [`The owner now is ${owner}. What you enter replaces it.`]),
          ].join(" "),
          fields: [{ type: "text", name: FIELD, label: "Your ID there", required: true, maxLength: 500 }],
        },
        apply: async (value) => await port.setOwner(name, value),
      };
    }
    const all = await port.surfaces();
    const now = await port.notify();
    return {
      command: "`surfaces.notify` in config.json",
      form: {
        title: "Approvals of unattended work",
        message: [
          "Noesis asks where it should show an action that waits for your approval when nobody started the work by hand, such as the work of a trigger.",
          "It is shown on the surface you pick, with buttons to approve or deny it, to the owner of that surface. Without one it waits until you look at a terminal.",
          `It is ${now === undefined ? "not set" : now} now.`,
        ].join(" "),
        fields: [
          {
            type: "select",
            name: FIELD,
            label: "Surface",
            required: true,
            choices: [
              ...all.map(({ name, owner }) => ({
                value: name,
                label: owner === null ? `${name} (has no owner yet)` : name,
              })),
              { value: NOBODY, label: "None" },
            ],
            ...(now !== undefined && all.some(({ name }) => name === now) && { defaultValue: now }),
          },
        ],
      },
      apply: async (value) => {
        if (value !== NOBODY) await known(value);
        await port.setNotify(value === NOBODY ? null : value);
      },
    };
  };
  return Object.freeze([
    defineTool({
      name: "settings.request",
      label: "Ask the user to decide a setting",
      description:
        "Let the user decide, in an input at their own terminal, a setting that you may not decide. You name the setting and give no value: the user types or picks it there, it goes straight into Noesis, and they may cancel. `surfaces.owner` with `surface` says which account on that surface is the user. `surfaces.notify` says which surface is asked about actions of unattended work that wait for approval. `reason` is one short line in your words about why you ask, and the user sees it marked as yours. Call it when the user asked you to set one of these up. The result says only whether it was set or the user cancelled. It fails at once in a turn that nobody at a terminal started, such as one that a message from a surface started, in a subagent, or when no client can show the input; then tell the user the command that the error names. Never tell the user which value to enter.",
      inputSchema: InputSchema,
      outputSchema: z.strictObject({ setting: z.string(), set: z.boolean() }),
      effect: ({ setting }) => ({ effect: "write", resource: `setting:${setting}`, estimatedCost: 0 }),
      execute: async (input, context) => {
        const { command, form, apply } = await asked(input);
        const cannotAsk = (why: string): Error =>
          new Error(`${why} The user can set it with ${command} on the computer that runs Noesis.`);
        const reason = await port.cannotAskReason();
        if (reason !== undefined) throw cannotAsk(reason);
        if (!port.canPresent()) throw cannotAsk("No client that can show the input is attached.");
        const timeout = AbortSignal.timeout(ANSWER_WITHIN_MS);
        const resume = await port.pauseTimeLimits(context.parentExecutionId ?? context.executionId);
        let answer: Awaited<ReturnType<FormAsker>>;
        try {
          answer = await port.ask(
            // A device that only holds the token neither sees nor answers it.
            { ...form, source: "noesis", agentReason: input.reason, onThisComputer: true },
            AbortSignal.any([context.signal, timeout]),
            port.origin,
          );
        } finally {
          resume();
        }
        context.signal.throwIfAborted();
        if (timeout.aborted) throw cannotAsk("Nobody answered within 10 minutes.");
        if (answer.action === "unavailable")
          throw cannotAsk(`No client could show the input: ${answer.message}`);
        if (answer.action !== "accept") return { setting: input.setting, set: false };
        const value = answer.values[FIELD];
        if (typeof value !== "string" || value.trim() === "") throw new Error("The input gave no value.");
        await apply(value.trim());
        return { setting: input.setting, set: true };
      },
    }),
  ]);
}
