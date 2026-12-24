import {
  createConditionalObject,
  isJsonObject,
  type JsonObject,
  type JsonValue,
  JsonValueSchema,
} from "@noesis/domain";
import { createSecureCredentialStore, type SealOutcome } from "@noesis/credentials";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import {
  type AuthInteraction,
  type ProviderAuthInteraction,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Models,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { createOAuthRecoveringModels } from "./auth-recovery.ts";
import {
  createConfiguredModelsProjection,
  createNoesisPiModelCatalog,
  type PiModelCatalog,
} from "./model-catalog.ts";
import { createNoesisPiModelsStore } from "./models-store.ts";
import { isNoesisProviderId } from "./provider-ids.ts";
const isRecord = (value: JsonValue | undefined): value is JsonObject => isJsonObject(value);
function isCredential(value: JsonValue): boolean {
  if (!isRecord(value)) return false;
  if (value["type"] === "api_key") {
    if (value["key"] !== undefined && typeof value["key"] !== "string") return false;
    const env = value["env"];
    return (
      env === undefined || (isRecord(env) && Object.values(env).every((entry) => typeof entry === "string"))
    );
  }
  return (
    value["type"] === "oauth" &&
    typeof value["access"] === "string" &&
    typeof value["refresh"] === "string" &&
    typeof value["expires"] === "number" &&
    Number.isFinite(value["expires"])
  );
}
/** BOUNDARY: `auth.json`, one Pi credential for each provider. */
const PiCredentialFileSchema = z.record(z.string(), JsonValueSchema).transform((parsed, context) => {
  const credentials: Record<string, Credential> = {};
  for (const [provider, value] of Object.entries(parsed)) {
    if (!isCredential(value)) {
      context.addIssue({ code: "custom", message: `invalid typed credential for provider ${provider}` });
      return z.NEVER;
    }
    // SAFETY: isCredential has validated the complete Pi credential discriminated union.
    credentials[provider] = value as Credential;
  }
  return credentials;
});
export const piAuthPath = (home: string): string => join(home, "auth.json");
export interface SecurePiCredentialStore {
  readonly path: string;
  readonly read: (providerId: string) => Promise<Credential | undefined>;
  readonly modify: (
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
  ) => Promise<Credential | undefined>;
  readonly delete: (providerId: string) => Promise<void>;
  readonly list: () => Promise<readonly CredentialInfo[]>;
  readonly seal: () => Promise<SealOutcome>;
  readonly unseal: () => Promise<boolean>;
}
/** Pi's credentials in the home's sealed `auth.json`, through the store that every credential file uses. */
export function createSecurePiCredentialStore(path: string): SecurePiCredentialStore {
  const store = createSecureCredentialStore(path, PiCredentialFileSchema);
  const list = async (): Promise<readonly CredentialInfo[]> => {
    const providers = await store.keys();
    const found = await Promise.all(
      providers.map(async (providerId) => {
        const credential = await store.read(providerId);
        return credential ? [Object.freeze({ providerId, type: credential.type })] : [];
      }),
    );
    return Object.freeze(found.flat());
  };
  return Object.freeze({
    path,
    read: store.read,
    modify: store.modify,
    delete: store.delete,
    list,
    seal: store.seal,
    unseal: store.unseal,
  });
}
export interface PiAuthStatus {
  readonly provider: string;
  readonly configured: boolean;
  readonly source: "oauth" | "stored-api-key" | "environment" | "none";
  readonly expired?: boolean;
}
export type NoesisAuthPrompt = {
  readonly signal?: AbortSignal;
} & (
  | {
      readonly type: "text";
      readonly message: string;
      readonly placeholder?: string;
    }
  | {
      readonly type: "secret";
      readonly message: string;
      readonly placeholder?: string;
    }
  | {
      readonly type: "select";
      readonly message: string;
      readonly options: readonly {
        readonly id: string;
        readonly label: string;
        readonly description?: string;
      }[];
    }
  | {
      readonly type: "manual_code";
      readonly message: string;
      readonly placeholder?: string;
    }
);
export type NoesisAuthEvent =
  | {
      readonly type: "info";
      readonly message: string;
      readonly links?: readonly {
        readonly url: string;
        readonly label?: string;
      }[];
    }
  | {
      readonly type: "auth_url";
      readonly url: string;
      readonly instructions?: string;
    }
  | {
      readonly type: "device_code";
      readonly userCode: string;
      readonly verificationUri: string;
      readonly intervalSeconds?: number;
      readonly expiresInSeconds?: number;
    }
  | {
      readonly type: "progress";
      readonly message: string;
    };
export interface NoesisAuthLoginCallbacks {
  readonly signal?: AbortSignal;
  prompt(prompt: NoesisAuthPrompt): Promise<string>;
  notify(event: NoesisAuthEvent): void;
}
export interface PiAuthManager {
  readonly login: (providerId: string, callbacks: NoesisAuthLoginCallbacks) => Promise<PiAuthStatus>;
  readonly status: (providerId: string) => Promise<PiAuthStatus>;
  readonly logout: (providerId: string) => Promise<void>;
}
export type PiAuthOperations = PiAuthManager;
const NEVER_ABORTED_SIGNAL = new AbortController().signal;

export function createPiAuthManager(models: Models, credentials: CredentialStore): PiAuthManager {
  const login = async (providerId: string, callbacks: NoesisAuthLoginCallbacks): Promise<PiAuthStatus> => {
    if (!isNoesisProviderId(providerId)) throw new Error(`Unknown Pi provider ${providerId}`);
    const provider = models.getProvider(providerId);
    if (!provider) throw new Error(`Unknown Pi provider ${providerId}`);
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    const piCallbacks: ProviderAuthInteraction = createConditionalObject({
      signal: callbacks.signal ?? NEVER_ABORTED_SIGNAL,
    } as const)
      .add({
        prompt: async (prompt: Parameters<AuthInteraction["prompt"]>[0]) => await callbacks.prompt(prompt),
        notify: (event: Parameters<AuthInteraction["notify"]>[0]) => callbacks.notify(event),
      } as const)
      .finish();
    const prefersOAuth = providerId === "openai-codex" || providerId === "anthropic";
    const credential = prefersOAuth
      ? provider.auth.oauth
        ? await provider.auth.oauth.login(piCallbacks)
        : undefined
      : provider.auth.apiKey?.login
        ? await provider.auth.apiKey.login(piCallbacks)
        : undefined;
    if (!credential) throw new Error(`Pi provider ${providerId} does not support interactive login`);
    await credentials.modify(providerId, async () => credential);
    return await status(providerId);
  };
  const status = async (providerId: string): Promise<PiAuthStatus> => {
    if (!isNoesisProviderId(providerId)) throw new Error(`Unknown Pi provider ${providerId}`);
    const provider = models.getProvider(providerId);
    if (!provider) throw new Error(`Unknown Pi provider ${providerId}`);
    const stored = await credentials.read(providerId);
    if (stored?.type === "oauth")
      return {
        provider: providerId,
        configured: true,
        source: "oauth",
        expired: Date.now() >= stored.expires,
      };
    if (stored?.type === "api_key")
      return { provider: providerId, configured: true, source: "stored-api-key" };
    const model = provider.getModels()[0];
    const ambient = model ? await models.getAuth(model) : undefined;
    return {
      provider: providerId,
      configured: ambient !== undefined,
      source: ambient === undefined ? "none" : "environment",
    };
  };
  const logout = async (providerId: string): Promise<void> => {
    if (!isNoesisProviderId(providerId)) throw new Error(`Unknown Pi provider ${providerId}`);
    if (!models.getProvider(providerId)) throw new Error(`Unknown Pi provider ${providerId}`);
    await credentials.delete(providerId);
  };
  return Object.freeze({ login, status, logout });
}
export interface PiModelServices {
  readonly models: Models;
  readonly catalog: PiModelCatalog;
  readonly credentials: CredentialStore;
  readonly auth: PiAuthOperations;
  readonly refresh: (signal?: AbortSignal) => Promise<void>;
}

function scopePiCredentialsToNoesis(delegate: CredentialStore): CredentialStore {
  const assertSupported = (providerId: string): void => {
    if (!isNoesisProviderId(providerId))
      throw new Error(`Noesis does not manage credentials for unsupported Pi provider ${providerId}`);
  };
  return Object.freeze({
    read: async (providerId) =>
      isNoesisProviderId(providerId) ? await delegate.read(providerId) : undefined,
    list: async () =>
      Object.freeze((await delegate.list()).filter(({ providerId }) => isNoesisProviderId(providerId))),
    modify: async (providerId, fn) => {
      assertSupported(providerId);
      return await delegate.modify(providerId, fn);
    },
    delete: async (providerId) => {
      assertSupported(providerId);
      await delegate.delete(providerId);
    },
  } satisfies CredentialStore);
}

export async function createPiModelServices(
  home: string,
  options: {
    readonly credentials?: CredentialStore;
    readonly catalogBaseUrl?: string;
  } = {},
): Promise<PiModelServices> {
  const credentials = options.credentials ?? createSecurePiCredentialStore(piAuthPath(home));
  const piCredentials = scopePiCredentialsToNoesis(credentials);
  const modelsStore = createNoesisPiModelsStore(join(home, "models-store.json"), isNoesisProviderId);
  const sourceCatalog = await ModelRuntime.create(
    createConditionalObject({
      credentials: piCredentials,
      modelsPath: join(home, "models.json"),
      modelsStore,
      allowModelNetwork: false,
    } as const)
      .addOptional(options.catalogBaseUrl ? { catalogBaseUrl: options.catalogBaseUrl } : undefined)
      .finish(),
  );
  const projected = createNoesisPiModelCatalog({
    source: sourceCatalog,
    credentials: piCredentials,
    modelsStore,
  });
  projected.synchronize();
  await projected.models.refresh({ allowNetwork: false });
  const requestModels = createConfiguredModelsProjection(projected.models, sourceCatalog);
  const refresh = async (signal?: AbortSignal): Promise<void> => {
    const timeoutSignal = AbortSignal.timeout(15_000);
    const refreshSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
    await sourceCatalog.refresh(
      createConditionalObject({ allowNetwork: false } as const)
        .add({ signal: refreshSignal })
        .finish(),
    );
    projected.synchronize();
    const result = await projected.models.refresh(
      createConditionalObject({ allowNetwork: true } as const)
        .add({ signal: refreshSignal })
        .finish(),
    );
    if (result.aborted) throw new Error("Pi model catalog refresh was cancelled or timed out.");
    if (result.errors.size > 0)
      throw new Error(
        [...result.errors.entries()]
          .map(([providerId, error]) => `${providerId}: ${error.message}`)
          .join("\n"),
      );
  };
  return Object.freeze({
    models: createOAuthRecoveringModels(requestModels, piCredentials),
    catalog: projected.catalog,
    credentials: piCredentials,
    auth: createPiAuthManager(requestModels, piCredentials),
    refresh,
  });
}
export async function credentialFileMode(home: string): Promise<number | undefined> {
  try {
    const metadata = await lstat(piAuthPath(home));
    if (metadata.isSymbolicLink()) throw new Error(`${piAuthPath(home)}: credential path is a symbolic link`);
    return metadata.mode & 0o777;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}
