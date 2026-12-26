import type {
  FormField,
  McpRecentError,
  McpMutationIntent,
  McpMutationResult,
  McpServerConfig as ClientMcpServerConfig,
  McpServerDetail as ClientMcpServerDetail,
  McpServerSummary,
} from "@noesis/protocol";
import type { ClientRequestStore, SignInCallbacks } from "@noesis/runtime";
import {
  createMcpHostManager,
  createSecureMcpOAuthCredentialStore,
  createSecureMcpSecretCredentialStore,
  mcpSecretCredentialPath,
  type ScopedMcpServer,
  loadMcpConfig,
  mcpCredentialPath,
  normalizeMcpLocalServerConfig,
  parseMcpSamplingResult,
  removeMcpServer,
  setMcpServerEnabled,
  validateMcpElicitationResult,
  writeMcpServer,
  type LoadedMcpConfig,
  McpServerConfigSchema,
  type McpServerConfig,
  type McpConfigScope,
  type McpElicitRequest,
  type McpElicitResult,
  type McpHostManager,
  type McpServerDetail,
  type McpInvocationContext,
  createMcpConnectionLifecycleFailure,
  type McpOAuthCredential,
  type McpOAuthCredentialStore,
} from "@noesis/mcp";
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
/** The MCP servers one project has: the global ones and, when it is trusted, its own. */
export interface ApplicationMcpIntegration {
  readonly host: McpHostManager;
  readonly start: () => Promise<void>;
  readonly close: () => Promise<void>;
  /** Lets the project's own servers connect from now on. */
  readonly trustWorkspace: () => Promise<void>;
  /** Picks up a change another project made to a global server. */
  readonly refreshGlobalServer: (name: string) => Promise<void>;
  readonly listMcpServers: () => Promise<readonly McpServerSummary[]>;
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
  readonly authenticateMcp: (scope: McpConfigScope, name: string, signal: AbortSignal) => Promise<void>;
  /** Runs the OAuth sign-in a person asked for. */
  readonly signInMcp: (
    server: { readonly scope: McpConfigScope; readonly name: string },
    callbacks: Pick<SignInCallbacks, "signal" | "notify">,
  ) => Promise<void>;
  readonly setSamplingAuthorizer: (authorizer: ApplicationMcpSamplingAuthorizer) => void;
  readonly setLifecycleAuthorizer: (authorizer: ApplicationMcpLifecycleAuthorizer) => void;
}
/** BOUNDARY: MCP sampling is SDK-owned until the authorizer executes and the result parser validates it. */
export type ApplicationMcpSamplingAuthorizer = (input: {
  readonly serverName: string;
  readonly request: unknown;
  readonly signal: AbortSignal;
  readonly invocation: McpInvocationContext;
  readonly execute: () => Promise<unknown>;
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
    readonly effect: "write" | "execute" | "network";
    readonly resource: string;
    readonly request: JsonValue;
    readonly execute: () => Promise<JsonValue>;
  },
) => Promise<JsonValue>;
function hostConfig(config: LoadedMcpConfig, workspaceTrusted: boolean): LoadedMcpConfig {
  if (workspaceTrusted) return config;
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  const servers = new Map(
    Object.entries(config.global.servers).map(([name, serverConfig]) => [
      name,
      Object.freeze({
        name,
        scope: "global" as const,
        sourcePath:
          config.installed.find((entry) => entry.scope === "global" && entry.name === name)?.sourcePath ?? "",
        config: serverConfig,
      }),
    ]),
  );
  return Object.freeze({ ...config, servers });
}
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
  );
  const response: McpElicitResult =
    result.action === "accept"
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
function clientConfig(
  detail: McpServerDetail | undefined,
  config: LoadedMcpConfig["installed"][number]["config"],
): ClientMcpServerConfig {
  void detail;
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
function secretKey(server: ScopedMcpServer): string {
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
export function createApplicationMcpIntegration(input: {
  readonly home: string;
  readonly projectDirectory: string;
  readonly sampling: PiMcpSamplingPort;
  readonly requests: ClientRequestStore;
  readonly workspaceTrusted: boolean;
  /** A global server or its credentials changed here, which other projects also use. */
  readonly onGlobalChange?: (name: string) => void;
  readonly onClose?: () => void;
}): ApplicationMcpIntegration {
  let { workspaceTrusted } = input;
  const secretStore = createSecureMcpSecretCredentialStore(mcpSecretCredentialPath(input.home));
  /** Where the newest sign-in to each server sends the page its user has to see. */
  const signInPages = new Map<string, (url: string) => void>();
  let configPromise = loadMcpConfig(input);
  let eventConfig: LoadedMcpConfig | undefined;
  let host: McpHostManager;
  let samplingAuthorizer: ApplicationMcpSamplingAuthorizer | undefined;
  let lifecycleAuthorizer: ApplicationMcpLifecycleAuthorizer | undefined;
  const authorizeLifecycle = async (input: {
    readonly operation: string;
    readonly operationId?: string;
    readonly connectionIdentity?: string;
    readonly effect: "write" | "execute" | "network";
    readonly resource: string;
    readonly request: JsonValue;
    readonly execute: () => Promise<JsonValue>;
  }): Promise<JsonValue> => {
    if (!lifecycleAuthorizer) throw new Error("MCP lifecycle authority is not available");
    const identity: ApplicationMcpLifecycleIdentity = input.connectionIdentity
      ? { connectionIdentity: input.connectionIdentity }
      : { operationId: input.operationId ?? createId(`mcp-${input.operation}`) };
    return await lifecycleAuthorizer({
      ...identity,
      effect: input.effect,
      resource: input.resource,
      request: input.request,
      execute: input.execute,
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
  const scopedServerKey = (scope: "global" | "project", name: string): string => `${scope}:${name}`;
  const serverIdentity = (server: LoadedMcpConfig["installed"][number]): string =>
    canonicalJson({
      scope: server.scope,
      name: server.name,
      sourcePath: server.sourcePath,
      config: server.config,
    });
  const rememberEventError = (serverName: string, operation: string, message: string): void => {
    const effective = eventConfig?.servers.get(serverName);
    if (!effective) return;
    const key = scopedServerKey(effective.scope, serverName);
    const identity = canonicalJson({
      scope: effective.scope,
      name: effective.name,
      sourcePath: effective.sourcePath,
      config: effective.config,
    });
    const previous = recentErrors.get(key);
    recentErrors.set(key, {
      identity,
      entries: [
        ...(previous?.identity === identity ? previous.entries : []),
        { message: message.slice(0, 2000), occurredAt: new Date().toISOString(), operation },
      ].slice(-20),
    });
  };
  const hostPromise = configPromise.then((config) => {
    const activeConfig = hostConfig(config, workspaceTrusted);
    eventConfig = activeConfig;
    host = createMcpHostManager({
      home: input.home,
      projectDirectory: input.projectDirectory,
      config: activeConfig,
      resolveEnvironment: async (server) => {
        const saved = await secretStore.read(secretKey(server));
        if (saved?.identityDigest === secretIdentity(server)) return { ...process.env, ...saved.values };
        return process.env;
      },
      credentials: authorizeCredentialStore(
        createSecureMcpOAuthCredentialStore(mcpCredentialPath(input.home)),
      ),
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
              execute: async () =>
                await adaptMcpSamplingRequest(input.sampling, request, signal, invocation.route),
            }),
          );
        },
        elicit: async (serverName, request, signal) =>
          await presentElicitation(serverName, request, input.requests, signal),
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
    return host;
  });
  // Configuration starts loading eagerly so the host is ready for the runtime. Observe an early
  // rejection immediately while retaining the original promise for every later consumer.
  void hostPromise.catch(() => undefined);
  const currentHost = async (): Promise<McpHostManager> => await hostPromise;
  const reload = async (only?: string): Promise<void> => {
    configPromise = loadMcpConfig(input);
    const config = await configPromise;
    const activeConfig = hostConfig(config, workspaceTrusted);
    eventConfig = activeConfig;
    for (const [key, history] of recentErrors) {
      const installed = config.installed.find((server) => scopedServerKey(server.scope, server.name) === key);
      if (!installed || history.identity !== serverIdentity(installed)) recentErrors.delete(key);
    }
    await (await currentHost()).reload(activeConfig, only);
  };
  const globalChanged = (scope: McpConfigScope, name: string): void => {
    if (scope === "global") input.onGlobalChange?.(name);
  };
  const listMcpServers: ApplicationMcpIntegration["listMcpServers"] = async () => {
    const [config, manager] = await Promise.all([configPromise, currentHost()]);
    const live = new Map(manager.listServers().map((server) => [server.name, server]));
    return Object.freeze(
      config.installed.map((installed): McpServerSummary => {
        const projectBlocked = installed.scope === "project" && !workspaceTrusted;
        const shadowed = workspaceTrusted && installed.shadowed;
        const summary = shadowed || projectBlocked ? undefined : live.get(installed.name);
        // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
        return Object.freeze(
          createConditionalObject({
            name: installed.name,
            scope: installed.scope,
            sourcePath: installed.sourcePath,
            enabled: !projectBlocked && installed.config.enabled !== false,
            type: installed.config.type,
            status: projectBlocked
              ? "disabled"
              : shadowed
                ? "overridden"
                : (summary?.status ?? (installed.config.enabled === false ? "disabled" : "failed")),
            capabilityCounts: summary?.capabilityCounts ?? {
              tools: 0,
              prompts: 0,
              resources: 0,
              resourceTemplates: 0,
            },
          } as const)
            .addOptional(shadowed ? { shadowed: true } : undefined)
            .add(
              projectBlocked
                ? { lastError: "Project MCP servers require a trusted workspace." }
                : summary?.lastError
                  ? { lastError: summary.lastError }
                  : {},
            )
            .finish(),
        );
      }),
    );
  };
  const inspectMcpServer: ApplicationMcpIntegration["inspectMcpServer"] = async (scope, name) => {
    const [config, manager] = await Promise.all([configPromise, currentHost()]);
    const installed = config.installed.find((entry) => entry.scope === scope && entry.name === name);
    if (!installed) return undefined;
    const projectBlocked = installed.scope === "project" && !workspaceTrusted;
    const shadowed = workspaceTrusted && installed.shadowed;
    const live = projectBlocked || shadowed ? undefined : manager.inspectServer(name);
    const summary = (await listMcpServers()).find((entry) => entry.scope === scope && entry.name === name);
    if (!summary) return undefined;
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    const detail: ClientMcpServerDetail = createConditionalObject({
      ...summary,
      config: clientConfig(live, installed.config),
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
          ...(recentErrors.get(scopedServerKey(scope, name))?.identity === serverIdentity(installed)
            ? (recentErrors.get(scopedServerKey(scope, name))?.entries ?? [])
            : []),
          ...(summary.lastError &&
          !(
            recentErrors.get(scopedServerKey(scope, name))?.identity === serverIdentity(installed)
              ? (recentErrors.get(scopedServerKey(scope, name))?.entries ?? [])
              : []
          ).some((entry) => entry.message === summary.lastError)
            ? [{ message: summary.lastError }]
            : []),
        ]),
      } as const)
      .finish();
    return Object.freeze(detail);
  };
  const usableServer = async (scope: McpConfigScope, name: string) => {
    if (scope === "project" && !workspaceTrusted)
      throw new Error("Project MCP servers require a trusted workspace");
    const effective = hostConfig(await configPromise, workspaceTrusted).servers.get(name);
    if (!effective || effective.scope !== scope)
      throw new Error(`MCP server ${scope}/${name} is shadowed or not installed`);
    return effective;
  };
  /** Signs in through OAuth. `showPage` receives the page to open on the person's machine. */
  const signInWithOAuth = async (
    { scope, name }: { readonly scope: McpConfigScope; readonly name: string },
    signal: AbortSignal,
    showPage: (url: string) => void,
  ): Promise<void> => {
    const manager = await currentHost();
    const { config } = await usableServer(scope, name);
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
          await manager.authenticate(name, { signal });
          return null;
        } finally {
          if (signInPages.get(name) === showPage) signInPages.delete(name);
        }
      },
    });
    globalChanged(scope, name);
  };
  const signInMcp: ApplicationMcpIntegration["signInMcp"] = async (server, { signal, notify }) =>
    await signInWithOAuth(server, signal, (url) => notify({ type: "auth_url", url }));
  const mutateMcp: ApplicationMcpIntegration["mutateMcp"] = async (intent) => {
    const intentOperationId = createId(`mcp-${intent.type}`);
    const manager = await currentHost();
    if (intent.type === "reload") {
      await reload();
      return { message: "Reloaded MCP servers." };
    }
    if (intent.type === "logout" || intent.type === "reconnect") {
      const effective = await usableServer(intent.scope, intent.name);
      if (intent.type === "logout")
        await authorizeLifecycle({
          operation: "logout",
          operationId: intentOperationId,
          effect: "write",
          resource: `server:${intent.scope}:${intent.name}:authentication`,
          request: toJsonValue(intent),
          execute: async () => {
            await secretStore.delete(secretKey(effective));
            await manager.logout(intent.name);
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
            await manager.reconnect(intent.name);
            return null;
          },
        });
      if (intent.type === "logout") globalChanged(intent.scope, intent.name);
      return {
        message: `${intent.type === "logout" ? "Logged out of" : "Reconnected"} ${intent.name}.`,
      };
    }
    if (intent.type === "remove") {
      await authorizeLifecycle({
        operation: "config-remove",
        operationId: intentOperationId,
        effect: "write",
        resource: `config:${intent.scope}:${intent.name}`,
        request: toJsonValue(intent),
        execute: async () => {
          const installed = (await configPromise).installed.find(
            (server) => server.scope === intent.scope && server.name === intent.name,
          );
          if (installed) await secretStore.delete(secretKey(installed));
          await removeMcpServer({ ...input, scope: intent.scope, name: intent.name });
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
            ...input,
            scope: intent.scope,
            name: intent.name,
            enabled: intent.enabled,
          });
          return null;
        },
      });
    } else if (intent.type === "add-local" || intent.type === "edit-local") {
      const existing = (await configPromise).installed.find(
        (entry) => entry.scope === intent.scope && entry.name === intent.name,
      )?.config;
      await authorizeLifecycle({
        operation: "config-write-local",
        operationId: intentOperationId,
        effect: "write",
        resource: `config:${intent.scope}:${intent.name}`,
        request: toJsonValue(intent),
        execute: async () => {
          // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
          await writeMcpServer({
            ...input,
            scope: intent.scope,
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
      const existing = (await configPromise).installed.find(
        (entry) => entry.scope === intent.scope && entry.name === intent.name,
      )?.config;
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
            ...input,
            scope: intent.scope,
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
    globalChanged(intent.scope, intent.name);
    return { message: `${intent.type.replaceAll("-", " ")} ${"name" in intent ? intent.name : "MCP"}.` };
  };
  const configureMcp: ApplicationMcpIntegration["configureMcp"] = async (scope, name, value, signal) => {
    signal.throwIfAborted();
    if (scope === "project" && !workspaceTrusted)
      throw new Error("Project MCP servers require a trusted workspace");
    const config = McpServerConfigSchema.parse(value);
    if (config.type === "remote") validatedRemoteUrl(config.url);
    await authorizeLifecycle({
      operation: "config-write",
      effect: "write",
      resource: `config:${scope}:${name}`,
      request: toJsonValue({ scope, name, config }),
      execute: async () => {
        signal.throwIfAborted();
        await writeMcpServer({ ...input, scope, name, config });
        return null;
      },
    });
    await reload();
    globalChanged(scope, name);
  };
  const authenticateMcp: ApplicationMcpIntegration["authenticateMcp"] = async (scope, name, signal) => {
    signal.throwIfAborted();
    if (scope === "project" && !workspaceTrusted)
      throw new Error("Project MCP servers require a trusted workspace");
    const installed = hostConfig(await configPromise, workspaceTrusted).servers.get(name);
    if (!installed || installed.scope !== scope || installed.config.enabled === false)
      throw new Error(`MCP server ${scope}/${name} is disabled, shadowed, or not installed`);
    const config = installed.config;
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
      const result = await input.requests.ask.elicitForm(
        {
          source: name,
          title: "Authenticate MCP server",
          message: `Enter credentials for ${scope}/${name}. Values are saved in protected credential storage and restored automatically after restart. For HTTP headers, enter the complete value (for example, Bearer followed by the token).`,
          fields: secretNames.map((name) => ({ name, label: name, type: "secret", required: true })),
        },
        signal,
      );
      signal.throwIfAborted();
      if (result.action !== "accept") throw new Error("MCP authentication was cancelled or declined");
      const values = secretNames.map((name) => {
        const value = result.values[name];
        if (typeof value !== "string" || value.length === 0) throw new Error(`Missing credential ${name}`);
        return { name, value };
      });
      // A concurrent edit must never redirect newly entered credentials to another server.
      const current = hostConfig(await configPromise, workspaceTrusted).servers.get(name);
      if (
        !current ||
        serverIdentity({ ...current, shadowed: false }) !== serverIdentity({ ...installed, shadowed: false })
      )
        throw new Error("MCP configuration changed during authentication; inspect and try again");
      await authorizeLifecycle({
        operation: "credential-save",
        effect: "write",
        resource: `server:${scope}:${name}:credentials`,
        request: toJsonValue({ scope, name, references: secretNames }),
        execute: async () => {
          signal.throwIfAborted();
          await secretStore.write(secretKey(installed), {
            identityDigest: secretIdentity(installed),
            values: Object.fromEntries(values.map(({ name, value }) => [name, value])),
          });
          return null;
        },
      });
      globalChanged(scope, name);
    }
    if (config.type === "remote" && config.oauth !== false) {
      // The page request is withdrawn when the sign-in ends, however it ends.
      const finished = new AbortController();
      const pageSignal = AbortSignal.any([signal, finished.signal]);
      try {
        await signInWithOAuth({ scope, name }, signal, (url) => {
          void input.requests.ask.openUrl({ source: name, url }, pageSignal);
        });
      } finally {
        finished.abort();
      }
    } else await mutateMcp({ type: "reconnect", scope, name });
    signal.throwIfAborted();
    if ((await currentHost()).inspectServer(name)?.status !== "connected")
      throw new Error("MCP authentication did not establish a connected server; inspect its status");
  };
  return Object.freeze({
    get host() {
      if (!host) throw new Error("MCP host has not initialized yet");
      return host;
    },
    start: async () => await (await currentHost()).start(),
    close: async () => {
      input.onClose?.();
      await (await currentHost()).close();
    },
    trustWorkspace: async () => {
      if (workspaceTrusted) return;
      workspaceTrusted = true;
      await reload();
    },
    refreshGlobalServer: async (name: string) => await reload(name),
    listMcpServers,
    inspectMcpServer,
    mutateMcp,
    configureMcp,
    authenticateMcp,
    signInMcp,
    readMcpConfiguration: async (scope: McpConfigScope, name: string) =>
      (await configPromise).installed.find((server) => server.scope === scope && server.name === name)
        ?.config,
    setSamplingAuthorizer: (authorizer: ApplicationMcpSamplingAuthorizer) => {
      if (samplingAuthorizer) throw new Error("MCP sampling authority is already configured");
      samplingAuthorizer = authorizer;
    },
    setLifecycleAuthorizer: (authorizer: ApplicationMcpLifecycleAuthorizer) => {
      if (lifecycleAuthorizer) throw new Error("MCP lifecycle authority is already configured");
      lifecycleAuthorizer = authorizer;
    },
  });
}
