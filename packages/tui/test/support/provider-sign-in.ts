import type { NoesisClientPort, ProviderAuthStatus } from "@noesis/protocol";
import { createClientRequestStore, createSignIns, type SignInCallbacks } from "@noesis/runtime";

/** Runs provider sign-ins through the real request store and sign-in streams around one fake flow. */
export function withProviderSignIn<Runtime extends NoesisClientPort>(
  runtime: Runtime,
  authenticateProvider: (providerId: string, callbacks: SignInCallbacks) => Promise<ProviderAuthStatus>,
  requests = createClientRequestStore(),
) {
  const signIns = createSignIns({
    ask: requests.ask.signInPrompt,
    claimRequest: requests.claimSignIn,
    signIn: async (target, callbacks) => {
      if (target.kind !== "provider") throw new Error(`Unexpected sign-in: ${target.name}`);
      const status = await authenticateProvider(target.providerId, callbacks);
      if (!status.configured)
        throw new Error(`Authentication completed without configuring ${target.providerId}.`);
    },
  });
  return {
    ...runtime,
    listRequests: requests.listRequests,
    followRequests: requests.followRequests,
    answerRequest: requests.answerRequest,
    signIn: signIns.signIn,
    cancelSignIn: signIns.cancelSignIn,
  };
}
