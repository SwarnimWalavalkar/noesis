import type { ModelRoute, NoesisClientPort } from "@noesis/protocol";
import {
  BUILT_IN_AGENT_DEFAULTS,
  BUILT_IN_REFLECTION_DEFAULTS,
  BUILT_IN_REVIEW_DEFAULTS,
  BUILT_IN_TITLES_DEFAULTS,
  type AgentConfig,
  NoesisConfigPatchSchema,
  ReflectionModeSchema,
  ThinkingLevelSchema,
  readNoesisConfig,
  type NoesisConfigPatch,
  type ResolvedNoesisConfig,
} from "@noesis/config";
import { createConditionalObject, JsonValueSchema, toJsonValue } from "@noesis/domain";
import { DEFAULT_CONTEXT_TOKEN_BUDGET } from "@noesis/runtime";
import { defineTool, type ToolDefinition } from "@noesis/tools";
import type { ClientRequestStore } from "@noesis/runtime";
import { z } from "zod";
import { resolveListenAddress } from "./server-address.ts";

export interface ConfigurationPort {
  readonly current: () => ResolvedNoesisConfig;
  /** Writes the patch, rereads the file, and makes the result the live configuration. */
  readonly update: (patch: NoesisConfigPatch) => Promise<ResolvedNoesisConfig>;
  readonly listModelRoutes?: () => readonly ModelRoute[];
  readonly refreshModelRoutes?: (signal?: AbortSignal) => Promise<readonly ModelRoute[]>;
  readonly providerAuthStatus?: NonNullable<NoesisClientPort["providerAuthStatus"]>;
  readonly disconnectProvider?: NonNullable<NoesisClientPort["disconnectProvider"]>;
  readonly interactions?: Pick<ClientRequestStore["ask"], "authenticateProvider">;
  /** Where the running server takes webhooks, if it does. */
  readonly webhooksUrl?: () => string | undefined;
}

const FOREGROUND_ROUTE_TIMING =
  "Applies when Noesis next starts a session without an explicit route, normally the next launch. Switch the current session with /provider, /model, or /reasoning.";
const NEXT_TURN = "Applies from the next turn.";
const NEXT_LAUNCH = "Applies when Noesis next starts.";
const NEXT_ACTION = "Applies from the next action.";
const NEXT_PLACE =
  "Applies at once, from the next run that starts. A lower limit stops no run that already works.";
const NEXT_SERVER = "Applies when the server next starts, after `noesis server restart`.";
const NEXT_SESSION_TITLE =
  "Applies to the next session's first message; existing titles stay. session.update renames the current session.";

