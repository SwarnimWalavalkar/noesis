import { join } from "node:path";
import type { ResolvedNoesisConfig } from "@noesis/config";
import { createConditionalObject } from "@noesis/domain";
import { createClientRequestStore } from "@noesis/runtime";
import {
  createPiAgentRoleRunner,
  createPiAgentRuntime,
  createPiMcpSamplingPort,
  createPiModelServices,
  createPiSkillLibrary,
  createPiSubAgentTaskRunner,
  listPiModelRoutes,
  type PiModelServices,
  preparePiModelSelection,
} from "@noesis/runtime-pi";
import { createIntegrations } from "./integrations.ts";
import { createSkillSettings } from "./skill-settings.ts";
import { createApplicationMcp } from "./mcp-integration.ts";
import { prepareNoesisBuiltInSkills } from "./noesis-skill.ts";
import { NOESIS_VERSION } from "./update.ts";
import {
  type ApplicationRuntime,
  type ApplicationRuntimeCompositionOptions,
  createApplicationRuntimeComposition,
} from "./runtime-composition.ts";

export interface ApplicationHostOptions {
  /** Defaults to the models and credentials under the configured home. */
  readonly services?: PiModelServices;
  /** How long a session nobody follows stays in memory after its last use. */
  readonly idleSessionMs?: number;
  readonly triggers?: NonNullable<ApplicationRuntimeCompositionOptions["triggers"]>;
  readonly server?: NonNullable<ApplicationRuntimeCompositionOptions["server"]>;
  readonly surfaces?: NonNullable<ApplicationRuntimeCompositionOptions["surfaces"]>;
  /** Turns from before a restart go on when this resolves. Without it they do at once. */
  readonly ready?: Promise<void>;
}

/**
 * Builds a complete runtime in this process and returns it as the protocol's client port. It knows
 * of no client and no project: any number of clients may share the returned port, each session works
 * in its own project, and the caller shuts the runtime down.
 */
export async function createApplicationHost(
  config: ResolvedNoesisConfig,
  options: ApplicationHostOptions = {},
): Promise<ApplicationRuntime> {
  const services = options.services ?? (await createPiModelServices(config.home));
  preparePiModelSelection(services.catalog, config.agent);
  preparePiModelSelection(services.catalog, config.agents);
  const builtInSkills = await prepareNoesisBuiltInSkills(config.home);
  const requests = createClientRequestStore();
  const skillSettings = createSkillSettings(config.home);
  const globalIntegrations = createIntegrations({ home: config.home });
  const mcp = createApplicationMcp({
    home: config.home,
    directory: join(config.home, "workspace"),
    sampling: createPiMcpSamplingPort({
      models: services.models,
      provider: config.agent.provider,
      model: config.agent.model,
      reasoning: config.agent.thinkingLevel,
    }),
    requests,
    integrationServers: async () => await globalIntegrations.servers("global"),
  });
  const base: ApplicationRuntimeCompositionOptions = {
    config,
    openProject: (project, trusted) => {
      const integrations = createIntegrations({
        home: config.home,
        projectDirectory: project.root,
        projectTrusted: trusted,
        cwd: project.root,
      });
      return {
        integrations,
        skills: createPiSkillLibrary({
          cwd: project.root,
          agentDirectory: join(config.home, "agent"),
          workspaceTrusted: trusted,
          builtInSkills,
          readDisabled: skillSettings.readDisabled,
          readExtraSkills: integrations.skills,
        }),
        mcp: mcp.openProject(project.root, trusted, async () => await integrations.servers("project")),
      };
    },
    createAgent: (codeExecution, skills) =>
      createPiAgentRuntime(config.home, services.models, {
        codeExecution,
        skills,
        requirePinnedSkillSnapshot: true,
        release: NOESIS_VERSION,
      }),
    createRoleRunner: (configurations) =>
      createPiAgentRoleRunner(config.home, services.models, configurations),
    subAgentTaskRunner: createPiSubAgentTaskRunner(config.home, services.models, { release: NOESIS_VERSION }),
    listModelRoutes: () => listPiModelRoutes(services.catalog),
    refreshModelRoutes: async (signal) => {
      await services.refresh(signal);
      return listPiModelRoutes(services.catalog);
    },
    providerAuthStatus: services.auth.status,
    authenticateProvider: services.auth.login,
    requests,
    disconnectProvider: async (providerId) => {
      await services.auth.logout(providerId);
      return await services.auth.status(providerId);
    },
    resolveModelContext: (provider, model) => {
      const selected = services.catalog.getModel(provider, model);
      if (!selected) throw new Error(`Unknown Pi model ${provider}/${model}`);
      return Object.freeze({
        contextWindow: selected.contextWindow,
        maxOutputTokens: selected.maxTokens,
      });
    },
  };
  return await createApplicationRuntimeComposition(
    createConditionalObject({ ...base, closeSharedServices: mcp.close })
      .addOptional(options.idleSessionMs === undefined ? undefined : { idleSessionMs: options.idleSessionMs })
      .addOptional(options.triggers === undefined ? undefined : { triggers: options.triggers })
      .addOptional(options.ready === undefined ? undefined : { ready: options.ready })
      .addOptional(options.server === undefined ? undefined : { server: options.server })
      .addOptional(options.surfaces === undefined ? undefined : { surfaces: options.surfaces })
      .finish(),
  );
}
