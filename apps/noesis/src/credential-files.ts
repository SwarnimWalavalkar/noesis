import { basename } from "node:path";
import type { KeyStatus, SealOutcome } from "@noesis/credentials";
import { createConditionalObject } from "@noesis/domain";
import {
  createSecureMcpOAuthCredentialStore,
  createSecureMcpSecretCredentialStore,
  mcpCredentialPath,
  mcpSecretCredentialPath,
} from "@noesis/mcp";
import type { SecretsProtection } from "@noesis/protocol";
import { createSecurePiCredentialStore, piAuthPath } from "@noesis/runtime-pi";
import { createSecrets, SECRETS_FILE } from "./secrets.ts";
import { serverTokenStores } from "./server-tokens.ts";

interface CredentialFile {
  readonly name: string;
  readonly seal: () => Promise<SealOutcome>;
  readonly unseal: () => Promise<boolean>;
}

/** The six credential files of a home, each through the store whose schema checks it. */
function credentialFiles(home: string): readonly CredentialFile[] {
  const [own, others] = serverTokenStores(home);
  const auth = createSecurePiCredentialStore(piAuthPath(home));
  const oauth = createSecureMcpOAuthCredentialStore(mcpCredentialPath(home));
  const mcpSecrets = createSecureMcpSecretCredentialStore(mcpSecretCredentialPath(home));
  const secrets = createSecrets(home);
  return [
    { name: basename(auth.path), seal: auth.seal, unseal: auth.unseal },
    { name: basename(mcpCredentialPath(home)), seal: oauth.seal, unseal: oauth.unseal },
    { name: basename(mcpSecretCredentialPath(home)), seal: mcpSecrets.seal, unseal: mcpSecrets.unseal },
    { name: SECRETS_FILE, seal: secrets.seal, unseal: secrets.unseal },
    { name: basename(own.path), seal: own.seal, unseal: own.unseal },
    { name: basename(others.path), seal: others.seal, unseal: others.unseal },
  ];
}

const reason = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

/**
 * Seals every plain credential file in place, each under its lock. A file that fails its check is left
 * as it is. Resolves to one line for each file that was sealed now or could not be.
 */
export async function sealCredentialFiles(home: string): Promise<readonly string[]> {
  const lines: string[] = [];
  for (const file of credentialFiles(home)) {
    try {
      if ((await file.seal()) === "sealed") lines.push(`Sealed ${file.name}, which held plain JSON.`);
    } catch (cause) {
      lines.push(`${file.name} was not sealed: ${reason(cause)}`);
    }
  }
  return lines;
}

/** Writes every sealed credential file back as plain JSON, for an older Noesis. */
export async function unsealCredentialFiles(home: string): Promise<readonly string[]> {
  const lines: string[] = [];
  for (const file of credentialFiles(home))
    if (await file.unseal()) lines.push(`${file.name} is plain JSON again.`);
  return lines;
}

export const protectionOf = ({ sentence, problem }: KeyStatus): SecretsProtection =>
  createConditionalObject({ sentence })
    .addOptional(problem === undefined ? undefined : { problem })
    .finish();
