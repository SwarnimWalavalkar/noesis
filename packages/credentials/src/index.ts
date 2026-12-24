export { withFileLock } from "./file-lock.ts";
export {
  CREDENTIAL_FILES,
  type CommandOutcome,
  type CommandRunner,
  createHomeKey,
  type HomeKey,
  type HomeKeyOptions,
  homeKey,
  isKeyProblem,
  KEY_FILE,
  KEY_PROVIDERS,
  KEY_RECORD_FILE,
  KEY_VARIABLE,
  KEYCHAIN_SERVICE,
  type KeyProvider,
  type KeyStatus,
  PROVIDER_VARIABLE,
  protectedCredentialPaths,
  runCommand,
} from "./home-key.ts";
export { type HeldKey, keyIdOf } from "./sealed.ts";
export {
  createSecureCredentialStore,
  openCredentialFile,
  type SealOutcome,
  type SecureCredentialStore,
} from "./store.ts";
