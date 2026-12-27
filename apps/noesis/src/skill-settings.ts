import { updateNoesisConfig } from "@noesis/config";
import { canonicalSkillDirectory, type PiSkillFolder } from "@noesis/runtime-pi";
import { defineTool, type ToolDefinition } from "@noesis/tools";
import { z } from "zod";
import { createLiveConfig } from "./live-config.ts";

/**
 * Which skills are on, from `skills` in config.json, by folder. One that is not listed is on. It is
 * kept there and not in the folder, because a folder may belong to a repository or a package.
 */
export function createSkillSettings(home: string) {
  const read = createLiveConfig(home);
  return Object.freeze({
    /** The folders that are off. */
    readDisabled: async (): Promise<ReadonlySet<string>> =>
      new Set(
        Object.entries((await read())?.skills ?? {}).flatMap(([path, { enabled }]) =>
          enabled ? [] : [path],
        ),
      ),
    setEnabled: async (
      folders: readonly PiSkillFolder[],
      name: string,
      scope: PiSkillFolder["scope"],
      enabled: boolean,
    ): Promise<string> => {
      const folder = folders.find((candidate) => candidate.name === name && candidate.scope === scope);
      if (!folder) throw new Error(`There is no ${scope} skill named ${name}.`);
      if (!folder.hasOwnFolder)
        throw new Error(`${name} is a single file next to other skills, so it cannot be turned off alone.`);
      const path = await canonicalSkillDirectory(folder.directory);
      await updateNoesisConfig(home, { skills: { [path]: { enabled } } });
      return folder.directory;
    },
  });
}
export type SkillSettings = ReturnType<typeof createSkillSettings>;

export function createSkillSettingTools(
  settings: SkillSettings,
  folders: () => Promise<readonly PiSkillFolder[]>,
): readonly ToolDefinition[] {
  return Object.freeze([
    defineTool({
      name: "skills.set_enabled",
      label: "Turn skill on or off",
      description:
        "Turn one skill off or on again by its name, from the next turn on. Its files stay. For a whole integration, with its servers and Programs, use integrations.configure instead. Built-in skills stay on.",
      inputSchema: z.strictObject({
        name: z.string().trim().min(1).max(200),
        scope: z.enum(["personal", "workspace"]).default("personal"),
        enabled: z.boolean(),
      }),
      outputSchema: z.strictObject({ directory: z.string(), enabled: z.boolean() }),
      effect: ({ name }) => ({ effect: "write", resource: `skill:enabled:${name}`, estimatedCost: 0 }),
      execute: async ({ name, scope, enabled }) => ({
        directory: await settings.setEnabled(await folders(), name, scope, enabled),
        enabled,
      }),
    }),
  ]);
}
