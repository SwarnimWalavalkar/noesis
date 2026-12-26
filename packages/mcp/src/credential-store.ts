import { createConditionalObject } from "@noesis/domain";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  OpenIdProviderDiscoveryMetadataSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
import { withMcpFileLock } from "./file-lock.ts";
import type { McpOAuthCredential, McpOAuthCredentialStore } from "./oauth.ts";
const DiscoverySchema = z.looseObject({
  authorizationServerUrl: z.string().min(1),
  authorizationServerMetadata: z
    .union([OAuthMetadataSchema, OpenIdProviderDiscoveryMetadataSchema])
    .optional(),
  resourceMetadata: OAuthProtectedResourceMetadataSchema.optional(),
  resourceMetadataUrl: z.string().optional(),
});
const StoredOAuthClientInformationSchema = z.union([
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema.extend({ token_endpoint_auth_method: z.string().optional() }),
]);
const CredentialSchema = z.strictObject({
  serverUrl: z.url(),
  authIdentityDigest: z.string().min(1).optional(),
  clientInformation: StoredOAuthClientInformationSchema.optional(),
  tokens: OAuthTokensSchema.optional(),
  codeVerifier: z.string().min(1).optional(),
  state: z.string().min(1).optional(),
  discovery: DiscoverySchema.optional(),
});
const CredentialFileSchema = z.record(z.string().min(1), CredentialSchema).transform((parsed) => {
  const credentials: Record<string, McpOAuthCredential> = {};
  for (const [key, credential] of Object.entries(parsed)) {
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    const discovery = credential.discovery
      ? createConditionalObject({
          authorizationServerUrl: credential.discovery.authorizationServerUrl,
        } as const)
          .addOptional(
            credential.discovery.authorizationServerMetadata
              ? {
                  authorizationServerMetadata: credential.discovery.authorizationServerMetadata,
                }
              : undefined,
          )
          .addOptional(
            credential.discovery.resourceMetadata
              ? {
                  resourceMetadata: credential.discovery.resourceMetadata,
                }
              : undefined,
          )
          .addOptional(
            credential.discovery.resourceMetadataUrl
              ? {
                  resourceMetadataUrl: credential.discovery.resourceMetadataUrl,
                }
              : undefined,
          )
          .finish()
      : undefined;
    // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
    credentials[key] = createConditionalObject({
      serverUrl: credential.serverUrl,
    } as const)
      .addOptional(
        credential.authIdentityDigest ? { authIdentityDigest: credential.authIdentityDigest } : undefined,
      )
      .addOptional(
        credential.clientInformation ? { clientInformation: credential.clientInformation } : undefined,
      )
      .addOptional(credential.tokens ? { tokens: credential.tokens } : undefined)
      .addOptional(credential.codeVerifier ? { codeVerifier: credential.codeVerifier } : undefined)
      .addOptional(credential.state ? { state: credential.state } : undefined)
      .addOptional(discovery ? { discovery } : undefined)
      .finish();
  }
  return credentials;
});
function isCode(cause: unknown, code: string): boolean {
  return cause instanceof Error && "code" in cause && cause.code === code;
}
function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}
function assertOwned(path: string, metadata: Stats): void {
  const uid = currentUid();
  if (uid !== undefined && metadata.uid !== uid) {
    throw new Error(`${path}: refusing credentials owned by uid ${String(metadata.uid)}`);
  }
}
export const mcpCredentialPath = (home: string): string => join(home, "mcp-auth.json");
export function createSecureMcpOAuthCredentialStore(path: string): McpOAuthCredentialStore {
  return createSecureCredentialStore(path, CredentialFileSchema);
}

const SecretCredentialSchema = z.strictObject({
  identityDigest: z.string().min(1),
  values: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), z.string().min(1)),
});
export type McpSecretCredential = Readonly<z.infer<typeof SecretCredentialSchema>>;
export type McpSecretCredentialStore = Pick<
  SecureCredentialStore<McpSecretCredential>,
  "read" | "write" | "delete"