/** Static guidance returned by config.inspect so the agent can explain each setting. */
const SETTINGS = Object.freeze([
  {
    key: "agent.provider",
    description: "Foreground model provider. Use providers.list for valid IDs.",
    appliesWhen: FOREGROUND_ROUTE_TIMING,
    overriddenBy: "--provider or NOESIS_PROVIDER",
  },
  {
    key: "agent.model",
    description: "Foreground model ID for the configured provider.",
    appliesWhen: FOREGROUND_ROUTE_TIMING,
    overriddenBy: "--model or NOESIS_MODEL",
  },
  {
    key: "agent.thinkingLevel",
    description: "Foreground reasoning level: off, minimal, low, medium, high, xhigh, or max.",
    appliesWhen: FOREGROUND_ROUTE_TIMING,
    overriddenBy: "--thinking-level or NOESIS_THINKING_LEVEL",
  },
  {
    key: "agents.provider",
    description: "Default provider for new subagents. null inherits the foreground session route.",
    appliesWhen: NEXT_TURN,
  },
  {
    key: "agents.model",
    description: "Default model for new subagents. null inherits the foreground session route.",
    appliesWhen: NEXT_TURN,
  },
  {
    key: "agents.thinkingLevel",
    description: "Default reasoning level for new subagents. null inherits the foreground session.",
    appliesWhen: NEXT_TURN,
  },
  {
    key: "context.tokenBudget",
    description:
      "Positive integer up to 1,000,000 that bounds each model request. Default 160000. Noesis keeps it below the model's context window minus its maximum output.",
    appliesWhen: NEXT_TURN,
  },
  {
    key: "context.autoCompact",
    description:
      "Whether Noesis compacts older history automatically before an over-budget turn. Default true.",
    appliesWhen: NEXT_TURN,
  },
  {
    key: "titles.enabled",
    description:
      "Whether Noesis names each new session from its first message with a separate model call. Default true.",
    appliesWhen: NEXT_SESSION_TITLE,
  },
  {
    key: "titles.provider",
    description: "Provider for the title model. null uses the session's own provider.",
    appliesWhen: NEXT_SESSION_TITLE,
  },
  {
    key: "titles.model",
    description: "Model that writes session titles. null uses the session's own model.",
    appliesWhen: NEXT_SESSION_TITLE,
  },
  {
    key: "titles.thinkingLevel",
    description: "Reasoning level for the title model. Default off.",
    appliesWhen: NEXT_SESSION_TITLE,
  },
  {
    key: "reflection.mode",
    description:
      "How Noesis learns from past turns. scheduled, the default, reads all turns since the last time in one pass, started by triggers/reflect.md or /reflect. per-turn reflects on each exchange by itself. They never run together.",
    appliesWhen: NEXT_LAUNCH,
  },
  {
    key: "reflection.provider",
    description:
      "Only for per-turn: provider for the model that reviews each exchange for lasting lessons. null uses the foreground provider.",
    appliesWhen: NEXT_LAUNCH,
  },
  {
    key: "reflection.model",
    description:
      "Only for per-turn: model that reviews each exchange for lasting lessons. null uses the foreground model.",
    appliesWhen: NEXT_LAUNCH,
  },
  {
    key: "reflection.thinkingLevel",
    description: "Only for per-turn: reasoning level for the reflection model. Default low.",
    appliesWhen: NEXT_LAUNCH,
  },
  {
    key: "reflection.idleMinutes",
    description:
      "Only for per-turn: minutes a turn waits for the user's reply before Noesis reflects on it without one. The next user message starts reflection at once. Default 10.",
    appliesWhen: NEXT_LAUNCH,
  },
  {
    key: "review.enabled",
    description:
      "Whether a model reviews each of your actions that is not a read and asks the user about the dangerous ones. Default true. Changing any review setting always asks the user.",
    appliesWhen: NEXT_ACTION,
  },
  {
    key: "review.provider",
    description:
      "Provider for the review model. Set it together with review.model. With both null, the session's own route reviews. With only one set, the other comes from agent.",
    appliesWhen: NEXT_ACTION,
  },
  {
    key: "review.model",
    description: "Model that reviews actions. A small, fast one fits. Set it together with review.provider.",
    appliesWhen: NEXT_ACTION,
  },
  {
    key: "review.thinkingLevel",
    description: "Reasoning level for the review model. Default low.",
    appliesWhen: NEXT_ACTION,
  },
  {
    key: "unattended.maxConcurrent",
    description:
      "How many turns that no person started, such as runs of triggers, may run at the same time. The others wait for a place. A turn the user starts never waits for them. A whole number from 1 to 100. Default 10.",
    appliesWhen: NEXT_PLACE,
  },
  {
    key: "server.listen",
    description:
      "HOST:PORT on which the server also serves the user's other devices, such as this computer's Tailscale address. null serves this computer only.",
    appliesWhen: NEXT_SERVER,
  },
  {
    key: "webhooks.listen",
    overriddenBy: "noesis serve --webhooks",
    description:
      "HOST:PORT on which the server takes webhooks for trigger files with `source: webhook`, and nothing else. Normally 127.0.0.1 and a port that Tailscale Funnel forwards to. null takes none. `webhooksUrl` says where the running server takes them.",
    appliesWhen: NEXT_SERVER,
  },
]);

const AGENT_KEYS = ["provider", "model", "thinkingLevel"] as const;

const route = ({ provider, model, thinkingLevel }: ResolvedNoesisConfig["agent"]) => ({
  provider,
  model,
  thinkingLevel,
});
const effective = (config: ResolvedNoesisConfig) => ({
  agent: route(config.agent),
  agents: route(config.agents),
  context: {
    tokenBudget: config.context.tokenBudget ?? DEFAULT_CONTEXT_TOKEN_BUDGET,
    autoCompact: config.context.autoCompact ?? true,
  },
  titles: {
    enabled: config.titles.enabled,
    provider: config.titles.provider ?? null,
    model: config.titles.model ?? null,
    thinkingLevel: config.titles.thinkingLevel,
  },
  reflection: {
    mode: config.reflection.mode,
    provider: config.reflection.provider ?? null,
    model: config.reflection.model ?? null,
    thinkingLevel: config.reflection.thinkingLevel,
    idleMinutes: config.reflection.idleMinutes,
  },
  review: {
    enabled: config.review.enabled,
    provider: config.review.provider ?? null,
    model: config.review.model ?? null,
    thinkingLevel: config.review.thinkingLevel,
  },
  unattended: { maxConcurrent: config.unattended.maxConcurrent },
  server: { listen: config.server.listen ?? null },
  webhooks: { listen: config.webhooks.listen ?? null },
});

