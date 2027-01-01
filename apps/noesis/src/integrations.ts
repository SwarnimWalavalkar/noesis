import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IntegrationSettingValueSchema, type NoesisConfigPatch, updateNoesisConfig } from "@noesis/config";
import {
  globalMcpConfigPath,
  type McpConfigScope,
  projectMcpConfigPath,
  readMcpConfig,
  type ScopedMcpServer,
} from "@noesis/mcp";
import {
  type IntegrationSetting,
  type IntegrationSettingType,
  type IntegrationSettingValue,
  SURFACE_ENVIRONMENT,
} from "@noesis/protocol";
import { type PiExtraSkills, withPackageSource } from "@noesis/runtime-pi";
import { z } from "zod";
import { createLiveConfig } from "./live-config.ts";
import { forgetServerCredentials } from "./mcp-integration.ts";
import { SecretNameSchema } from "./secrets.ts";

/*
 * An integration is a folder that groups skills, MCP servers, Programs, and a surface, so that they are
 * installed, turned off, and removed together. Each part keeps its own format, its own loader, and its own rules:
 *
 *   integration.json   its name, what it is for, and the settings it offers
 *   skills/            its skills
 *   mcp.json           its MCP servers
 *   programs/          its Programs
 *   surface.json       its surface: a program that the server runs to reach the user somewhere else
 *
 * What the user chose, which is whether it is on and the values of its settings, is in config.json.
 */

const MANIFEST_FILE = "integration.json";
const SERVERS_FILE = "mcp.json";
const SURFACE_FILE = "surface.json";
/** A text in `mcp.json` may take the value of a setting with this. */
const SETTING_REFERENCE = /\$\{settings\.([A-Za-z][A-Za-z0-9_]*)\}/gu;
/** The folders of global integrations are here in the home, and those of a project in its `.noesis`. */
const DIRECTORY = "integrations";

const SettingSchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("string"), description: z.string(), default: z.string().exactOptional() }),
  z.strictObject({ type: z.literal("number"), description: z.string(), default: z.number().exactOptional() }),
  z.strictObject({
    type: z.literal("boolean"),
    description: z.string(),
    default: z.boolean().exactOptional(),
  }),
  z.strictObject({
    type: z.literal("string[]"),
    description: z.string(),
    default: z.array(z.string()).exactOptional(),
  }),
]);
const ManifestSchema = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/u, "must be lower-case letters, digits, - and _"),
  description: z.string().trim().min(1),
  settings: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/u), SettingSchema).default({}),
});
const SurfaceSchema = z.strictObject({
  /** One line for the agent about what this place suits. */
  description: z
    .string()
    .trim()
    .min(1)
    .max(1_000)
    .refine((text) => !/\p{Cc}/u.test(text), "must be one line without control characters"),
  command: z.string().trim().min(1),
  args: z.array(z.string()).default([]),
  /** Environment variables of the program, each with the name of the secret of the home that it gets. */
  secrets: z
    .record(
      z
        .string()
        .regex(/^[A-Za-z_][A-Za-z0-9_]*$/u, "must be the name of an environment variable")
        .refine((name) => !Object.values<string>(SURFACE_ENVIRONMENT).includes(name), "is set by Noesis"),
      SecretNameSchema,
    )
    .default({}),
});
export type SurfaceDefinition = z.output<typeof SurfaceSchema>;
const ServerNamesSchema = z.object({ servers: z.record(z.string(), z.unknown()) });
type Manifest = z.output<typeof ManifestSchema>;

export interface Integration {
  readonly name: string;
  readonly description: string;
  readonly scope: McpConfigScope;
  readonly directory: string;
  /** Names it in config.json. */
  readonly configKey: string;
  readonly enabled: boolean;
  /** Nothing in it is used while its `integration.json` has a mistake. */
  readonly isReadable: boolean;
  readonly settings: readonly IntegrationSetting[];
  readonly problem: string | null;
}
export interface IntegrationContents extends Integration {
  readonly skills: readonly string[];
  readonly programs: readonly string[];
  /** `replaced` when the user configured a server of the same name, which is used instead. */
  readonly servers: readonly { readonly name: string; readonly runs: string; readonly replaced: boolean }[];
  /** The program that the server runs for it while it is on. Only a global one brings one. */
  readonly surface: { readonly runs: string; readonly description: string } | null;
}
/** The surface of a global integration that is on. */
export interface IntegrationSurface {
  readonly name: string;
  readonly directory: string;
  readonly settings: Readonly<Record<string, IntegrationSettingValue | null>>;
  /** What `surface.json` says, or the mistake in it. One with a mistake is shown and never started. */
  readonly definition: SurfaceDefinition | { readonly problem: string };
}
export interface IntegrationOffer {
  readonly name: string;
  readonly description: string;
}

