import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveNoesisConfig } from "@noesis/config";
import { createPiModelServices } from "@noesis/runtime-pi";
import { expect, vi } from "vitest";
import {
  controlledToolCallResponse,
  createControlledPiModels,
} from "../../../../packages/runtime-pi/test/support/controlled-pi-models.ts";
import { type ApplicationHostOptions, createApplicationHost } from "../../src/host.ts";

/**
 * A home whose model runs the given code once for each message, and otherwise says what it saw.
 * `review` answers the action reviewer, which lets every action through without it.
 */
export async function controlledHome(cleanups: (() => Promise<void>)[], review?: (action: string) => string) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "noesis-durable-")));
  cleanups.push(async () => await rm(root, { recursive: true, force: true }));
  const directory = join(root, "home");
  // Skills in the home of whoever runs the tests are not part of them.
  vi.stubEnv("HOME", root);
  cleanups.push(async () => void vi.unstubAllEnvs());
  const services = await createPiModelServices(directory);
  const model = services.catalog.getModels("anthropic")[0];
  if (!model) throw new Error("Expected a catalog model");
  const route = { provider: model.provider, model: model.id };
  const code = new Map<string, string>();
  /** What each run of code gave the model. */
  const results: string[] = [];
  /** What the model was asked. A turn that runs code asks it twice. */
  const seen: string[] = [];
  /** The system prompt of each of those requests. */
  const systemPrompts: string[] = [];
  const { models } = createControlledPiModels({
    route,
    ...(review && { review: ({ lastUserText }) => review(lastUserText) }),
    respond: ({ context, lastUserText, systemPrompt }) => {
      if (systemPrompt.includes("role:")) return '{"title":"A session"}';
      const last = context.messages.at(-1);
      if (last?.role === "toolResult") {
        const [content] = last.content;
        results.push(content?.type === "text" ? content.text : "");
        return "Done.";
      }
      seen.push(lastUserText);
      systemPrompts.push(systemPrompt);
      const source = code.get(lastUserText.split("\n")[0] ?? "");
      return source === undefined
        ? "I looked at it."
        : controlledToolCallResponse("execute", { source }, `call-${String(seen.length)}`);
    },
  });
  const start = async (
    now = () => new Date(),
    hostOptions: Pick<ApplicationHostOptions, "server" | "surfaces"> = {},
  ) => {
    const config = await resolveNoesisConfig({ home: directory, env: {}, cli: route });
    const host = await createApplicationHost(
      { ...config, reflection: { ...config.reflection, mode: "scheduled" } },
      { ...hostOptions, services: { ...services, models }, triggers: { checkMs: 5, now } },
    );
    cleanups.push(host.shutdown);
    const ask = async (sessionId: string, text: string, source: string): Promise<string> => {
      code.set(text, source);
      const before = results.length;
      await host.interact(sessionId, { type: "submit", text });
      await vi.waitFor(() => expect(results.length).toBeGreaterThan(before), { timeout: 10_000 });
      await vi.waitFor(async () =>
        expect((await host.readSession(sessionId)).interaction.phase).toBe("idle"),
      );
      return results.at(-1) ?? "";
    };
    return { host, ask };
  };
  return { directory, root, seen, systemPrompts, code, results, start };
}
export type ControlledHost = Awaited<ReturnType<Awaited<ReturnType<typeof controlledHome>>["start"]>>["host"];
