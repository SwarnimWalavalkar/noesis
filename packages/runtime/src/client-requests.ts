import type {
  ClientRequest,
  ClientRequestQuestion,
  FormElicitationRequest,
  FormElicitationResult,
  NoesisClientPort,
  ProviderAuthenticationRequest,
  ProviderAuthenticationResult,
  RequestAnswer,
  RequestAnswerResult,
  UrlElicitationRequest,
  UrlElicitationResult,
} from "@noesis/protocol";

/** The client-facing half, in the form the port exposes it. */
export type ClientRequestPort = Pick<NoesisClientPort, "listRequests" | "followRequests" | "answerRequest">;

/**
 * Questions the runtime is waiting on a person to answer.
 *
 * They live in memory because the turn or tool call that asked dies with the process, and because
 * answers can hold secrets that must not reach SQLite or a file.
 */
export interface ClientRequestStore extends ClientRequestPort {
  /** Each settles as cancelled when its signal aborts or the store shuts down. */
  readonly ask: {
    readonly elicitForm: (
      request: FormElicitationRequest,
      signal?: AbortSignal,
    ) => Promise<FormElicitationResult>;
    readonly elicitUrl: (
      request: UrlElicitationRequest,
      signal?: AbortSignal,
    ) => Promise<UrlElicitationResult>;
    readonly authenticateProvider: (
      request: ProviderAuthenticationRequest,
      signal?: AbortSignal,
    ) => Promise<ProviderAuthenticationResult>;
  };
  /** Settles the exact URL request named by a completion notification from its source. */
  readonly completeUrl: (source: string, elicitationId: string) => boolean;
  /** Permanently closes the store and settles every current or future request as cancelled. */
  readonly shutdown: () => void;
}

interface PendingRequest {
  readonly request: ClientRequest;
  /** Returns false when the answer is for another kind of request. */
  readonly accept: (answer: RequestAnswer) => boolean;
  readonly cancel: () => void;
}

export function createClientRequestStore(
  options: { readonly createId?: () => string; readonly now?: () => string } = {},
): ClientRequestStore {
  const createId = options.createId ?? (() => `request_${crypto.randomUUID()}`);
  const now = options.now ?? (() => new Date().toISOString());
  const pending = new Map<string, PendingRequest>();
  const settled = new Map<string, "already-answered" | "cancelled">();
  const followers = new Set<(pending: readonly ClientRequest[]) => void>();
  let closed = false;

  const list = (): readonly ClientRequest[] =>
    Object.freeze([...pending.values()].map(({ request }) => request));
  const send = (follower: (pending: readonly ClientRequest[]) => void): void => {
    try {
      follower(list());
    } catch {
      // One client's rendering failure must not settle or hide the request for the others.
    }
  };
  const changed = (): void => {
    for (const follower of followers) send(follower);
  };

  const ask = <Result>(
    question: ClientRequestQuestion,
    resultOf: (answer: RequestAnswer) => Result | undefined,
    cancelled: Result,
    signal?: AbortSignal,
  ): Promise<Result> => {
    if (closed || signal?.aborted) return Promise.resolve(cancelled);
    return new Promise<Result>((resolve) => {
      const request: ClientRequest = Object.freeze({
        requestId: createId(),
        createdAt: now(),
        ...question,
      });
      const settle = (result: Result, status: "already-answered" | "cancelled"): void => {
        pending.delete(request.requestId);
        settled.set(request.requestId, status);
        signal?.removeEventListener("abort", cancel);
        resolve(result);
        changed();
      };
      const cancel = (): void => settle(cancelled, "cancelled");
      pending.set(request.requestId, {
        request,
        accept(answer) {
          const result = resultOf(answer);
          if (result === undefined) return false;
          settle(result, "already-answered");
          return true;
        },
        cancel,
      });
      signal?.addEventListener("abort", cancel, { once: true });
      changed();
    });
  };

  const answer = (requestId: string, response: RequestAnswer): RequestAnswerResult["status"] => {
    const target = pending.get(requestId);
    if (!target) return settled.get(requestId) ?? "not-found";
    return target.accept(response) ? "accepted" : "wrong-kind";
  };

  return Object.freeze({
    ask: Object.freeze({
      elicitForm: (form: FormElicitationRequest, signal?: AbortSignal) =>
        ask<FormElicitationResult>(
          { kind: "form", form },
          (response) => (response.kind === "form" ? response.result : undefined),
          { action: "cancel" },
          signal,
        ),
      elicitUrl: (url: UrlElicitationRequest, signal?: AbortSignal) =>
        ask<UrlElicitationResult>(
          { kind: "url", url },
          (response) => (response.kind === "url" ? response.result : undefined),
          { action: "cancel" },
          signal,
        ),
      authenticateProvider: (signIn: ProviderAuthenticationRequest, signal?: AbortSignal) =>
        ask<ProviderAuthenticationResult>(
          { kind: "provider-sign-in", signIn },
          (response) => (response.kind === "provider-sign-in" ? response.result : undefined),
          { action: "cancel" },
          signal,
        ),
    }),
    listRequests: async () => list(),
    followRequests(listener: (pending: readonly ClientRequest[]) => void) {
      const follower = (current: readonly ClientRequest[]): void => listener(current);
      followers.add(follower);
      send(follower);
      return () => {
        followers.delete(follower);
      };
    },
    answerRequest: async (requestId: string, response: RequestAnswer) =>
      Object.freeze({ status: answer(requestId, response) }),
    completeUrl(source: string, elicitationId: string) {
      const match = list().find(
        (request) =>
          request.kind === "url" &&
          request.url.source === source &&
          request.url.elicitationId === elicitationId,
      );
      return (
        match !== undefined &&
        answer(match.requestId, { kind: "url", result: { action: "accept" } }) === "accepted"
      );
    },
    shutdown() {
      closed = true;
      const abandoned = [...pending.values()];
      // Emptied first so a follower never presents a later request while an earlier one settles.
      pending.clear();
      for (const request of abandoned) request.cancel();
    },
  });
}
