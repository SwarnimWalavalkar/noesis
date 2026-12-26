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
import { createApplicationMcpIntegration } from "./mcp-integration.ts";
import { prepareNoesisBuiltInSkills } from "./noesis-skill.ts";
import {
  type ApplicationRuntime,
  type ApplicationRuntimeCompositionOptions,
  createApplicationRuntimeComposition,
  resolveActiveProject,
} from "./runtime-composition.ts";

export interface ApplicationHostOptions {
  /** The project the runtime works in. */
  readonly directory: string;
  readonly recoverInterruptedOperations: boolean;
  readonly workspaceTrusted: boolean;
  readonly enableMcp: boolean;
  /** Opens an MCP sign-in page on the machine the host runs on. */
  readonly openUrl: (url: string) => Promise<void>;
  /** Defaults to the models and credentials under the configured home. */
  readonly services?: PiModelServices;
}

/**
 * Builds a complete runtime in this process and returns it as the protocol's client port. It knows
 * of no client: any number may share the returned port, and the caller shuts it down.
 */
export async function createApplicationHost(
  config: ResolvedNoesisConfig,
  options: ApplicationHostOptions,
): Promise<ApplicationRuntime> {
  const services = options.services ?? (await createPiModelServices(config.home));
  preparePiModelSelection(services.catalog, config.agent);
  preparePiModelSelection(services.catalog, config.agents);
  const project = await resolveActiveProject(options.directory);
  const skills = createPiSkillLibrary({
    cwd: project.root,
    agentDirectory: join(config.home, "agent"),
    workspaceTrusted: options.workspaceTrusted,
    builtInSkills: await prepareNoesisBuiltInSkills(config.home),
  });
  const requests = createClientRequestStore();
  const mcp = options.enableMcp
    ? createApplicationMcpIntegration({
        home: config.home,
        projectDirectory: project.root,
        sampling: createPiMcpSamplingPort({
          models: services.models,
          provider: config.agent.provider,
          model: config.agent.model,
          reasoning: config.agent.thinkingLevel,
        }),
        requests,
        workspaceTrusted: options.workspaceTrusted,
        openUrl: options.openUrl,
      })
    : undefined;
  try {
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    return await createApplicationRuntimeComposition(
      createConditionalObject({
        config,
        project,
        skills,
      } as const)
        .addOptional(mcp ? { mcp } : undefined)
        .add({
          recoverInterruptedOperations: options.recoverInterruptedOperations,
          createAgent: (codeExecution, skillLibrary) =>
            createPiAgentRuntime(
              project.root,
              services.models,
              createConditionalObject({
                codeExecution,
                requirePinnedSkillSnapshot: true,
              } as const)
                .addOptional(skillLibrary ? { skills: skillLibrary } : undefined)
                .finish(),
            ),
          createRoleRunner: (configurations) =>
            createPiAgentRoleRunner(project.root, services.models, configurations),
          subAgentTaskRunner: createPiSubAgentTaskRunner(project.root, services.models),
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
        } satisfies Pick<
          ApplicationRuntimeCompositionOptions,
          | "recoverInterruptedOperations"
          | "createAgent"
          | "createRoleRunner"
          | "subAgentTaskRunner"
          | "listModelRoutes"
          | "refreshModelRoutes"
          | "providerAuthStatus"
          | "authenticateProvider"
          | "disconnectProvider"
          | "requests"
          | "resolveModelContext"
        >)
        .finish(),
    );
  } catch (error) {
    await mcp?.close().catch(() => undefined);
    throw error;
  }
}
