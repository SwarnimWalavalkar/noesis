import type { NoesisClientPort } from "@noesis/protocol";

/**
 * The port as clients on other devices get it. The token already lets them run anything a turn can
 * run. What is refused only makes sense on the machine that runs the server: choosing programs and
 * files from its disk without a turn that shows it, and sign-ins whose browser has to be there.
 */
export function remotePort(port: NoesisClientPort): NoesisClientPort {
  return Object.freeze({
    ...port,
    trustProject: async () => {
      throw new Error("A directory can be trusted only on the computer that runs Noesis.");
    },
    interact: async (trailId, command, options) => {
      if ("attachments" in command && command.attachments?.some((attachment) => "sourcePath" in attachment))
        throw new Error("A client on another device sends the attached files themselves, not their paths.");
      return await port.interact(trailId, command, options);
    },
    mutateMcp: async (sessionId, intent) => {
      if (intent.type === "add-local" || intent.type === "edit-local")
        throw new Error(
          "An MCP server that runs a command can be added only on the computer that runs Noesis.",
        );
      return await port.mutateMcp(sessionId, intent);
    },
    signIn: (target, listener) => {
      if (target.kind !== "mcp") return port.signIn(target, listener);
      const error =
        "Sign in to MCP servers on the computer that runs Noesis. The browser has to return there when it finishes.";
      queueMicrotask(() => listener({ type: "settled", result: { status: "failed", error } }));
      return () => undefined;
    },
  } satisfies NoesisClientPort);
}
