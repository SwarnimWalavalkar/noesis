import { realpath } from "node:fs/promises";
import { resolve } from "node:path";
import type { ClientRequest, NoesisClientPort } from "@noesis/protocol";

/**
 * The port as clients on other devices get it. The token already lets them run anything a turn can
 * run. What is refused only makes sense on the machine that runs the server: choosing programs and
 * files from its disk without a turn that shows it, sign-ins whose browser has to be there, and saying
 * whose messages on a surface are the user's.
 */
export function remotePort(port: NoesisClientPort): NoesisClientPort {
  /** A page to open ends in a browser on the server's computer, so no client elsewhere can take it. */
  const isLocal = (request: ClientRequest): boolean =>
    request.kind === "open-url" || (request.kind === "form" && request.form.onThisComputer === true);
  /** So are the forms that decide something only the server's own computer may, such as a surface's owner. */
  const answerable = (requests: readonly ClientRequest[]): readonly ClientRequest[] =>
    requests.filter((request) => !isLocal(request));
  const assertKnownProject = async (directory: string): Promise<void> => {
    const root = await realpath(directory).catch(() => resolve(directory));
    if (!(await port.listProjects()).includes(root))
      throw new Error(
        `${directory} is not a project of this server. Open a session there first on the computer that runs Noesis.`,
      );
  };
  return Object.freeze({
    ...port,
    startTrail: async (input) => {
      if (input.directory !== undefined) await assertKnownProject(input.directory);
      return await port.startTrail(input);
    },
    moveTrail: async (trailId, directory) => {
      await assertKnownProject(directory);
      return await port.moveTrail(trailId, directory);
    },
    listRequests: async () => answerable(await port.listRequests()),
    followRequests: (listener, clientId) => {
      const declined = new Set<string>();
      return port.followRequests((pending) => {
        // This client cannot show them, and says so, so that a request nobody else can show gives up.
        for (const request of clientId === undefined ? [] : pending)
          if (isLocal(request) && !declined.has(request.requestId)) {
            declined.add(request.requestId);
            void port
              .answerRequest(
                request.requestId,
                { kind: "unpresentable", message: "This is answered on the computer that runs Noesis." },
                clientId,
              )
              .catch(() => undefined);
          }
        // One that is over is not seen again, so its ID need not be kept.
        for (const requestId of declined)
          if (!pending.some((request) => request.requestId === requestId)) declined.delete(requestId);
        listener(answerable(pending));
      }, clientId);
    },
    answerRequest: async (requestId, answer, clientId) =>
      answer.kind === "open-url"
        ? { status: "invalid", message: "Open this page on the computer that runs Noesis." }
        : (await port.listRequests()).some((request) => request.requestId === requestId && isLocal(request))
          ? { status: "invalid", message: "Answer this on the computer that runs Noesis." }
          : await port.answerRequest(requestId, answer, clientId),
    trustProject: async () => {
      throw new Error("A directory can be trusted only on the computer that runs Noesis.");
    },
    setSurfaceOwner: async () => {
      throw new Error("The owner of a surface can be set only on the computer that runs Noesis.");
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
