import type {
  FormField,
  McpRecentError,
  McpMutationIntent,
  McpMutationResult,
  McpServerConfig as ClientMcpServerConfig,
  McpServerDetail as ClientMcpServerDetail,
  McpServerSummary,
  RequestOrigin,
} from "@noesis/protocol";
import type { ClientRequestStore, SignInCallbacks } from "@noesis/runtime";
import {
  createMcpHostManager,
  createSecureMcpOAuthCredentialStore,
  createSecureMcpSecretCredentialStore,
  mcpSecretCredentialPath,
  type ScopedMcpServer,
  globalMcpConfigPath,
  projectMcpConfigPath,
  readMcpConfig,
  mcpCredentialPath,
  mcpOAuthCredentialKey,
  normalizeMcpLocalServerConfig,
  parseMcpSamplingResult,
  removeMcpServer,
  setMcpServerEnabled,
  validateMcpElicitationResult,
  writeMcpServer,
  McpServerConfigSchema,
  type McpServerConfig,
  type McpConfigScope,
  type McpElicitRequest,
  type McpElicitResult,
  type McpHostConfig,
  type McpServerAccess,
  type McpInvocationContext,
  createMcpConnectionLifecycleFailure,
  type McpOAuthCredential,
  type McpOAuthCredentialStore,
} from "@noesis/mcp";
import type { AgentUsage } from "@noesis/agent-types";
import { adaptMcpSamplingRequest, type PiMcpSamplingPort } from "@noesis/runtime-pi";
import {
  createConditionalObject,
  canonicalJson,
  sha256,
  createId,
  isJsonObject,
  type JsonValue,
  toJsonValue,
} from "@noesis/domain";
import { askForSecrets } from "./secrets.ts";
/** What can be done with MCP servers, in either scope. */
interface McpServerManagement {
  readonly inspectMcpServer: (
    scope: McpConfigScope,
    name: string,
  ) => Promise<ClientMcpServerDetail | undefined>;
  readonly mutateMcp: (intent: McpMutationIntent) => Promise<McpMutationResult>;
  readonly readMcpConfiguration: (
    scope: McpConfigScope,
    name: string,
  ) => Promise<McpServerConfig | undefined>;
  readonly configureMcp: (
    scope: McpConfigScope,
    name: string,
    config: McpServerConfig,
    signal: AbortSignal,
  ) => Promise<void>;
  /** Collects whatever a server still needs from a person, on behalf of the agent. */
  readonly authenticateMcp: (
    scope: McpConfigScope,
    name: string,
    signal: AbortSignal,
    origin: RequestOrigin,
  ) => Promise<void>;
  /** Runs the OAuth sign-in a person asked for. */
  readonly signInMcp: (
    server: { readonly scope: McpConfigScope; readonly name: string },
    callbacks: Pick<SignInCallbacks, "signal" | "notify">,
  ) => Promise<void>;
}
/** The MCP servers one project has: the global ones, shared with every project, and its own. */
export interface ApplicationMcpIntegration extends McpServerManagement {
  readonly host: McpServerAccess;
  readonly start: () => Promise<void>;
  /** Closes the project's own servers. */
  readonly close: () => Promise<void>;
  /** Connects the project's own servers. Changes nothing when their configuration cannot be read. */
  readonly trustWorkspace: () => Promise<void>;
  /** Takes up the servers that integrations brought or took away since they were last read. */
  readonly syncIntegrationServers: () => Promise<void>;
  readonly listMcpServers: () => Promise<readonly McpServerSummary[]>;
  readonly setSamplingAuthorizer: (authorizer: ApplicationMcpSamplingAuthorizer) => void;
  readonly setLifecycleAuthorizer: (authorizer: ApplicationMcpLifecycleAuthorizer) => void;
}
/** The MCP servers of one runtime. A global server is one connection, whichever projects use it. */
export interface ApplicationMcp {
  /** `integrationServers` gives those of the project's own integrations, and none while it is not trusted. */
  readonly openProject: (
    directory: string,
    trusted: boolean,
    integrationServers?: ReadIntegrationServers,
  ) => ApplicationMcpIntegration;
  /** Closes the global servers. */
  readonly close: () => Promise<void>;
}
/** BOUNDARY: MCP sampling is SDK-owned until the authorizer executes and the result parser validates it. */
export type ApplicationMcpSamplingAuthorizer = (input: {
  readonly serverName: string;
  readonly request: unknown;
  readonly signal: AbortSignal;
  readonly invocation: McpInvocationContext;
  readonly execute: (onUsage?: (usage: AgentUsage) => void) => Promise<unknown>;
}) => Promise<unknown>;
type ApplicationMcpLifecycleIdentity =
  | {
      readonly operationId: string;
      readonly connectionIdentity?: never;
    }
  | {
      readonly operationId?: never;
      readonly connectionIdentity: string;
    };
