import { join } from "node:path";
import type {
  IntegrationChange,
  IntegrationList,
  IntegrationServer,
  IntegrationSummary,
} from "@noesis/protocol";
import { IntegrationSettingValueSchema } from "@noesis/config";
import { defineTool, type ToolDefinition } from "@noesis/tools";
import { z } from "zod";
import type { IntegrationContents, Integrations } from "./integrations.ts";
import type { ApplicationMcpIntegration } from "./mcp-integration.ts";

const scopeInput = z.enum(["global", "project"]);
const SettingSchema = z.strictObject({
  key: z.string(),
  type: z.enum(["string", "number", "boolean", "string[]"]),
  description: z.string(),
  value: IntegrationSettingValueSchema.nullable(),
  isSet: z.boolean(),
});
const ContentsSchema = z.strictObject({
  name: z.string(),
  description: z.string(),
  scope: scopeInput,
  directory: z.string(),
  enabled: z.boolean(),
  skills: z.array(z.string()),
  programs: z.array(z.string()),
  servers: z.array(z.strictObject({ name: z.string(), runs: z.string(), replaced: z.boolean() })),
  surface: z.strictObject({ runs: z.string(), description: z.string() }).nullable(),
  settings: z.array(SettingSchema),
  problem: z.string().nullable(),
});
const shown = ({ configKey: _key, isReadable: _readable, ...contents }: IntegrationContents) =>
  ContentsSchema.parse(contents);
const nameInput = z.string().trim().min(1).max(64);

/** The settings alone, so that a Program can read them. */
export function createIntegrationSettingTools(integrations: Integrations): readonly ToolDefinition[] {
  return Object.freeze([
    defineTool({
      name: "integrations.settings",
      label: "Read integration settings",
      description:
        "Read the values of an integration's settings by its name, as the user chose them, else its defaults. A setting without either is null. Programs of the integration read their settings here. Of a project's and a global integration with the same name, it takes the project's while that is on.",
      inputSchema: z.strictObject({ name: nameInput }),
      outputSchema: z.record(z.string(), IntegrationSettingValueSchema.nullable()),
      effect: ({ name }) => ({
        effect: "read",
        resource: `integration:${name}:settings`,
        estimatedCost: 0,
      }),
      execute: async ({ name }) => {
        const found = (await integrations.active()).find((integration) => integration.name === name);
        if (!found) throw new Error(`There is no integration named ${name} that is on.`);
        return z
          .record(z.string(), IntegrationSettingValueSchema.nullable())
          .parse(Object.fromEntries(found.settings.map(({ key, value }) => [key, value])));
      },
    }),
  ]);
}

/** How the agent manages integrations. */
export function createIntegrationTools(
  integrations: Integrations,
  sync: () => Promise<void>,
): readonly ToolDefinition[] {
  const write = ({ name, source }: { readonly name?: string; readonly source?: string }) => ({
    effect: "write" as const,
    resource: `integration:${name ?? source ?? ""}`,
    estimatedCost: 0,
  });
  return Object.freeze([
    defineTool({
      name: "integrations.list",
      label: "List integrations",
      description:
        "List the installed integrations, global and of this project, with whether each is on, its skills, Programs, MCP servers, surface, settings, and any problem. surface is the program that the server runs for a global integration to reach the user somewhere else, such as a chat; surfaces.list says whether it runs. available are those that come with Noesis and can be installed by name. A server marked replaced is not used, because the user configured one of the same name. The integrations of a project that is not trusted are listed but not used.",
      inputSchema: z.strictObject({}),
      outputSchema: z.strictObject({
        installed: z.array(ContentsSchema),
        available: z.array(z.strictObject({ name: z.string(), description: z.string() })),
      }),
      effect: () => ({ effect: "read", resource: "integration:index", estimatedCost: 0 }),
      execute: async () => ({
        installed: (await integrations.contents()).map(shown),
        available: (await integrations.available()).map(({ name, description }) => ({ name, description })),
      }),
    }),
    defineTool({
      name: "integrations.install",
      label: "Install integration",
      description:
        "Install a global integration from the name of one that comes with Noesis (see integrations.list), a folder, a Git URL, or npm:<package>. It has integration.json at its top and may bring skills, MCP servers, Programs, and a surface. This copies it into the home and connects its servers at once, which runs the commands they name. When it brings a surface, the server also starts that program and keeps it running. Gives what came along. update: true puts it in the place of the installed one of the same name and keeps its settings and sign-ins. Use mcp.status with scope global to see whether a server is ready, and mcp.authenticate to sign in. skills.load knows its skills from the next turn on; read skills/<name>/SKILL.md in its directory to use one in this turn.",
      inputSchema: z.strictObject({
        source: z.string().trim().min(1).max(2000),
        update: z.boolean().optional(),
      }),
      outputSchema: ContentsSchema,
      effect: ({ source }) => write({ source }),
      execute: async ({ source, update = false }) => {
        const installed = await integrations.install(source, { update });
        await sync();
        return shown(installed);
      },
    }),
    defineTool({
      name: "integrations.remove",
      label: "Remove integration",
      description:
        "Delete a global integration from the home by its name, with its settings, what the user changed in its folder, and the credentials of its servers. Triggers and saved Programs stay. To keep it for later, turn it off with integrations.configure. One of a project is a folder in the project's files.",
      inputSchema: z.strictObject({ name: nameInput }),
      outputSchema: z.strictObject({ removed: z.literal(true) }),
      effect: write,
      execute: async ({ name }) => {
        await integrations.remove(name);
        await sync();
        return { removed: true as const };
      },
    }),
    defineTool({
      name: "integrations.configure",
      label: "Configure integration",
      description:
        "Turn an integration on or off, or change its settings. One that is off stays installed and signed in, and its skills, servers, and Programs are not used. Triggers and Programs that already run on their own go on. settings changes only the keys it names, and null goes back to the default. A changed setting reaches its skills from the next turn on. Without scope, it means the one of the project before a global one of the same name.",
      inputSchema: z.strictObject({
        name: nameInput,
        scope: scopeInput.optional(),
        enabled: z.boolean().optional(),
        settings: z.record(z.string(), IntegrationSettingValueSchema.nullable()).optional(),
      }),
      outputSchema: z.strictObject({
        name: z.string(),
        scope: scopeInput,
        enabled: z.boolean(),
        settings: z.array(SettingSchema),
      }),
      effect: write,
      execute: async ({ name, scope, enabled, settings }) => {
        if (enabled === undefined && Object.keys(settings ?? {}).length === 0)
          throw new Error("Pass enabled or settings.");
        const changed = await integrations.configure(await integrations.find(name, scope), {
          enabled,
          settings,
        });
        await sync();
        return {
          name: changed.name,
          scope: changed.scope,
          enabled: changed.enabled,
          settings: z.array(SettingSchema).parse(changed.settings),
        };
      },
    }),
  ]);
}

