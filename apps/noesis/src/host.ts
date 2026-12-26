import { join } from "node:path";
import type { ResolvedNoesisConfig } from "@noesis/config";
import { type ClientRequestStore, createClientRequestStore } from "@noesis/runtime";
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
import { type ApplicationMcpIntegration, createApplicationMcpIntegration } from "./mcp-integration.ts";
import { prepareNoesisBuiltInSkills } from "./noesis-skill.ts";
import {
  type ApplicationRuntime,
  type ApplicationRuntimeCompositionOptions,
  createApplicationRuntimeComposition,
} from "./runtime-composition.ts";

export interface ApplicationHostOptions {
  readonly recoverInterruptedOperations: boolean;
  readonly enableMcp: boolean;
  /** Defaults to the models and credentials under the configured home. */
  readonly services?: PiModelServices;
}

/**
 * Gives each project its own skills and MCP servers. All projects share the global MCP servers, so
 * a change one of them makes to a global server reaches the others.
 */
function createProjectOpener(
  config: ResolvedNoesisConfig,
  services: PiModelServices,
  requests: ClientRequestStore,
  builtInSkills: Awaited<ReturnType<typeof prepareNoesisBuiltInSkills>>,
  enableMcp: boolean,
): NonNullable<ApplicationRuntimeCompositionOptions["openProject"]> {
  const integrations = new Set<ApplicationMcpIntegration>();
  return (project, workspaceTrusted) => {
    const skills = createPiSkillLibrary({
      cwd: project.root,
      agentDirectory: join(config.home, "agent"),
      workspaceTrusted,
      builtInSkills,
    });
    if (!enableMcp) return { skills };
    const integration = createApplicationMcpIntegration({
      home: config.home,
      projectDirectory: project.root,
      sampling: createPiMcpSamplingPort({
        models: services.models,
        provider: config.agent.provider,
        model: config.agent.model,
        reasoning: config.agent.thinkingLevel,
      }),
      requests,
      workspaceTrusted,
      onGlobalChange: (name) => {
        // A server that does not come up there is shown as failed in that project's list.
        for (const other of integrations)
          if (other !== integration) void other.refreshGlobalServer(name).catch(() => undefined);
      },
      onClose: () => integrations.delete(integration),
    });
    integrations.add(integration);
    return { skills, mcp: integration };
  };
}

/**
 * Builds a complete runtime in this process and returns it as the protocol's client port. It knows
 * of no client and no project: any number of clients may share the returned port, each session works
 * in its own project, and the caller shuts the runtime down.
 */
export async function createApplicationHost(
  config: ResolvedNoesisConfig,
  options: ApplicationHostOptions,
): Promise<ApplicationRuntime> {
  const services = options.services ?? (await createPiModelServices(config.home));
  preparePiModelSelection(services.catalog, config.agent);
  preparePiModelSelection(services.catalog, config.agents);
  const builtInSkills = await prepareNoesisBuiltInSkills(config.home);
  const requests = createClientRequestStore();
  const openProject = createProjectOpener(config, services, requests, builtInSkills, options.enableMcp);
  return await createApplicationRuntimeComposition({
    config,
    openProject,
    recoverInterruptedOperations: options.recoverInterruptedOperations,
    createAgent: (codeExecution, skills) =>
      createPiAgentRuntime(config.home, services.models, {
        codeExecution,
        skills,
        requirePinnedSkillSnapshot: true,
      }),
    createRoleRunner: (configurations) =>
      createPiAgentRoleRunner(config.home, services.models, configurations),
    subAgentTaskRunner: createPiSubAgentTaskRunner(config.home, services.models),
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
  });
}