type Route = ResolvedNoesisConfig["agent"];

/** undefined keeps the current value, null falls back, and anything else replaces it. */
const patched = <T>(next: T | null | undefined, kept: T, cleared: T): T =>
  next === undefined ? kept : next === null ? cleared : next;

/** A model that lists no reasoning levels supports only `off`, as the route picker shows. */
export const supportedThinkingLevels = (
  route: Pick<ModelRoute, "thinkingLevels">,
): readonly Route["thinkingLevel"][] => (route.thinkingLevels.length > 0 ? route.thinkingLevels : ["off"]);

const sameRoute = (left: Route, right: Route): boolean => AGENT_KEYS.every((key) => left[key] === right[key]);

/**
 * The provider and model that review actions, which belong together. With neither set, it is the
 * session's own route. With one set, the other comes from the configured foreground route, never from
 * the session, so a session on another provider is not asked for a model it lacks.
 */
export function reviewRoute(
  review: { readonly provider?: string | undefined; readonly model?: string | undefined },
  configured: Pick<Route, "provider" | "model">,
  session: Pick<Route, "provider" | "model">,
): Pick<Route, "provider" | "model"> {
  const base = review.provider === undefined && review.model === undefined ? session : configured;
  return { provider: review.provider ?? base.provider, model: review.model ?? base.model };
}

/**
 * The routes before and after a patch. `stored` is the foreground route config.json will hold, starting from
 * the file's current `agent` section, with unset or cleared fields falling back to built-in defaults. `agent` is the foreground route that actually runs, where a
 * command-line or environment override still wins. Subagent fields that inherit, or are cleared, take the
 * current session's route, because that is what a subagent spawned from this session runs. The title model
 * likewise falls back to the session's provider and model, which is what titling a session like this one uses.
 */
export const routesAfter = (
  before: ResolvedNoesisConfig,
  patch: NoesisConfigPatch,
  session: Route,
  file: AgentConfig,
) => {
  const overridden = (key: (typeof AGENT_KEYS)[number]) =>
    before.sources[key] === "cli" || before.sources[key] === "environment";
  const stored: Route = {
    provider: patched(
      patch.agent?.provider,
      file.provider ?? BUILT_IN_AGENT_DEFAULTS.provider,
      BUILT_IN_AGENT_DEFAULTS.provider,
    ),
    model: patched(
      patch.agent?.model,
      file.model ?? BUILT_IN_AGENT_DEFAULTS.model,
      BUILT_IN_AGENT_DEFAULTS.model,
    ),
    thinkingLevel: patched(
      patch.agent?.thinkingLevel,
      file.thinkingLevel ?? BUILT_IN_AGENT_DEFAULTS.thinkingLevel,
      BUILT_IN_AGENT_DEFAULTS.thinkingLevel,
    ),
  };
  const agent: Route = {
    provider: overridden("provider") ? before.agent.provider : stored.provider,
    model: overridden("model") ? before.agent.model : stored.model,
    thinkingLevel: overridden("thinkingLevel") ? before.agent.thinkingLevel : stored.thinkingLevel,
  };
  const inherits = (key: (typeof AGENT_KEYS)[number]) => before.agentsSources[key] === "foreground";
  const agentsBefore: Route = {
    provider: inherits("provider") ? session.provider : before.agents.provider,
    model: inherits("model") ? session.model : before.agents.model,
    thinkingLevel: inherits("thinkingLevel") ? session.thinkingLevel : before.agents.thinkingLevel,
  };
  const agents: Route = {
    provider: patched(patch.agents?.provider, agentsBefore.provider, session.provider),
    model: patched(patch.agents?.model, agentsBefore.model, session.model),
    thinkingLevel: patched(patch.agents?.thinkingLevel, agentsBefore.thinkingLevel, session.thinkingLevel),
  };
  const titlesBefore: Route = {
    provider: before.titles.provider ?? session.provider,
    model: before.titles.model ?? session.model,
    thinkingLevel: before.titles.thinkingLevel,
  };
  const titles: Route = {
    provider: patched(patch.titles?.provider, titlesBefore.provider, session.provider),
    model: patched(patch.titles?.model, titlesBefore.model, session.model),
    thinkingLevel: patched(
      patch.titles?.thinkingLevel,
      titlesBefore.thinkingLevel,
      BUILT_IN_TITLES_DEFAULTS.thinkingLevel,
    ),
  };
  // Unset reflection fields follow the configured foreground route when Noesis next starts.
  const reflectionBefore: Route = {
    provider: before.reflection.provider ?? before.agent.provider,
    model: before.reflection.model ?? before.agent.model,
    thinkingLevel: before.reflection.thinkingLevel,
  };
  const reflection: Route = {
    provider: patched(patch.reflection?.provider, reflectionBefore.provider, agent.provider),
    model: patched(patch.reflection?.model, reflectionBefore.model, agent.model),
    thinkingLevel: patched(
      patch.reflection?.thinkingLevel,
      reflectionBefore.thinkingLevel,
      BUILT_IN_REFLECTION_DEFAULTS.thinkingLevel,
    ),
  };
  const reviewBefore: Route = {
    ...reviewRoute(before.review, before.agent, session),
    thinkingLevel: before.review.thinkingLevel,
  };
  const review: Route = {
    ...reviewRoute(
      {
        provider: patched(patch.review?.provider, before.review.provider, undefined),
        model: patched(patch.review?.model, before.review.model, undefined),
      },
      agent,
      session,
    ),
    thinkingLevel: patched(
      patch.review?.thinkingLevel,
      reviewBefore.thinkingLevel,
      BUILT_IN_REVIEW_DEFAULTS.thinkingLevel,
    ),
  };
  return {
    stored,
    agent,
    agents,
    agentsBefore,
    titles,
    titlesBefore,
    reflection,
    reflectionBefore,
    review,
    reviewBefore,
  };
};