async function readJsonFile<Schema extends z.ZodType>(
  path: string,
  schema: Schema,
): Promise<z.output<Schema>> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    throw new Error(`${path} cannot be read: ${errorMessage(error)}`, { cause: error });
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const [issue] = parsed.error.issues;
  throw new Error(`${path}: ${issue ? `${issue.path.join(".")} ${issue.message}`.trim() : "is not valid"}`);
}
const readManifest = async (directory: string): Promise<Manifest> =>
  await readJsonFile(join(directory, MANIFEST_FILE), ManifestSchema);
/** The surface of a folder, if it has one. Throws for a file with a mistake. */
const readSurface = async (directory: string): Promise<SurfaceDefinition | undefined> =>
  existsSync(join(directory, SURFACE_FILE))
    ? await readJsonFile(join(directory, SURFACE_FILE), SurfaceSchema)
    : undefined;

const errorMessage = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

const subdirectories = async (directory: string): Promise<readonly string[]> => {
  const entries = await readdir(directory).catch(() => []);
  const found = await Promise.all(
    entries
      // A folder that is being installed starts with a dot until it is complete.
      .filter((name) => !name.startsWith("."))
      .map(async (name) =>
        (await stat(join(directory, name)).catch(() => undefined))?.isDirectory() ? [name] : [],
      ),
  );
  return found.flat().toSorted();
};
const integrationsIn = async (root: string): Promise<readonly string[]> =>
  (await subdirectories(root))
    .map((name) => join(root, name))
    .filter((directory) => existsSync(join(directory, MANIFEST_FILE)));

const fits = (type: IntegrationSettingType, value: IntegrationSettingValue): boolean =>
  type === "string[]" ? Array.isArray(value) : typeof value === type;
const IN_WORDS: Readonly<Record<IntegrationSettingType, string>> = Object.freeze({
  string: "text",
  number: "a number",
  boolean: "true or false",
  "string[]": "a list of text",
});

/**
 * Those that come with Noesis. They do nothing until one is installed. The second folder holds the
 * surfaces, which are built from `surfaces/` and are there only once that was done.
 */
const bundledRoots = ["../integrations", "../../../surfaces/dist"].map((path) =>
  fileURLToPath(new URL(path, import.meta.url)),
);
const bundled = async (): Promise<readonly string[]> =>
  (await Promise.all(bundledRoots.map(integrationsIn))).flat();