export type ApplicationMcpLifecycleAuthorizer = (
  input: ApplicationMcpLifecycleIdentity & {
    readonly scope: McpConfigScope;
    readonly effect: "write" | "execute" | "network";
    readonly resource: string;
    readonly request: JsonValue;
    readonly execute: () => Promise<JsonValue>;
  },
) => Promise<JsonValue>;
function formFields(
  request: Exclude<
    McpElicitRequest["params"],
    {
      mode: "url";
    }
  >,
): readonly FormField[] {
  const required = new Set(request.requestedSchema.required ?? []);
  return Object.freeze(
    Object.entries(request.requestedSchema.properties).map(([name, property]): FormField => {
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      const common = createConditionalObject({
        name,
        label: property.title ?? name,
      } as const)
        .addOptional(property.description ? { description: property.description } : undefined)
        .addOptional(required.has(name) ? { required: true } : undefined)
        .finish();
      if (property.type === "boolean")
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          createConditionalObject({
            ...common,
            type: "boolean",
          } as const)
            .addOptional(!(property.default === undefined) ? { defaultValue: property.default } : undefined)
            .finish(),
        );
      if (property.type === "number" || property.type === "integer")
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          createConditionalObject({
            ...common,
            type: "number",
          } as const)
            .addOptional(!(property.default === undefined) ? { defaultValue: property.default } : undefined)
            .addOptional(property.type === "integer" ? { integer: true } : undefined)
            .addOptional(!(property.minimum === undefined) ? { minimum: property.minimum } : undefined)
            .addOptional(!(property.maximum === undefined) ? { maximum: property.maximum } : undefined)
            .finish(),
        );
      if (property.type === "array") {
        const choices =
          "enum" in property.items
            ? property.items.enum.map((value) => Object.freeze({ value, label: value }))
            : property.items.anyOf.map((choice) =>
                Object.freeze({ value: choice.const, label: choice.title }),
              );
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          createConditionalObject({
            ...common,
            type: "multiselect",
            choices: Object.freeze(choices),
          } as const)
            .addOptional(
              !(property.default === undefined)
                ? {
                    defaultValue: Object.freeze(property.default),
                  }
                : undefined,
            )
            .addOptional(!(property.minItems === undefined) ? { minItems: property.minItems } : undefined)
            .addOptional(!(property.maxItems === undefined) ? { maxItems: property.maxItems } : undefined)
            .finish(),
        );
      }
      if ("enum" in property) {
        const names = "enumNames" in property ? property.enumNames : undefined;
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          createConditionalObject({
            ...common,
            type: "select",
            choices: Object.freeze(
              property.enum.map((value, index) => Object.freeze({ value, label: names?.[index] ?? value })),
            ),
          } as const)
            .addOptional(!(property.default === undefined) ? { defaultValue: property.default } : undefined)
            .finish(),
        );
      }
      if ("oneOf" in property) {
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          createConditionalObject({
            ...common,
            type: "select",
            choices: Object.freeze(
              property.oneOf.map((choice) => Object.freeze({ value: choice.const, label: choice.title })),
            ),
          } as const)
            .addOptional(!(property.default === undefined) ? { defaultValue: property.default } : undefined)
            .finish(),
        );
      }
      if (property.type !== "string") throw new Error(`Unsupported MCP form field ${name}`);
      const defaultValue =
        "default" in property && typeof property.default === "string" ? property.default : undefined;
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      return Object.freeze(
        createConditionalObject({
          ...common,
          type: "text",
        } as const)
          .addOptional(!(defaultValue === undefined) ? { defaultValue } : undefined)
          .addOptional(!(property.minLength === undefined) ? { minLength: property.minLength } : undefined)
          .addOptional(!(property.maxLength === undefined) ? { maxLength: property.maxLength } : undefined)
          .addOptional(
            property.format === "date" ||
              property.format === "uri" ||
              property.format === "email" ||
              property.format === "date-time"
              ? { format: property.format }
              : undefined,
          )
          .finish(),
      );
    }),
  );
}
async function presentElicitation(
  serverName: string,
  request: McpElicitRequest,
  requests: ClientRequestStore,
  signal: AbortSignal,
  origin: RequestOrigin | undefined,
): Promise<McpElicitResult> {
  if (request.params.mode === "url") {
    const result = await requests.ask.elicitUrl(
      {
        source: serverName,
        title: "Open MCP interaction",
        message: request.params.message,
        url: request.params.url,
        elicitationId: request.params.elicitationId,
      },
      signal,
      origin,
    );
    return { action: result.action };
  }
  const result = await requests.ask.elicitForm(
    {
      source: serverName,
      title: "MCP request",
      message: request.params.message,
      fields: formFields(request.params),
    },
    signal,
    origin,
  );
  // MCP has no answer for a form that nobody can show, so the server is told it was cancelled.
  const response: McpElicitResult =
    result.action === "unavailable"
      ? { action: "cancel" }
      : result.action === "accept"
        ? {
            action: "accept",
            content: Object.fromEntries(
              Object.entries(result.values).map(([name, value]) => [
                name,
                typeof value === "object" ? Array.from(value) : value,
              ]),
            ),
          }
        : { action: result.action };
  return validateMcpElicitationResult(request, response);
}
function clientConfig(config: McpServerConfig): ClientMcpServerConfig {
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  return config.type === "local"
    ? createConditionalObject({
        type: "local",
        command: Object.freeze([config.command, ...(config.args ?? [])]),
      } as const)
        .addOptional(config.cwd ? { cwd: config.cwd } : undefined)
        .addOptional(config.environment ? { environmentReferences: config.environment } : undefined)
        .finish()
    : createConditionalObject({
        type: "remote",
        url: config.url,
        oauth: config.oauth !== false,
      } as const)
        .addOptional(config.headers ? { headers: config.headers } : undefined)
        .finish();
}
function secretKey(server: Pick<ScopedMcpServer, "scope" | "name" | "sourcePath">): string {
  return sha256(canonicalJson({ scope: server.scope, name: server.name, sourcePath: server.sourcePath }));
}
function secretIdentity(server: ScopedMcpServer): string {
  const { enabled: _enabled, description: _description, timeout: _timeout, ...identity } = server.config;
  return sha256(canonicalJson(identity));
}
function validatedRemoteUrl(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:")
    throw new Error("MCP remote server URL must use http:// or https://");
  return url.href;
}
/** The servers that the integrations of one scope bring. */
type ReadIntegrationServers = () => Promise<readonly ScopedMcpServer[]>;
interface McpScopeInput {
  readonly home: string;
  /** Where its stdio servers run, and the root they see outside a session's call. */
  readonly directory: string;
  readonly sampling: PiMcpSamplingPort;
  readonly requests: ClientRequestStore;
  readonly integrationServers?: ReadIntegrationServers;
}
/** Forgets what is kept to sign in to a server: its secrets and, unless `keepOAuth`, its OAuth credentials. */
export async function forgetServerCredentials(
  home: string,
  projectDirectory: string,
  server: Pick<ScopedMcpServer, "scope" | "name" | "sourcePath">,
  keepOAuth: boolean,
): Promise<void> {
  await createSecureMcpSecretCredentialStore(mcpSecretCredentialPath(home)).delete(secretKey(server));
  if (keepOAuth) return;
  await createSecureMcpOAuthCredentialStore(mcpCredentialPath(home)).delete(
    mcpOAuthCredentialKey(server, projectDirectory),
  );
}
/** The configuration, credentials and connections of the servers in one scope. */
function createScopeServers(
  input: McpScopeInput & { readonly scope: McpConfigScope; readonly admitted: boolean },
) {
  const { scope } = input;
  let { admitted } = input;
  const configPath =
    scope === "global" ? globalMcpConfigPath(input.home) : projectMcpConfigPath(input.directory);
  const target = { home: input.home, projectDirectory: input.directory, scope } as const;
  const secretStore = createSecureMcpSecretCredentialStore(mcpSecretCredentialPath(input.home));
  /** Where the newest sign-in to each server sends the page its user has to see. */
  const signInPages = new Map<string, (url: string) => void>();
  const loadConfig = async (): Promise<McpHostConfig> => {
    const { servers } = await readMcpConfig(configPath);
    const brought = (await input.integrationServers?.()) ?? [];
    return Object.freeze({
      servers: new Map([
        ...brought.map((server) => [server.name, server] as const),
        // What the user configured replaces a server of the same name that an integration brings.
        ...Object.entries(servers).map(
          ([name, config]) => [name, Object.freeze({ name, scope, sourcePath: configPath, config })] as const,
        ),
      ]),
    });
  };
  const integrationServers = ({ servers }: McpHostConfig): string =>
    canonicalJson(
      Array.from(servers.values())
        .filter(({ sourcePath }) => sourcePath !== configPath)
        .map(({ name, sourcePath, config }) => ({ name, sourcePath, config })),
    );
  /** Servers a project wants but that are not admitted yet stay out of the host. */
  const admittedConfig = (config: McpHostConfig): McpHostConfig =>
    admitted ? config : Object.freeze({ servers: new Map() });
  let installed: McpHostConfig = Object.freeze({ servers: new Map() });
  let samplingAuthorizer: ApplicationMcpSamplingAuthorizer | undefined;
  let lifecycleAuthorizer: ApplicationMcpLifecycleAuthorizer | undefined;
  const authorizeLifecycle = async (request: {
    readonly operation: string;
    readonly operationId?: string;
    readonly connectionIdentity?: string;
    readonly effect: "write" | "execute" | "network";
    readonly resource: string;
    readonly request: JsonValue;
    readonly execute: () => Promise<JsonValue>;
  }): Promise<JsonValue> => {
    if (!lifecycleAuthorizer) throw new Error("MCP lifecycle authority is not available");
    const identity: ApplicationMcpLifecycleIdentity = request.connectionIdentity
      ? { connectionIdentity: request.connectionIdentity }
      : { operationId: request.operationId ?? createId(`mcp-${request.operation}`) };
    return await lifecycleAuthorizer({
      ...identity,
      scope,
      effect: request.effect,
      resource: request.resource,
      request: request.request,
      execute: request.execute,
    });
  };
  const authorizeCredentialStore = (store: McpOAuthCredentialStore): McpOAuthCredentialStore => {
    const mutate = async (operation: string, key: string, execute: () => Promise<void>): Promise<void> => {
      await authorizeLifecycle({
        operation: `credential-${operation}`,
        effect: "write",
        resource: `credentials:${key}`,
        request: toJsonValue({ operation, key }),
        execute: async () => {
          await execute();
          return null;
        },
      });
    };
    return Object.freeze({
      read: store.read,
      write: async (key: string, credential: McpOAuthCredential) =>
        await mutate("write", key, async () => await store.write(key, credential)),
      update: async (key: string, update: (current: McpOAuthCredential | undefined) => McpOAuthCredential) =>
        await mutate("update", key, async () => await store.update(key, update)),
      delete: async (key: string) => await mutate("delete", key, async () => await store.delete(key)),
      deleteIf: async (key: string, predicate: (current: McpOAuthCredential | undefined) => boolean) =>
        await mutate("delete-if", key, async () => await store.deleteIf(key, predicate)),
    });
  };
  const recentErrors = new Map<
    string,
    {
      readonly identity: string;
      readonly entries: readonly McpRecentError[];
    }
  >();
  const serverIdentity = (server: ScopedMcpServer): string =>
    canonicalJson({
      scope: server.scope,
      name: server.name,
      sourcePath: server.sourcePath,
      config: server.config,
    });
  const rememberEventError = (serverName: string, operation: string, message: string): void => {
    const server = installed.servers.get(serverName);
    if (!server) return;
    const identity = serverIdentity(server);
    const previous = recentErrors.get(serverName);
    recentErrors.set(serverName, {
      identity,
      entries: [
        ...(previous?.identity === identity ? previous.entries : []),
        { message: message.slice(0, 2000), occurredAt: new Date().toISOString(), operation },
      ].slice(-20),
    });
  };
  const host = createMcpHostManager({
    home: input.home,
    projectDirectory: input.directory,
    config: installed,
    resolveEnvironment: async (server) => {
      const saved = await secretStore.read(secretKey(server));
      if (saved?.identityDigest === secretIdentity(server)) return { ...process.env, ...saved.values };
      return process.env;
    },
    credentials: authorizeCredentialStore(createSecureMcpOAuthCredentialStore(mcpCredentialPath(input.home))),
    handlers: {
      connect: async ({ connectionIdentity, serverName, scope, transport, execute }) => {
        let effectFailed = false;
        let effectFailure: unknown;
        try {
          await authorizeLifecycle({
            operation: "connect",
            connectionIdentity,
            effect: transport === "stdio" ? "execute" : "network",
            resource: `server:${scope}:${serverName}:connection`,
            request: toJsonValue({ connectionIdentity, serverName, scope }),
            execute: async () => {
              try {
                await execute();
              } catch (error) {
                effectFailed = true;
                effectFailure = error;
                throw error;
              }
              return null;
            },
          });
        } catch (error) {
          if (effectFailed) throw effectFailure;
          throw createMcpConnectionLifecycleFailure(
            error instanceof Error ? error.message : String(error),
            false,
          );
        }
      },
      sample: async (serverName, request, signal, invocation) => {
        if (!invocation)
          throw new Error("MCP sampling is allowed only during an admitted foreground invocation");
        if (!samplingAuthorizer) throw new Error("MCP sampling authority is not available");
        return parseMcpSamplingResult(
          await samplingAuthorizer({
            serverName,
            request,
            signal,
            invocation,
            execute: async (onUsage) =>
              await adaptMcpSamplingRequest(input.sampling, request, signal, invocation.route, onUsage),
          }),
        );
      },
      elicit: async (serverName, request, signal, invocation) =>
        await presentElicitation(
          serverName,
          request,
          input.requests,
          signal,
          invocation &&
            (invocation.origin ??
              createConditionalObject({ sessionId: invocation.sessionId })
                .addOptional(invocation.turnId === undefined ? undefined : { turnId: invocation.turnId })
                .finish()),
        ),
      onOAuthRedirect: async ({ serverName, authorizationUrl }) => {
        signInPages.get(serverName)?.(authorizationUrl.href);
      },
      onEvent: (event) => {
        if (isJsonObject(event.payload)) {
          const error = event.payload["error"];
          const level = event.payload["level"];
          if (typeof error === "string") rememberEventError(event.serverName, event.type, error);
          else if (
            event.type === "log" &&
            typeof level === "string" &&
            ["error", "critical", "alert", "emergency"].includes(level)
          ) {
            rememberEventError(event.serverName, `log:${level}`, JSON.stringify(event.payload));
          }
        }
        if (event.type !== "elicitation_complete") return;
        const elicitationId =
          isJsonObject(event.payload) && "elicitationId" in event.payload
            ? event.payload["elicitationId"]
            : undefined;
        if (typeof elicitationId === "string") input.requests.completeUrl(event.serverName, elicitationId);
      },
    },
  });
  let started: Promise<void> | undefined;
  let applied: Promise<void> = Promise.resolve();
  /** Applies one configuration at a time. A server whose definition did not change stays connected. */
  const apply = async (load: () => Promise<McpHostConfig>): Promise<void> => {
    const applying = applied.then(async () => {
      installed = await load();
      for (const [name, history] of recentErrors) {
        const server = installed.servers.get(name);
        if (!server || history.identity !== serverIdentity(server)) recentErrors.delete(name);
      }
      await host.reload(admittedConfig(installed));
    });
    applied = applying.catch(() => undefined);
    await applying;
  };
  const reload = async (): Promise<void> => await apply(loadConfig);
  /** Reads the configuration and connects on first use. A configuration that cannot be read is read again next time. */
  const start = async (): Promise<void> => {
    started ??= reload().catch((cause: unknown) => {
      started = undefined;
      throw cause;
    });
    await started;
  };
  const syncIntegrationServers = async (): Promise<void> => {
    await start();
    if (integrationServers(await loadConfig()) !== integrationServers(installed)) await reload();
  };
  const list = async (shadowed: (name: string) => boolean): Promise<readonly McpServerSummary[]> => {
    await start();
    const live = new Map(host.listServers().map((server) => [server.name, server]));
    return Array.from(installed.servers.values(), ({ name, sourcePath, config }): McpServerSummary => {
      const isShadowed = shadowed(name);
      const summary = isShadowed || !admitted ? undefined : live.get(name);
      // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
      return Object.freeze(
        createConditionalObject({
          name,
          scope,
          sourcePath,
          enabled: admitted && config.enabled !== false,
          type: config.type,
          status: !admitted
            ? "disabled"
            : isShadowed
              ? "overridden"
              : (summary?.status ?? (config.enabled === false ? "disabled" : "failed")),
          capabilityCounts: summary?.capabilityCounts ?? {
            tools: 0,
            prompts: 0,
            resources: 0,
            resourceTemplates: 0,
          },
        } as const)
          .addOptional(isShadowed ? { shadowed: true } : undefined)
          .add(
            !admitted
              ? { lastError: "Project MCP servers require a trusted workspace." }
              : summary?.lastError
                ? { lastError: summary.lastError }
                : {},
          )
          .finish(),
      );
    });
  };
  const inspect = async (name: string, shadowed: boolean): Promise<ClientMcpServerDetail | undefined> => {
    const summary = (await list(() => shadowed)).find((entry) => entry.name === name);
    const server = installed.servers.get(name);
    if (!summary || !server) return undefined;
    const live = !admitted || shadowed ? undefined : host.inspectServer(name);
    const history = recentErrors.get(name);
    const errors = history?.identity === serverIdentity(server) ? history.entries : [];
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    const detail: ClientMcpServerDetail = createConditionalObject({
      ...summary,
      config: clientConfig(server.config),
    } as const)
      .addOptional(live?.instructions ? { instructions: live.instructions } : undefined)
      .add({
        negotiatedCapabilities: Object.freeze(Object.keys(live?.negotiatedCapabilities ?? {}).sort()),
        tools: Object.freeze(
          (live?.tools ?? []).map((tool) =>
            createConditionalObject({
              name: tool.name,
            } as const)
              .addOptional(tool.description ? { description: tool.description } : undefined)
              .add({
                inputSchema: tool.inputSchema,
              } as const)
              .addOptional(tool.outputSchema ? { outputSchema: tool.outputSchema } : undefined)
              .finish(),
          ),
        ),
        prompts: Object.freeze(
          (live?.prompts ?? []).map((prompt) =>
            createConditionalObject({
              name: prompt.name,
            } as const)
              .addOptional(prompt.description ? { description: prompt.description } : undefined)
              .addOptional(
                prompt.arguments
                  ? {
                      arguments: Object.freeze(
                        prompt.arguments.map((argument) =>
                          createConditionalObject({
                            name: argument.name,
                          } as const)
                            .addOptional(
                              argument.description ? { description: argument.description } : undefined,
                            )
                            .addOptional(
                              !(argument.required === undefined)
                                ? { required: argument.required }
                                : undefined,
                            )
                            .finish(),
                        ),
                      ),
                    }
                  : undefined,
              )
              .finish(),
          ),
        ),
        resources: Object.freeze(
          (live?.resources ?? []).map((resource) =>
            createConditionalObject({
              uri: resource.uri,
              name: resource.name,
            } as const)
              .addOptional(resource.description ? { description: resource.description } : undefined)
              .addOptional(resource.mimeType ? { mimeType: resource.mimeType } : undefined)
              .finish(),
          ),
        ),
        resourceTemplates: Object.freeze(
          (live?.resourceTemplates ?? []).map((template) =>
            createConditionalObject({
              uriTemplate: template.uriTemplate,
              name: template.name,
            } as const)
              .addOptional(template.description ? { description: template.description } : undefined)
              .addOptional(template.mimeType ? { mimeType: template.mimeType } : undefined)
              .finish(),
          ),
        ),
        recentErrors: Object.freeze([
          ...(live?.diagnostics ?? []).map((diagnostic) => ({
            message: diagnostic.message,
            operation: diagnostic.toolName ? `${diagnostic.code}:${diagnostic.toolName}` : diagnostic.code,
          })),
          ...errors,
          ...(summary.lastError && !errors.some((entry) => entry.message === summary.lastError)
            ? [{ message: summary.lastError }]
            : []),
        ]),
      } as const)
      .finish();
    return Object.freeze(detail);
  };
  const requireAdmitted = (): void => {
    if (!admitted) throw new Error("Project MCP servers require a trusted workspace");
  };
  const usableServer = async (name: string): Promise<ScopedMcpServer> => {
    await start();
    requireAdmitted();
    const server = installed.servers.get(name);
    if (!server) throw new Error(`MCP server ${scope}/${name} is not installed`);
    return server;
  };
  /** Signs in through OAuth. `showPage` receives the page to open on the person's machine. */
  const signInWithOAuth = async (
    name: string,
    signal: AbortSignal,
    showPage: (url: string) => void,
  ): Promise<void> => {
    const { config } = await usableServer(name);
    if (config.type !== "remote" || config.oauth === false)
      throw new Error(`MCP server ${name} does not use OAuth`);
    signal.throwIfAborted();
    await authorizeLifecycle({
      operation: "authenticate",
      operationId: createId("mcp-authenticate"),
      effect: "network",
      resource: `server:${scope}:${name}:authentication`,
      request: toJsonValue({ type: "authenticate", scope, name }),
      execute: async () => {
        signInPages.set(name, showPage);
        try {
          await host.authenticate(name, { signal });
          return null;
        } finally {
          if (signInPages.get(name) === showPage) signInPages.delete(name);
        }
      },
    });
  };
  const mutate = async (
    intent: Exclude<McpMutationIntent, { readonly type: "reload" }>,
  ): Promise<McpMutationResult> => {
    const intentOperationId = createId(`mcp-${intent.type}`);
    await start();
    if (intent.type === "logout" || intent.type === "reconnect") {
      const effective = await usableServer(intent.name);
      if (intent.type === "logout")
        await authorizeLifecycle({
          operation: "logout",
          operationId: intentOperationId,
          effect: "write",
          resource: `server:${intent.scope}:${intent.name}:authentication`,
          request: toJsonValue(intent),
          execute: async () => {
            await secretStore.delete(secretKey(effective));
            await host.logout(intent.name);
            return null;
          },
        });
      else
        await authorizeLifecycle({
          operation: "reconnect",
          operationId: intentOperationId,
          effect: effective.config.type === "local" ? "execute" : "network",
          resource: `server:${intent.scope}:${intent.name}:connection`,
          request: toJsonValue(intent),
          execute: async () => {
            await host.reconnect(intent.name);
            return null;
          },
        });
      return {
        message: `${intent.type === "logout" ? "Logged out of" : "Reconnected"} ${intent.name}.`,
      };
    }
    const existing = installed.servers.get(intent.name);
    if (
      (intent.type === "remove" || intent.type === "set-enabled") &&
      existing &&
      existing.sourcePath !== configPath
    )
      throw new Error(
        `The MCP server ${intent.name} comes from ${existing.sourcePath}. Turn off or remove that integration instead, in /integrations or with integrations.configure or integrations.remove, or configure a server named ${intent.name} to use instead.`,
      );
    if (intent.type === "remove") {
      await authorizeLifecycle({
        operation: "config-remove",
        operationId: intentOperationId,
        effect: "write",
        resource: `config:${intent.scope}:${intent.name}`,
        request: toJsonValue(intent),
        execute: async () => {
          const server = installed.servers.get(intent.name);
          if (server) await secretStore.delete(secretKey(server));
          await removeMcpServer({ ...target, name: intent.name });
          return null;
        },
      });
    } else if (intent.type === "set-enabled") {
      await authorizeLifecycle({
        operation: "config-set-enabled",
        operationId: intentOperationId,
        effect: "write",
        resource: `config:${intent.scope}:${intent.name}`,
        request: toJsonValue(intent),
        execute: async () => {
          await setMcpServerEnabled({
            ...target,
            name: intent.name,
            enabled: intent.enabled,
          });
          return null;
        },
      });
    } else if (intent.type === "add-local" || intent.type === "edit-local") {
      const existing = installed.servers.get(intent.name)?.config;
      await authorizeLifecycle({
        operation: "config-write-local",
        operationId: intentOperationId,
        effect: "write",
        resource: `config:${intent.scope}:${intent.name}`,
        request: toJsonValue(intent),
        execute: async () => {
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          await writeMcpServer({
            ...target,
            name: intent.name,
            config: normalizeMcpLocalServerConfig(
              createConditionalObject({} as const)
                .addOptional(
                  intent.type === "edit-local" && existing?.type === "local" ? existing : undefined,
                )
                .add({
                  type: "local",
                  command:
                    intent.command[0] ??
                    (() => {
                      throw new Error("MCP command cannot be empty");
                    })(),
                  args: intent.command.slice(1),
                } as const)
                .finish(),
            ),
          });
          return null;
        },
      });
    } else if (intent.type === "add-remote" || intent.type === "edit-remote") {
      const url = validatedRemoteUrl(intent.url);
      const existing = installed.servers.get(intent.name)?.config;
      const oauth =
        intent.oauth &&
        intent.type === "edit-remote" &&
        existing?.type === "remote" &&
        typeof existing.oauth === "object"
          ? existing.oauth
          : intent.oauth;
      await authorizeLifecycle({
        operation: "config-write-remote",
        operationId: intentOperationId,
        effect: "write",
        resource: `config:${intent.scope}:${intent.name}`,
        request: toJsonValue(intent),
        execute: async () => {
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          await writeMcpServer({
            ...target,
            name: intent.name,
            config: createConditionalObject({} as const)
              .addOptional(
                intent.type === "edit-remote" && existing?.type === "remote" ? existing : undefined,
              )
              .add({
                type: "remote",
                url,
                oauth,
              } as const)
              .finish(),
          });
          return null;
        },
      });
    } else throw new Error(`Unsupported MCP mutation ${intent.type}`);
    await reload();
    return { message: `${intent.type.replaceAll("-", " ")} ${"name" in intent ? intent.name : "MCP"}.` };
  };
  const configure = async (name: string, value: McpServerConfig, signal: AbortSignal): Promise<void> => {
    signal.throwIfAborted();
    await start();
    requireAdmitted();
    const config = McpServerConfigSchema.parse(value);
    if (config.type === "remote") validatedRemoteUrl(config.url);
    await authorizeLifecycle({
      operation: "config-write",
      effect: "write",
      resource: `config:${scope}:${name}`,
      request: toJsonValue({ scope, name, config }),
      execute: async () => {
        signal.throwIfAborted();
        await writeMcpServer({ ...target, name, config });
        return null;
      },
    });
    await reload();
  };
  const authenticate = async (name: string, signal: AbortSignal, origin: RequestOrigin): Promise<void> => {
    signal.throwIfAborted();
    const server = await usableServer(name);
    const { config } = server;
    if (config.enabled === false) throw new Error(`MCP server ${scope}/${name} is disabled`);
    const references = config.type === "local" ? config.environment : config.headers;
    const secretNames = [
      ...new Set([
        ...Object.values(references ?? {}),
        ...(config.type === "remote" &&
        typeof config.oauth === "object" &&
        config.oauth.clientSecretEnvironment
          ? [config.oauth.clientSecretEnvironment]
          : []),
      ]),
    ];
    if (secretNames.length > 0) {
      const answer = await askForSecrets(
        input.requests.ask.elicitForm,
        {
          source: name,
          title: "Authenticate MCP server",
          message: `Enter credentials for ${scope}/${name}. Values are saved in protected credential storage and restored automatically after restart. For HTTP headers, enter the complete value (for example, Bearer followed by the token).`,
          secrets: secretNames.map((name) => ({ name, label: name })),
        },
        signal,
        origin,
      );
      signal.throwIfAborted();
      if (answer.status === "unavailable")
        throw new Error(`MCP authentication needs a client: ${answer.message}`);
      if (answer.status === "cancelled") throw new Error("MCP authentication was cancelled or declined");
      const values = Object.entries(answer.values).map(([name, value]) => ({ name, value }));
      // A concurrent edit must never redirect newly entered credentials to another server.
      const current = installed.servers.get(name);
      if (!current || serverIdentity(current) !== serverIdentity(server))
        throw new Error("MCP configuration changed during authentication; inspect and try again");
      await authorizeLifecycle({
        operation: "credential-save",
        effect: "write",
        resource: `server:${scope}:${name}:credentials`,
        request: toJsonValue({ scope, name, references: secretNames }),
        execute: async () => {
          signal.throwIfAborted();
          await secretStore.write(secretKey(server), {
            identityDigest: secretIdentity(server),
            values: Object.fromEntries(values.map(({ name, value }) => [name, value])),
          });
          return null;
        },
      });
    }
    if (config.type === "remote" && config.oauth !== false) {
      // The page request is withdrawn when the sign-in ends, however it ends.
      const finished = new AbortController();
      const pageSignal = AbortSignal.any([signal, finished.signal]);
      try {
        await signInWithOAuth(name, signal, (url) => {
          void input.requests.ask.openUrl({ source: name, url }, pageSignal, origin);
        });
      } finally {
        finished.abort();
      }
    } else await mutate({ type: "reconnect", scope, name });
    signal.throwIfAborted();
    if (host.inspectServer(name)?.status !== "connected")
      throw new Error("MCP authentication did not establish a connected server; inspect its status");
  };
  return Object.freeze({
    host,
    start,
    close: host.close,
    /** Connects servers that were only listed so far, once their configuration is known to be readable. */
    admit: async (): Promise<void> => {
      if (admitted) return;
      await apply(async () => {
        const config = await loadConfig();
        admitted = true;
        return config;
      });
    },
    /** Whether a connected server of this scope hides a global one with the same name. */
    serves: (name: string): boolean => admitted && installed.servers.has(name),
    reload,
    syncIntegrationServers,
    list,
    inspect,
    mutate,
    configure,
    authenticate,
    signIn: signInWithOAuth,
    readConfiguration: async (name: string): Promise<McpServerConfig | undefined> => {
      await start();
      return installed.servers.get(name)?.config;
    },
    setSamplingAuthorizer: (authorizer: ApplicationMcpSamplingAuthorizer): void => {
      samplingAuthorizer = authorizer;
    },
    setLifecycleAuthorizer: (authorizer: ApplicationMcpLifecycleAuthorizer): void => {
      lifecycleAuthorizer = authorizer;
    },
  });
}
type ScopeServers = ReturnType<typeof createScopeServers>;
/** The servers a project can call: its own, and the global ones it does not shadow. */
function projectServerAccess(
  globalHost: McpServerAccess,
  projectHost: McpServerAccess,
  shadows: (name: string) => boolean,
): McpServerAccess {
  const hostOf = (name: string): McpServerAccess => (shadows(name) ? projectHost : globalHost);
  const listTools: McpServerAccess["listTools"] = (serverName) =>
    serverName === undefined
      ? Object.freeze([
          ...globalHost.listTools().filter((tool) => !shadows(tool.serverName)),
          ...projectHost.listTools(),
        ])
      : hostOf(serverName).listTools(serverName);
  const hostOfTool = (canonicalName: string): McpServerAccess => {
    const tool = listTools().find((candidate) => candidate.canonicalName === canonicalName);
    if (!tool) throw new Error(`Unknown MCP tool ${JSON.stringify(canonicalName)}`);
    return hostOf(tool.serverName);
  };
  return Object.freeze<McpServerAccess>({
    listServers: () =>
      Object.freeze([
        ...globalHost.listServers().filter((server) => !shadows(server.name)),
        ...projectHost.listServers(),
      ]),
    inspectServer: (name) => hostOf(name).inspectServer(name),
    refreshDiscovery: async (signal) => {
      await Promise.all([globalHost.refreshDiscovery(signal), projectHost.refreshDiscovery(signal)]);
    },
    listTools,
    callTool: async (name, ...rest) => await hostOfTool(name).callTool(name, ...rest),
    startToolTask: async (name, ...rest) => await hostOfTool(name).startToolTask(name, ...rest),
    getPrompt: async (server, ...rest) => await hostOf(server).getPrompt(server, ...rest),
    readResource: async (server, ...rest) => await hostOf(server).readResource(server, ...rest),
    complete: async (server, ...rest) => await hostOf(server).complete(server, ...rest),
    subscribeResource: async (server, ...rest) => await hostOf(server).subscribeResource(server, ...rest),
    unsubscribeResource: async (server, ...rest) => await hostOf(server).unsubscribeResource(server, ...rest),
    setLoggingLevel: async (server, ...rest) => await hostOf(server).setLoggingLevel(server, ...rest),
    listTasks: async (server, ...rest) => await hostOf(server).listTasks(server, ...rest),
    getTask: async (server, ...rest) => await hostOf(server).getTask(server, ...rest),
    getTaskResult: async (server, ...rest) => await hostOf(server).getTaskResult(server, ...rest),
    cancelTask: async (server, ...rest) => await hostOf(server).cancelTask(server, ...rest),
  });
}
function createProjectMcp(
  global: ScopeServers,
  input: McpScopeInput,
  trusted: boolean,
): ApplicationMcpIntegration {
  const project = createScopeServers({
    ...input,
    scope: "project",
    admitted: trusted,
  });
  /** A name this project gives to a server of its own cannot be used for the global one here. */
  const usable = (scope: McpConfigScope, name: string): ScopeServers => {
    if (scope === "project") return project;
    if (project.serves(name)) throw new Error(`MCP server global/${name} is shadowed by this project's own`);
    return global;
  };
  const scoped = (scope: McpConfigScope): ScopeServers => (scope === "global" ? global : project);
  return Object.freeze<ApplicationMcpIntegration>({
    host: projectServerAccess(global.host, project.host, project.serves),
    start: async () => {
      await Promise.all([global.start(), project.start()]);
    },
    close: project.close,
    trustWorkspace: project.admit,
    syncIntegrationServers: async () => {
      await Promise.all([global.syncIntegrationServers(), project.syncIntegrationServers()]);
    },
    listMcpServers: async () =>
      Object.freeze([...(await global.list(project.serves)), ...(await project.list(() => false))]),
    inspectMcpServer: async (scope, name) =>
      await scoped(scope).inspect(name, scope === "global" && project.serves(name)),
    mutateMcp: async (intent) => {
      if (intent.type === "reload") {
        await Promise.all([global.reload(), project.reload()]);
        return { message: "Reloaded MCP servers." };
      }
      const servers =
        intent.type === "logout" || intent.type === "reconnect"
          ? usable(intent.scope, intent.name)
          : scoped(intent.scope);
      return await servers.mutate(intent);
    },
    configureMcp: async (scope, name, config, signal) => await scoped(scope).configure(name, config, signal),
    authenticateMcp: async (scope, name, signal, origin) =>
      await usable(scope, name).authenticate(name, signal, origin),
    signInMcp: async ({ scope, name }, { signal, notify }) =>
      await usable(scope, name).signIn(name, signal, (url) => notify({ type: "auth_url", url })),
    readMcpConfiguration: async (scope, name) => await scoped(scope).readConfiguration(name),
    // Authority over the global servers is the same whichever project brings it.
    setSamplingAuthorizer: (authorizer) => {
      global.setSamplingAuthorizer(authorizer);
      project.setSamplingAuthorizer(authorizer);
    },
    setLifecycleAuthorizer: (authorizer) => {
      global.setLifecycleAuthorizer(authorizer);
      project.setLifecycleAuthorizer(authorizer);
    },
  });
}
export function createApplicationMcp(input: McpScopeInput): ApplicationMcp {
  const { integrationServers: _global, ...shared } = input;
  const global = createScopeServers({ ...input, scope: "global", admitted: true });
  return Object.freeze({
    openProject: (directory: string, trusted: boolean, integrationServers?: ReadIntegrationServers) =>
      createProjectMcp(
        global,
        { ...shared, directory, ...(integrationServers && { integrationServers }) },
        trusted,
      ),
    close: global.close,
  });
}