/** What a client shows of the integrations of one project, and what it can change. */
export function createIntegrationsView(input: {
  readonly integrations: Integrations;
  readonly mcp: ApplicationMcpIntegration;
  readonly project: IntegrationList["project"];
}) {
  const { integrations, mcp, project } = input;
  const list = async (): Promise<IntegrationList> => {
    const [installed, available, live] = await Promise.all([
      integrations.contents(),
      integrations.available(),
      mcp.listMcpServers(),
    ]);
    return {
      installed: installed.map((integration): IntegrationSummary => {
        const { directory, scope, enabled } = integration;
        const inUse = enabled && (scope === "global" || project.trusted);
        return {
          name: integration.name,
          description: integration.description,
          scope,
          directory,
          enabled,
          skills: integration.skills,
          programs: integration.programs,
          servers: integration.servers.map((server): IntegrationServer => {
            const found = live.find(
              ({ name, sourcePath }) =>
                inUse && name === server.name && sourcePath === join(directory, "mcp.json"),
            );
            return {
              name: server.name,
              runs: server.runs,
              status: !inUse ? "disabled" : server.replaced ? "overridden" : (found?.status ?? "waiting"),
              tools: found?.capabilityCounts.tools ?? 0,
              lastError: found?.lastError ?? null,
            };
          }),
          settings: integration.settings,
          problem: integration.problem,
          ...(integration.surface && { surface: integration.surface }),
        };
      }),
      available,
      project,
    };
  };
  return Object.freeze({
    list,
    change: async (change: IntegrationChange): Promise<{ readonly message: string }> => {
      if (change.type === "install") {
        // Any other source runs commands that nobody has looked at yet, so that is for the command line or a turn.
        if (!(await integrations.available()).some(({ name }) => name === change.name))
          throw new Error(`${change.name} does not come with Noesis, or is already installed.`);
        await integrations.install(change.name);
        await mcp.syncIntegrationServers();
        return { message: `Installed ${change.name}.` };
      }
      const found = (await integrations.contents()).find(({ directory }) => directory === change.directory);
      if (!found) throw new Error(`There is no integration in ${change.directory}.`);
      if (change.type === "remove") {
        if (found.scope === "project")
          throw new Error(`${found.name} belongs to the files of the project. Delete ${found.directory}.`);
        await integrations.remove(found.name);
        await mcp.syncIntegrationServers();
        return { message: `Removed ${found.name}.` };
      }
      await integrations.configure(found, change);
      await mcp.syncIntegrationServers();
      return {
        message:
          change.enabled === undefined
            ? `Changed the settings of ${found.name}.`
            : `${found.name} is ${change.enabled ? "on" : "off"}.`,
      };
    },
  });
}