>;
export const mcpSecretCredentialPath = (home: string): string => join(home, "mcp-secrets.json");
export function createSecureMcpSecretCredentialStore(path: string): McpSecretCredentialStore {
  return createSecureCredentialStore(path, z.record(z.string().min(1), SecretCredentialSchema));
}
export interface SecureCredentialStore<Credential> {
  readonly read: (key: string) => Promise<Credential | undefined>;
  /** The keys it holds, and nothing of what is kept under them. */
  readonly keys: () => Promise<readonly string[]>;
  readonly write: (key: string, credential: Credential) => Promise<void>;
  readonly update: (key: string, update: (current: Credential | undefined) => Credential) => Promise<void>;
  readonly delete: (key: string) => Promise<void>;
  readonly deleteIf: (key: string, predicate: (current: Credential | undefined) => boolean) => Promise<void>;
}
/** One owner-only file of credentials under the home. Processes that share it take turns. */
export function createSecureCredentialStore<Credential>(
  path: string,
  schema: z.ZodType<Record<string, Credential>>,
): SecureCredentialStore<Credential> {
  let queue: Promise<void> = Promise.resolve();
  const enqueue = <T>(operation: () => Promise<T>): Promise<T> => {
    const prior = queue;
    let release: (() => void) | undefined;
    queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return (async () => {
      await prior.catch(() => undefined);
      try {
        return await operation();
      } finally {
        release?.();
      }
    })();
  };
  const secureDirectory = async (): Promise<void> => {
    const directory = dirname(path);
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const metadata = await lstat(directory);
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
      throw new Error(`${directory}: credential parent must be a real directory`);
    }
    assertOwned(directory, metadata);
    if ((metadata.mode & 0o777) !== 0o700)
      await open(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW).then(
        async (handle) => {
          try {
            await handle.chmod(0o700);
          } finally {
            await handle.close();
          }
        },
      );
  };
  const readAll = async (): Promise<Record<string, Credential>> => {
    await secureDirectory();
    let metadata: Stats;
    try {
      metadata = await lstat(path);
    } catch (error) {
      if (isCode(error, "ENOENT")) return {};
      throw error;
    }
    if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.nlink !== 1) {
      throw new Error(`${path}: unsafe credential file`);
    }
    assertOwned(path, metadata);
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const opened = await handle.stat();
      if (opened.dev !== metadata.dev || opened.ino !== metadata.ino) {
        throw new Error(`${path}: credential file changed while opening`);
      }
      if ((opened.mode & 0o777) !== 0o600) await handle.chmod(0o600);
      const text = await handle.readFile("utf8");
      try {
        return schema.parse(JSON.parse(text));
      } catch {
        // The error itself may quote a credential, so it goes no further.
        throw new Error(
          `${path}: this credential file is damaged. Repair it, or delete it and enter its credentials again.`,
        );
      }
    } finally {
      await handle.close();
    }
  };
  const persist = async (credentials: Readonly<Record<string, Credential>>): Promise<void> => {
    await secureDirectory();
    schema.parse(credentials);
    const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(`${JSON.stringify(credentials, null, 2)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      const existing = await lstat(path).catch((cause: unknown) => {
        if (isCode(cause, "ENOENT")) return undefined;
        throw cause;
      });
      if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) {
        throw new Error(`${path}: refusing to replace unsafe credential file`);
      }
      await rename(temporary, path);
      const directoryHandle = await open(
        dirname(path),
        constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
      );
      try {
        await directoryHandle.sync();
      } finally {
        await directoryHandle.close();
      }
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  };
  const store: SecureCredentialStore<Credential> = {
    read: (key: string) =>
      enqueue(async () => {
        await secureDirectory();
        return await withMcpFileLock(path, async () => (await readAll())[key]);
      }),
    keys: () =>
      enqueue(async () => {
        await secureDirectory();
        return await withMcpFileLock(path, async () => Object.keys(await readAll()).sort());
      }),
    write: (key: string, credential: Credential) =>
      enqueue(async () => {
        await secureDirectory();
        await withMcpFileLock(path, async () => {
          const current = await readAll();
          await persist({ ...current, [key]: credential });
        });
      }),
    update: (key, update) =>
      enqueue(async () => {
        await secureDirectory();
        await withMcpFileLock(path, async () => {
          const current = await readAll();
          await persist({ ...current, [key]: update(current[key]) });
        });
      }),
    delete: (key: string) =>
      enqueue(async () => {
        await secureDirectory();
        await withMcpFileLock(path, async () => {
          const current = await readAll();
          if (!Object.hasOwn(current, key)) return;
          const next = { ...current };
          delete next[key];
          await persist(next);
        });
      }),
    deleteIf: (key, predicate) =>
      enqueue(async () => {
        await secureDirectory();
        await withMcpFileLock(path, async () => {
          const current = await readAll();
          if (!Object.hasOwn(current, key) || !predicate(current[key])) return;
          const next = { ...current };
          delete next[key];
          await persist(next);
        });
      }),
  };
  return Object.freeze(store);
}
