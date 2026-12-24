import { createSecureCredentialStore, type SecureCredentialStore } from "@noesis/credentials";
import { createConditionalObject } from "@noesis/domain";
import { join } from "node:path";
import {
  OAuthClientInformationFullSchema,
  OAuthClientInformationSchema,
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
  OpenIdProviderDiscoveryMetadataSchema,
  OAuthTokensSchema,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { z } from "zod";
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
export const mcpCredentialPath = (home: string): string => join(home, "mcp-auth.json");
export function createSecureMcpOAuthCredentialStore(
  path: string,
): McpOAuthCredentialStore & Pick<SecureCredentialStore<McpOAuthCredential>, "seal" | "unseal"> {
  return createSecureCredentialStore(path, CredentialFileSchema);
}

const SecretCredentialSchema = z.strictObject({
  identityDigest: z.string().min(1),
  values: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/u), z.string().min(1)),
});
export type McpSecretCredential = Readonly<z.infer<typeof SecretCredentialSchema>>;
export type McpSecretCredentialStore = Pick<
  SecureCredentialStore<McpSecretCredential>,
  "read" | "write" | "delete" | "seal" | "unseal"
>;
export const mcpSecretCredentialPath = (home: string): string => join(home, "mcp-secrets.json");
export function createSecureMcpSecretCredentialStore(path: string): McpSecretCredentialStore {
  return createSecureCredentialStore(path, z.record(z.string().min(1), SecretCredentialSchema));
}
