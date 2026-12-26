import type { ResolvedNoesisConfig } from "@noesis/config";
import type { NoesisClientPort, RuntimeAgentDefaults, TrailState } from "@noesis/protocol";
import { hasErrorCode } from "@noesis/protocol";

/** Asks the person at this terminal to pick one answer. */
export type Choose = (
  message: string,
  choices: readonly { readonly id: string; readonly label: string; readonly description?: string }[],
) => Promise<string>;

/**
 * The agent options for new sessions of this client. They come from this terminal's options, its
 * environment and, on the server's own machine, the home's configuration as it is now. What none of
 * them says is up to the server.
 */
export function clientAgent(
  config: Pick<ResolvedNoesisConfig, "agent" | "sources">,
  server: RuntimeAgentDefaults,
  remote: boolean,
): RuntimeAgentDefaults {
  const chosen = (key: keyof RuntimeAgentDefaults): boolean =>
    config.sources[key] !== "default" && !(remote && config.sources[key] === "config");
  return {
    provider: chosen("provider") ? config.agent.provider : server.provider,
    model: chosen("model") ? config.agent.model : server.model,
    thinkingLevel: chosen("thinkingLevel") ? config.agent.thinkingLevel : server.thinkingLevel,
  };
}

const ELSEWHERE = "";

/** A client on another device has no directory on the server, so the person names a project there. */
export async function chooseProject(
  port: NoesisClientPort,
  message: string,
  otherwise: string,
  choose: Choose,
): Promise<string | undefined> {
  const projects = await port.listProjects();
  if (projects.length === 0) return undefined;
  const chosen = await choose(message, [
    ...projects.map((directory) => ({ id: directory, label: directory })),
    { id: ELSEWHERE, label: otherwise },
  ]);
  return chosen === ELSEWHERE ? undefined : chosen;
}

/**
 * Opens a session by id. When the directory it worked in is gone, for example because the project
 * was renamed, the person may let it go on in another one.
 */
export async function openSession(
  port: NoesisClientPort,
  trailId: string,
  findDirectory: () => Promise<string | undefined>,
  choose: Choose | undefined,
): Promise<TrailState> {
  try {
    return await port.resumeTrail(trailId);
  } catch (cause) {
    if (!hasErrorCode(cause, "directory-missing") || !choose) throw cause;
    const { projectRoot } = await port.getTrail(trailId);
    const directory = await findDirectory();
    if (directory === undefined) throw cause;
    const answer = await choose(`This session worked in ${projectRoot ?? "a directory"}, which is gone.`, [
      {
        id: "move",
        label: `Continue it in ${directory}`,
        description: "Its past turns keep the old directory",
      },
      { id: "leave", label: "Leave it as it is" },
    ]);
    if (answer !== "move") throw cause;
    return await port.moveTrail(trailId, directory);
  }
}