const providerTarget = z.strictObject({ provider: z.string().min(1) });

const RouteSchema = z.strictObject({
  provider: z.string(),
  model: z.string(),
  thinkingLevel: ThinkingLevelSchema,
});
const EffectiveSchema = z.strictObject({
  agent: RouteSchema,
  agents: RouteSchema,
  context: z.strictObject({ tokenBudget: z.number(), autoCompact: z.boolean() }),
  /** A null provider or model uses the session's own. */
  titles: z.strictObject({
    enabled: z.boolean(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    thinkingLevel: ThinkingLevelSchema,
  }),
  /** A null provider or model uses the foreground route. */
  reflection: z.strictObject({
    mode: ReflectionModeSchema,
    provider: z.string().nullable(),
    model: z.string().nullable(),
    thinkingLevel: ThinkingLevelSchema,
    idleMinutes: z.number(),
  }),
  /** With a null provider and model, the session's own route reviews. */
  review: z.strictObject({
    enabled: z.boolean(),
    provider: z.string().nullable(),
    model: z.string().nullable(),
    thinkingLevel: ThinkingLevelSchema,
  }),
  unattended: z.strictObject({ maxConcurrent: z.number() }),
  server: z.strictObject({ listen: z.string().nullable() }),
  webhooks: z.strictObject({ listen: z.string().nullable() }),
});
const ConfigSourceSchema = z.enum(["cli", "environment", "config", "default"]);
const AgentDefaultSourceSchema = z.enum(["configured", "foreground"]);
const AuthenticationSchema = z
  .strictObject({
    provider: z.string(),
    configured: z.boolean(),
    source: z.enum(["oauth", "stored-api-key", "environment", "none"]),
    expired: z.boolean().nullable(),
  })
  .nullable();
const AppliesWhenSchema = z.strictObject({
  agent: z.string(),
  agents: z.string(),
  context: z.string(),
  titles: z.string(),
  reflection: z.string(),
  review: z.string(),
  unattended: z.string(),
  server: z.string(),
  webhooks: z.string(),
});

const ConfigInspectOutputSchema = z.strictObject({
  home: z.string(),
  path: z.string(),
  /** Where the running server takes webhooks now, as `noesis server status` shows it. Null when it takes none. */
  webhooksUrl: z.string().nullable(),
  /** The config.json contents, or null before the file exists. */
  stored: JsonValueSchema,
  effective: EffectiveSchema,
  sources: z.strictObject({
    agent: z.strictObject({
      provider: ConfigSourceSchema,
      model: ConfigSourceSchema,
      thinkingLevel: ConfigSourceSchema,
    }),
    agents: z.strictObject({
      provider: AgentDefaultSourceSchema,
      model: AgentDefaultSourceSchema,
      thinkingLevel: AgentDefaultSourceSchema,
    }),
  }),
  settings: z.array(
    z.strictObject({
      key: z.string(),
      description: z.string(),
      appliesWhen: z.string(),
      overriddenBy: z.string().nullable(),
    }),
  ),
});
const ConfigUpdateOutputSchema = z.strictObject({
  path: z.string(),
  previous: EffectiveSchema,
  effective: EffectiveSchema,
  overridden: z.array(z.strictObject({ key: z.string(), source: ConfigSourceSchema, value: z.string() })),
  providers: z.array(z.strictObject({ provider: z.string(), authentication: AuthenticationSchema })),
  appliesWhen: AppliesWhenSchema,
});
const ProviderSummarySchema = z.strictObject({
  provider: z.string(),
  name: z.string(),
  authentication: AuthenticationSchema,
  models: z.number(),
  defaultModel: z.string().nullable(),
});
const ProviderDetailSchema = z.strictObject({
  provider: z.string(),
  name: z.string(),
  authentication: AuthenticationSchema,
  allowsCustomModelIds: z.boolean(),
  models: z.array(
    z.strictObject({
      model: z.string(),
      name: z.string(),
      default: z.boolean(),
      thinkingLevels: z.array(ThinkingLevelSchema),
    }),
  ),
});
const ProvidersListOutputSchema = z.union([
  z.strictObject({ providers: z.array(ProviderSummarySchema) }),
  ProviderDetailSchema,
]);
const ProviderAuthenticationOutputSchema = z.strictObject({
  provider: z.string(),
  authentication: AuthenticationSchema,
});

/** Foreground adapters for Noesis's configuration and provider credentials, bound to the current session's route. */
export function createConfigurationTools(port: ConfigurationPort, session: Route): readonly ToolDefinition[] {
  const routes = async (signal?: AbortSignal): Promise<readonly ModelRoute[]> => {
    if (!port.refreshModelRoutes) return port.listModelRoutes?.() ?? [];
    try {
      return await port.refreshModelRoutes(signal);
    } catch {
      return port.listModelRoutes?.() ?? [];
    }
  };
  const knownRoutes = async (provider: string, model: string | undefined, signal: AbortSignal) => {
    const listed = port.listModelRoutes?.() ?? [];
    const matches = (candidate: readonly ModelRoute[]) =>
      candidate.some(
        (route) => route.provider === provider && (model === undefined || route.model === model),
      );
    return matches(listed) ? listed : await routes(signal);
  };
  const providerName = (catalog: readonly ModelRoute[], provider: string): string =>
    catalog.find((route) => route.provider === provider)?.providerName ?? provider;

  /** Rejects routes the model catalog does not offer. Skipped when no catalog is available. */
  const validateRoute = async (
    section: "agent" | "agents" | "titles" | "reflection" | "review",
    { provider, model, thinkingLevel }: Route,
    signal: AbortSignal,
  ): Promise<void> => {
    const catalog = await knownRoutes(provider, model, signal);
    if (catalog.length === 0) return;
    const providerRoutes = catalog.filter((route) => route.provider === provider);
    if (providerRoutes.length === 0)
      throw new Error(`${section}.provider ${provider} is not a known provider; inspect providers.list`);
    const route = providerRoutes.find((candidate) => candidate.model === model);
    if (!route && !providerRoutes.some((candidate) => candidate.allowsCustomModelIds))
      throw new Error(
        `${section}.model ${model} is not offered by ${provider}; inspect providers.list({ provider: ${JSON.stringify(provider)} })`,
      );
    const supported = route ? supportedThinkingLevels(route) : undefined;
    if (supported && !supported.includes(thinkingLevel))
      throw new Error(
        `${provider}/${model} does not support reasoning level ${thinkingLevel}. Supported: ${supported.join(", ")}`,
      );
  };

  const authentication = (
    status: Awaited<ReturnType<NonNullable<ConfigurationPort["providerAuthStatus"]>>>,
  ) => ({
    provider: status.provider,
    configured: status.configured,
    source: status.source,
    expired: status.expired ?? null,
  });
  const authenticationStatus = async (provider: string) =>
    port.providerAuthStatus ? authentication(await port.providerAuthStatus(provider)) : null;

  return Object.freeze([
    defineTool({
      name: "config.inspect",
      label: "Inspect Noesis configuration",
      description:
        "Read Noesis's home directory, where the running server takes webhooks, the effective configuration, the stored config.json contents, where each foreground value came from, and what every setting does and when it applies. agent.* is only the default for new sessions; session.inspect reports the model the current session is running. Use config.update to change settings.",
      inputSchema: z.strictObject({}),
      outputSchema: ConfigInspectOutputSchema,
      effect: () => ({ effect: "read", resource: "config:noesis", estimatedCost: 0 }),
      execute: async () => {
        const config = port.current();
        const stored = await readNoesisConfig(config.home);
        if (!stored.ok) throw stored.error;
        return {
          home: config.home,
          webhooksUrl: port.webhooksUrl?.() ?? null,
          path: config.configPath,
          stored: toJsonValue(stored.value.config ?? null),
          effective: effective(config),
          sources: { agent: config.sources, agents: config.agentsSources },
          settings: SETTINGS.map((setting) => ({ overriddenBy: null, ...setting })),
        };
      },
    }),
    defineTool({
      name: "config.update",
      label: "Update Noesis configuration",
      description:
        "Change Noesis's configuration with one partial patch of agent, agents, context, titles, reflection, review, unattended, server, and webhooks fields. null clears a field so its default applies; for agents it inherits the foreground route, for the provider and model of titles and review it uses the session's own, and for reflection the foreground route. A change to review always asks the user. Provider and model IDs are checked against providers.list. Returns the previous and new effective values, fields still overridden by command-line or environment settings, and provider sign-in status for routes that need it.",
      // skills.set_enabled and integrations.configure change the others, which also know what is there.
      inputSchema: NoesisConfigPatchSchema.omit({ skills: true, integrations: true }),
      outputSchema: ConfigUpdateOutputSchema,
      effect: () => ({ effect: "write", resource: "config:noesis", estimatedCost: 0 }),
      execute: async (patch, context) => {
        const before = port.current();
        // Validate every route the patch changes, including fields it clears; an unchanged route already runs.
        const stored = await readNoesisConfig(before.home);
        if (!stored.ok) throw stored.error;
        const routes = routesAfter(before, patch, session, stored.value.config?.agent ?? {});
        if (!sameRoute(routes.agent, before.agent))
          await validateRoute("agent", routes.agent, context.signal);
        if (!sameRoute(routes.agents, routes.agentsBefore))
          await validateRoute("agents", routes.agents, context.signal);
        if (!sameRoute(routes.titles, routes.titlesBefore))
          await validateRoute("titles", routes.titles, context.signal);
        if (!sameRoute(routes.reflection, routes.reflectionBefore))
          await validateRoute("reflection", routes.reflection, context.signal);
        if (!sameRoute(routes.review, routes.reviewBefore))
          await validateRoute("review", routes.review, context.signal);
        if (patch.server?.listen) await resolveListenAddress(patch.server.listen, false);
        if (patch.webhooks?.listen) await resolveListenAddress(patch.webhooks.listen, true);
        context.signal.throwIfAborted();
        const after = await port.update(patch);
        const overridden = AGENT_KEYS.filter(
          (key) =>
            patch.agent?.[key] !== undefined &&
            (after.sources[key] === "cli" || after.sources[key] === "environment"),
        ).map((key) => ({ key: `agent.${key}`, source: after.sources[key], value: after.agent[key] }));
        const changedProviders = [
          ...new Set(
            [
              patch.agent?.provider !== undefined ? after.agent.provider : undefined,
              patch.agents?.provider !== undefined ? after.agents.provider : undefined,
              typeof patch.titles?.provider === "string" ? patch.titles.provider : undefined,
              typeof patch.reflection?.provider === "string" ? patch.reflection.provider : undefined,
              typeof patch.review?.provider === "string" ? patch.review.provider : undefined,
            ].filter((provider): provider is string => provider !== undefined),
          ),
        ];
        return {
          path: after.configPath,
          previous: effective(before),
          effective: effective(after),
          overridden,
          providers: await Promise.all(
            changedProviders.map(async (provider) => ({
              provider,
              authentication: await authenticationStatus(provider),
            })),
          ),
          appliesWhen: {
            agent: FOREGROUND_ROUTE_TIMING,
            agents: NEXT_TURN,
            context: NEXT_TURN,
            titles: NEXT_SESSION_TITLE,
            reflection: NEXT_LAUNCH,
            review: NEXT_ACTION,
            unattended: NEXT_PLACE,
            server: NEXT_SERVER,
            webhooks: NEXT_SERVER,
          },
        };
      },
    }),
    defineTool({
      name: "providers.list",
      label: "List model providers",
      description:
        "Without a provider, list every model provider with its sign-in status, model count, and default model. With a provider, list its models and supported reasoning levels.",
      inputSchema: z.strictObject({ provider: z.string().min(1).optional() }),
      outputSchema: ProvidersListOutputSchema,
      effect: () => ({ effect: "read", resource: "providers", estimatedCost: 0 }),
      execute: async ({ provider }, context) => {
        const catalog = await routes(context.signal);
        if (provider !== undefined) {
          const models = catalog.filter((route) => route.provider === provider);
          if (models.length === 0) throw new Error(`Unknown provider ${provider}; call providers.list`);
          return {
            provider,
            name: providerName(catalog, provider),
            authentication: await authenticationStatus(provider),
            allowsCustomModelIds: models.some((route) => route.allowsCustomModelIds),
            models: models.map((route) => ({
              model: route.model,
              name: route.name,
              default: route.default,
              thinkingLevels: [...supportedThinkingLevels(route)],
            })),
          };
        }
        const providers = [...new Set(catalog.map((route) => route.provider))];
        return {
          providers: await Promise.all(
            providers.map(async (id) => {
              const models = catalog.filter((route) => route.provider === id);
              return {
                provider: id,
                name: providerName(catalog, id),
                authentication: await authenticationStatus(id),
                models: models.length,
                defaultModel: (models.find((route) => route.default) ?? models[0])?.model ?? null,
              };
            }),
          ),
        };
      },
    }),
    defineTool({
      name: "providers.authenticate",
      label: "Sign in to a model provider",
      description:
        "Open the same sign-in flow as /provider and wait for the user to finish. OAuth opens the browser; API keys use a masked form. Credentials go straight to protected storage and never appear in arguments, results, or chat. Replaces existing credentials on success. Cancellation or failure fails the call.",
      inputSchema: providerTarget,
      outputSchema: ProviderAuthenticationOutputSchema,
      effect: ({ provider }) => ({
        effect: "write",
        resource: `provider:${provider}:credentials`,
        estimatedCost: 0,
      }),
      execute: async ({ provider }, context) => {
        if (!port.interactions) throw new Error("Provider sign-in needs the interactive terminal");
        const catalog = await knownRoutes(provider, undefined, context.signal);
        if (catalog.length > 0 && !catalog.some((route) => route.provider === provider))
          throw new Error(`Unknown provider ${provider}; call providers.list`);
        const name = providerName(catalog, provider);
        const result = await port.interactions.authenticateProvider(
          {
            providerId: provider,
            providerName: name,
            reason: `Noesis asked you to sign in to ${name}. Your credentials go directly to protected storage; the agent never sees them.`,
          },
          context.signal,
          createConditionalObject({ sessionId: context.sessionId })
            .addOptional(context.turnId ? { turnId: context.turnId } : undefined)
            .finish(),
        );
        context.signal.throwIfAborted();
        if (result.action === "cancel") throw new Error(`Sign-in to ${name} was cancelled`);
        if (result.action === "error") throw new Error(result.message);
        await routes(context.signal);
        return { provider, authentication: await authenticationStatus(provider) };
      },
    }),
    defineTool({
      name: "providers.logout",
      label: "Sign out of a model provider",
      description:
        "Remove stored credentials for a model provider. Credentials from environment variables remain in effect.",
      inputSchema: providerTarget,
      outputSchema: ProviderAuthenticationOutputSchema,
      effect: ({ provider }) => ({
        effect: "write",
        resource: `provider:${provider}:credentials`,
        estimatedCost: 0,
      }),
      execute: async ({ provider }) => {
        if (!port.disconnectProvider) throw new Error("Provider sign-out is unavailable here");
        return { provider, authentication: authentication(await port.disconnectProvider(provider)) };
      },
    }),
  ]);
}