export function createIntegrations(input: {
  readonly home: string;
  /** Left out for the global ones alone. */
  readonly projectDirectory?: string;
  /** Nothing in a project's own integrations is used before this. */
  readonly projectTrusted?: boolean;
  /** Where a relative path of a source starts. */
  readonly cwd?: string;
}) {
  const { home, projectDirectory } = input;
  let projectTrusted = input.projectTrusted ?? false;
  const readConfig = createLiveConfig(home);
  const globalRoot = join(home, DIRECTORY);
  const rootOf = async (scope: McpConfigScope): Promise<string | undefined> => {
    if (scope === "global") return globalRoot;
    if (projectDirectory === undefined) return undefined;
    const root = join(projectDirectory, ".noesis", DIRECTORY);
    // A home inside the project it is used from has its own integrations in the same place.
    const [own, global] = await Promise.all(
      [root, globalRoot].map(async (path) => await realpath(path).catch(() => path)),
    );
    return own === global ? undefined : root;
  };

  const readOne = async (
    directory: string,
    scope: McpConfigScope,
    config: Awaited<ReturnType<typeof readConfig>>,
  ): Promise<Integration> => {
    const folder = basename(directory);
    const configKey = scope === "global" ? folder : await realpath(directory);
    const chosen = config?.integrations?.[configKey];
    const base = { scope, directory, configKey, enabled: chosen?.enabled ?? true };
    try {
      const manifest = await readManifest(directory);
      if (manifest.name !== folder)
        throw new Error(`${directory} must be named ${manifest.name}, as its ${MANIFEST_FILE} says.`);
      const problems: string[] = [];
      const settings = Object.entries(manifest.settings).map(([key, setting]): IntegrationSetting => {
        const value = chosen?.settings?.[key];
        const isSet = value !== undefined && fits(setting.type, value);
        if (value !== undefined && !isSet)
          problems.push(`The setting ${key} in config.json must be ${IN_WORDS[setting.type]}.`);
        return {
          key,
          type: setting.type,
          description: setting.description,
          value: (isSet ? value : setting.default) ?? null,
          isSet,
        };
      });
      return {
        ...base,
        name: manifest.name,
        description: manifest.description,
        isReadable: true,
        settings,
        problem: problems[0] ?? null,
      };
    } catch (error) {
      return {
        ...base,
        name: folder,
        description: "",
        isReadable: false,
        settings: [],
        problem: errorMessage(error),
      };
    }
  };
  /** Those of the project come first, so that they come before a global one with the same name. */
  const readAll = async (): Promise<readonly Integration[]> => {
    const config = await readConfig();
    const found: Integration[] = [];
    for (const scope of ["project", "global"] as const) {
      const root = await rootOf(scope);
      if (root === undefined) continue;
      found.push(
        ...(await Promise.all(
          (await integrationsIn(root)).map(async (directory) => await readOne(directory, scope, config)),
        )),
      );
    }
    return found;
  };
  /** Those that count now. One of the project takes the place of a global one with the same name. */
  const active = async (): Promise<readonly Integration[]> =>
    (await readAll())
      .filter(
        ({ enabled, isReadable, scope }) => enabled && isReadable && (scope === "global" || projectTrusted),
      )
      .filter(({ name }, index, all) => all.findIndex((other) => other.name === name) === index);

  const readServers = async (integration: Integration): Promise<readonly ScopedMcpServer[]> => {
    const sourcePath = join(integration.directory, SERVERS_FILE);
    const missing = new Set<string>();
    const config = await readMcpConfig(sourcePath, (text) =>
      text.replace(SETTING_REFERENCE, (reference, key: string) => {
        const value = integration.settings.find((setting) => setting.key === key)?.value ?? null;
        // It stands inside of a text in JSON, so it is written as one, without the quotes around it.
        if (value !== null && value !== "") return JSON.stringify(String(value)).slice(1, -1);
        missing.add(key);
        return reference;
      }),
    ).catch((cause: unknown) => {
      if (missing.size === 0) throw cause;
    });
    const unknown = [...missing].find((key) => !integration.settings.some((setting) => setting.key === key));
    if (unknown !== undefined)
      throw new Error(`${sourcePath} takes the setting ${unknown}, which ${MANIFEST_FILE} does not have.`);
    if (!config || missing.size > 0) throw new Error(`It needs the setting ${[...missing].join(" and ")}.`);
    return Object.entries(config.servers).map(([name, config]) => ({
      name,
      scope: integration.scope,
      sourcePath,
      // A command of the folder names its files as they lie in the folder.
      config: config.type === "local" ? { cwd: integration.directory, ...config } : config,
    }));
  };
  /** The names alone, also of servers that cannot be used now, so that what was kept for them is found. */
  const serverNames = async ({ directory }: Integration): Promise<readonly string[]> => {
    try {
      const file = JSON.parse(await readFile(join(directory, SERVERS_FILE), "utf8"));
      return Object.keys(ServerNamesSchema.parse(file).servers);
    } catch {
      return [];
    }
  };
  /** The servers of several of one scope. A file that cannot be read never hides those of the others. */
  const mergeServers = async (integrations: readonly Integration[]) => {
    const servers = new Map<string, ScopedMcpServer>();
    const problems = new Map<string, string>();
    for (const integration of integrations)
      try {
        for (const server of await readServers(integration)) {
          const earlier = servers.get(server.name);
          if (earlier)
            problems.set(
              integration.directory,
              `${earlier.sourcePath} already brings a server named ${server.name}.`,
            );
          else servers.set(server.name, server);
        }
      } catch (error) {
        problems.set(integration.directory, errorMessage(error));
      }
    return { servers: [...servers.values()], problems };
  };
  const servers = async (scope: McpConfigScope): Promise<readonly ScopedMcpServer[]> =>
    (await mergeServers((await active()).filter((integration) => integration.scope === scope))).servers;

  /** The servers that the user configured, which come before those of an integration. */
  const configured = async (scope: McpConfigScope) =>
    scope === "global" || projectDirectory !== undefined
      ? (
          await readMcpConfig(
            scope === "global" ? globalMcpConfigPath(home) : projectMcpConfigPath(projectDirectory ?? home),
          )
        ).servers
      : {};
  const contentsOf = async (
    integration: Integration,
    merged: Awaited<ReturnType<typeof mergeServers>>,
    replacements: Awaited<ReturnType<typeof configured>>,
  ): Promise<IntegrationContents> => {
    const { directory } = integration;
    const sourcePath = join(directory, SERVERS_FILE);
    // One in a project folder never starts a program, so its file is not even read.
    const surface =
      integration.scope === "global" && integration.isReadable
        ? await readSurface(directory).catch(errorMessage)
        : undefined;
    return {
      ...integration,
      surface:
        typeof surface === "object"
          ? { runs: [surface.command, ...surface.args].join(" "), description: surface.description }
          : null,
      skills: await subdirectories(join(directory, "skills")),
      programs: await subdirectories(join(directory, "programs")),
      servers: merged.servers
        .filter((server) => server.sourcePath === sourcePath)
        .map(({ name, config }) => ({
          name,
          runs: config.type === "remote" ? config.url : [config.command, ...(config.args ?? [])].join(" "),
          replaced: Object.hasOwn(replacements, name),
        })),
      problem:
        integration.problem ??
        merged.problems.get(directory) ??
        (typeof surface === "string" ? surface : null),
    };
  };
  /** The surfaces there are: those of the global integrations that are on and can be read. */
  const surfaces = async (): Promise<readonly IntegrationSurface[]> => {
    const found = await Promise.all(
      (await readAll())
        .filter(({ scope, enabled, isReadable }) => scope === "global" && enabled && isReadable)
        .map(async ({ name, directory, settings }): Promise<readonly IntegrationSurface[]> => {
          const read = await readSurface(directory).catch(errorMessage);
          return read === undefined
            ? []
            : [
                {
                  name,
                  directory,
                  settings: Object.fromEntries(settings.map(({ key, value }) => [key, value])),
                  definition: typeof read === "string" ? { problem: read } : read,
                },
              ];
        }),
    );
    return found.flat();
  };
  const contents = async (): Promise<readonly IntegrationContents[]> => {
    const all = await readAll();
    const byScope = await Promise.all(
      (["global", "project"] as const).map(async (scope) => {
        const own = all.filter((integration) => integration.scope === scope && integration.isReadable);
        const inUse = await mergeServers(own.filter(({ enabled }) => enabled));
        const replacements = await configured(scope).catch(() => ({}));
        return await Promise.all(
          all
            .filter((integration) => integration.scope === scope)
            .map(
              async (integration) =>
                await contentsOf(
                  integration,
                  // One that is off brings nothing, so it cannot be in the way of another.
                  integration.enabled && integration.isReadable
                    ? inUse
                    : await mergeServers(integration.isReadable ? [integration] : []),
                  replacements,
                ),
            ),
        );
      }),
    );
    return byScope.flat();
  };
  const available = async (): Promise<readonly IntegrationOffer[]> => {
    const offers = await Promise.all(
      (await bundled())
        .filter((directory) => !existsSync(join(globalRoot, basename(directory))))
        .map(readManifest),
    );
    return offers.map(({ name, description }) => ({ name, description }));
  };
  const find = async (name: string, scope?: McpConfigScope): Promise<Integration> => {
    const found = (await readAll()).find(
      (integration) =>
        integration.name === name && (scope === undefined ? true : integration.scope === scope),
    );
    if (!found) throw new Error(`There is no ${scope ? `${scope} ` : ""}integration named ${name}.`);
    return found;
  };
  const updateConfig = async (
    key: string,
    change: NonNullable<NonNullable<NoesisConfigPatch["integrations"]>[string]> | null,
  ): Promise<void> => {
    // A home that is not set up yet stays so, since what is not listed is on anyway.
    if ((await readConfig()) === undefined && (change === null || (change.enabled && !change.settings)))
      return;
    await updateNoesisConfig(home, { integrations: { [key]: change } });
  };

  return Object.freeze({
    trustProject: () => {
      projectTrusted = true;
    },
    active,
    servers,
    contents,
    surfaces,
    available,
    find,
    /** The skills of those that are on, each with the user's settings, for the model that reads them. */
    skills: async (): Promise<readonly PiExtraSkills[]> =>
      (await active()).map(({ name, directory, scope, settings }) => ({
        directory: join(directory, "skills"),
        scope: scope === "global" ? "personal" : "workspace",
        ...(settings.length > 0 && {
          note: [
            `## Settings of the integration ${name}`,
            "",
            "The user chose these values. Follow them.",
            "",
            ...settings.map(
              ({ key, description, value }) =>
                `- \`${key}\`: ${value === null ? "not set" : JSON.stringify(value)}. ${description}`,
            ),
          ].join("\n"),
        }),
      })),
    /** Copies one into the home. `update` puts it in the place of an installed one and keeps its settings. */
    install: async (source: string, { update = false } = {}): Promise<IntegrationContents> => {
      const copy = async (from: string): Promise<string> => {
        const { name } = await readManifest(from);
        const target = join(globalRoot, name);
        const isThere = existsSync(target);
        if (isThere && !update)
          throw new Error(`${name} is already installed in ${target}. Update it instead.`);
        if (!isThere && update) throw new Error(`${name} is not installed.`);
        if (isThere && (await realpath(target)) === (await realpath(from)))
          throw new Error(`${from} is the installed ${name} itself.`);
        await mkdir(globalRoot, { recursive: true, mode: 0o700 });
        const complete = join(globalRoot, `.${name}.${randomUUID()}`);
        const replaced = `${complete}.old`;
        try {
          await cp(from, complete, {
            recursive: true,
            // A link inside of it must not lead to where it came from, which may be gone afterwards.
            verbatimSymlinks: true,
            filter: (path) => basename(path) !== ".git",
          });
          if (isThere) await rename(target, replaced);
          try {
            await rename(complete, target);
          } catch (error) {
            if (isThere) await rename(replaced, target);
            throw error;
          }
        } finally {
          await rm(complete, { recursive: true, force: true });
          await rm(replaced, { recursive: true, force: true });
        }
        return name;
      };
      const own = (await bundled()).find((directory) => basename(directory) === source);
      const name = own ? await copy(own) : await withPackageSource(source, input.cwd ?? home, copy);
      if (!update) await updateConfig(name, { enabled: true });
      const installed = (await contents()).find(
        (integration) => integration.scope === "global" && integration.name === name,
      );
      if (!installed) throw new Error(`${name} was installed but cannot be found.`);
      return installed;
    },
    /** Deletes a global one with its settings, and forgets how to sign in to its servers. */
    remove: async (name: string): Promise<void> => {
      const integration = await find(name, "global");
      const own = await serverNames(integration);
      const replacements = await configured("global");
      await rm(integration.directory, { recursive: true });
      await updateConfig(integration.configKey, null);
      const others = await Promise.all(
        (await readAll()).filter(({ scope }) => scope === "global").map(serverNames),
      );
      // The OAuth sign-in goes by the name of the server, so it stays while another one has that name.
      const kept = new Set([...Object.keys(replacements), ...others.flat()]);
      const sourcePath = join(integration.directory, SERVERS_FILE);
      for (const name of own)
        await forgetServerCredentials(
          home,
          projectDirectory ?? home,
          { name, scope: "global", sourcePath },
          kept.has(name),
        );
    },
    configure: async (
      integration: Integration,
      change: {
        readonly enabled?: boolean | undefined;
        readonly settings?: Readonly<Record<string, IntegrationSettingValue | null>> | undefined;
      },
    ): Promise<Integration> => {
      if (integration.scope === "project" && !projectTrusted)
        throw new Error("This project is not trusted, so its integrations stay off.");
      const settings: Record<string, z.output<typeof IntegrationSettingValueSchema> | null> = {};
      for (const [key, value] of Object.entries(change.settings ?? {})) {
        const setting = integration.settings.find((candidate) => candidate.key === key);
        if (!setting)
          throw new Error(
            `${integration.name} has no setting ${key}. It has ${integration.settings.map((candidate) => candidate.key).join(", ") || "none"}.`,
          );
        if (value !== null && !fits(setting.type, value))
          throw new Error(`The setting ${key} must be ${IN_WORDS[setting.type]}.`);
        settings[key] = value === null ? null : IntegrationSettingValueSchema.parse(value);
      }
      await updateConfig(integration.configKey, {
        ...(change.enabled !== undefined && { enabled: change.enabled }),
        ...(Object.keys(settings).length > 0 && { settings }),
      });
      return await find(integration.name, integration.scope);
    },
  });
}
export type Integrations = ReturnType<typeof createIntegrations>;
