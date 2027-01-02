import { defineTool, type ToolDefinition } from "@noesis/tools";
import { z } from "zod";
import type { Surfaces } from "./surfaces.ts";

const nameInput = z.string().trim().min(1).max(64);
/** A surface splits a long text into several messages. Past this it is not a message any more. */
const MAX_TEXT_CHARACTERS = 20_000;

/** How the agent sees the surfaces. Any agent may look, and only the session's own agent sends. */
export function createSurfaceTools(
  surfaces: Surfaces,
  options: { readonly maySend: boolean },
): readonly ToolDefinition[] {
  return Object.freeze([
    defineTool({
      name: "surfaces.list",
      label: "List surfaces",
      description:
        "List the surfaces, which are the places outside the terminal where the user can be reached, such as a chat. Each has the name of the integration that brings it, a description of what it suits, state (running, waiting to start again, or stopped with a problem), whether its program is connected now, and hasOwner, which says whether the user has said which account there is theirs. Nothing can be sent to one without an owner, and only the user sets it, in a terminal.",
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({
        surfaces: z.array(
          z.strictObject({
            name: z.string(),
            description: z.string(),
            state: z.enum(["running", "waiting", "stopped"]),
            connected: z.boolean(),
            hasOwner: z.boolean(),
            problem: z.string().nullable(),
          }),
        ),
      }),
      effect: () => ({ effect: "read", resource: "surface:index", estimatedCost: 0 }),
      execute: async () => ({
        surfaces: (await surfaces.list()).map(({ owner, ...surface }) => ({
          ...surface,
          hasOwner: owner !== null,
        })),
      }),
    }),
    ...(options.maySend
      ? [
          defineTool({
            name: "surfaces.send",
            label: "Send to a surface",
            description:
              "Send the user a message on a surface, by your own choice, for example when a turn that nobody watches found something they should know now. Name the surface (see surfaces.list) and give the text as they should read it. It goes to the conversation that this session already has there, else the surface opens a new one. Returns delivered once the surface says that it is shown, queued with the reason when that takes longer than a few seconds, in which case it goes out by itself and must not be sent again, or failed with the reason. The final answer of a turn that a message from a surface started is shown there anyway, so do not send it too.",
            inputSchema: z.strictObject({
              surface: nameInput,
              text: z.string().trim().min(1).max(MAX_TEXT_CHARACTERS),
            }),
            outputSchema: z.discriminatedUnion("status", [
              z.strictObject({ status: z.literal("delivered") }),
              z.strictObject({ status: z.literal("queued"), detail: z.string() }),
              z.strictObject({ status: z.literal("failed"), reason: z.string() }),
            ]),
            effect: ({ surface }) => ({
              effect: "network",
              resource: `surface:${surface}`,
              estimatedCost: 0,
            }),
            execute: async ({ surface, text }, context) =>
              await surfaces.send({
                surface,
                text,
                sessionId: context.sessionId,
                turnId: context.turnId,
                callId: context.callId,
                signal: context.signal,
              }),
          }),
        ]
      : []),
  ]);
}
