import type {
  NoesisClientPort,
  SignInFrame,
  SignInNotice,
  SignInPrompt,
  SignInPromptRequest,
  SignInPromptResult,
  SignInResult,
  SignInTarget,
} from "@noesis/protocol";
import type { SignInClaim, SignInClaimRequest } from "./client-requests.ts";
import { sendFrame } from "./follow-log.ts";

/** What a running sign-in uses to reach the person signing in. */
export interface SignInCallbacks {
  readonly signal: AbortSignal;
  readonly prompt: (prompt: SignInPrompt & { readonly signal?: AbortSignal }) => Promise<string>;
  readonly notify: (notice: SignInNotice) => void;
}

/**
 * Sign-ins in progress. They live in memory because the exchange dies with the process, and because
 * what a person types into one must not reach SQLite or a file.
 */
export interface SignIns extends Pick<NoesisClientPort, "signIn" | "cancelSignIn"> {
  readonly close: () => void;
}

/**
 * Removes known secrets from text. A sign-in uses it for what the person typed, because a provider's
 * error or notice can repeat a key, and those go out to clients.
 */
export function createRedactor() {
  let secrets: readonly string[] = [];
  const redact = (text: string): string =>
    secrets.reduce((redacted, secret) => redacted.replaceAll(secret, "[redacted]"), text);
  return {
    remember(value: string) {
      // Providers often trim a key before they use it. Longest first, so no secret hides another.
      const known = new Set([...secrets, value, value.trim()].filter(Boolean));
      secrets = [...known].sort((left, right) => right.length - left.length);
    },
    redact,
    /** The same data with every text in it redacted. `type` and `id` are names, not text. */
    redactAll<Data>(data: Data): Data {
      // BOUNDARY: A reviver sees every value of the copy, and only its text changes.
      return JSON.parse(JSON.stringify(data), (key, value: unknown) =>
        typeof value === "string" && key !== "type" && key !== "id" ? redact(value) : value,
      );
    },
  };
}

export function createSignIns(options: {
  readonly signIn: (target: SignInTarget, callbacks: SignInCallbacks) => Promise<void>;
  readonly ask: (request: SignInPromptRequest, signal: AbortSignal) => Promise<SignInPromptResult>;
  /** Gives a `provider-sign-in` request to this sign-in, unless another one has it. */
  readonly claimRequest?: (claim: SignInClaimRequest) => SignInClaim | undefined;
}): SignIns {
  /** How to cancel each running sign-in. */
  const running = new Map<string, () => void>();
  let closed = false;

  return Object.freeze({
    signIn(target: SignInTarget, listener: (frame: SignInFrame) => void) {
      const signInId = `sign_in_${crypto.randomUUID()}`;
      const controller = new AbortController();
      const { signal } = controller;
      const redactor = createRedactor();
      let claim: SignInClaim | undefined;
      let settled = false;
      const settle = (result: SignInResult): void => {
        if (settled) return;
        settled = true;
        running.delete(signInId);
        sendFrame(listener, Object.freeze({ type: "settled", result: Object.freeze(result) }));
        claim?.settle(result);
      };
      const cancel = (): void => {
        controller.abort();
        settle({ status: "cancelled" });
      };

      if (closed) {
        settle({ status: "cancelled" });
        return () => undefined;
      }
      if (target.kind === "provider" && target.requestId !== undefined) {
        const { requestId, providerId } = target;
        claim = options.claimRequest?.({ requestId, providerId, signInId, cancel });
        if (!claim) {
          settle({ status: "elsewhere" });
          return () => undefined;
        }
      }
      running.set(signInId, cancel);
      sendFrame(listener, Object.freeze({ type: "started", signInId }));
      const callbacks: SignInCallbacks = {
        signal,
        async prompt({ signal: promptSignal, ...prompt }) {
          const answer = await options.ask(
            { signInId, prompt: redactor.redactAll(prompt) },
            promptSignal ? AbortSignal.any([signal, promptSignal]) : signal,
          );
          if (answer.action === "accept") {
            if (prompt.type === "secret" || prompt.type === "manual_code") redactor.remember(answer.value);
            return answer.value;
          }
          // A flow may withdraw one prompt, such as a code to paste, and still finish.
          if (!promptSignal?.aborted) cancel();
          throw new Error("Sign-in was cancelled.");
        },
        notify(notice) {
          if (!settled)
            sendFrame(listener, Object.freeze({ type: "notice", notice: redactor.redactAll(notice) }));
        },
      };
      // Started in a microtask so the caller holds its stop function before anything can settle.
      void Promise.resolve()
        .then(async () => {
          signal.throwIfAborted();
          await options.signIn(target, callbacks);
        })
        .then(
          () => settle({ status: "completed" }),
          (cause: unknown) =>
            settle({
              status: "failed",
              error: redactor.redact(cause instanceof Error ? cause.message : String(cause)),
            }),
        );
      return () => {
        if (settled) return;
        // The client left, so nobody is there to answer questions or to hear the outcome.
        settled = true;
        running.delete(signInId);
        controller.abort();
        claim?.release();
      };
    },
    cancelSignIn: async (signInId: string) => running.get(signInId)?.(),
    close() {
      closed = true;
      for (const cancel of Array.from(running.values())) cancel();
    },
  });
}
