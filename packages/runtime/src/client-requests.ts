import type {
  ActionApprovalRequest,
  ActionApprovalResult,
  ClientRequest,
  ClientRequestQuestion,
  FormElicitationRequest,
  FormElicitationResult,
  NoesisClientPort,
  OpenUrlRequest,
  OpenUrlResult,
  ProviderAuthenticationRequest,
  ProviderAuthenticationResult,
  RequestAnswer,
  RequestAnswerResult,
  RequestOrigin,
  SignInPromptRequest,
  SignInPromptResult,
  SignInResult,
  UrlElicitationRequest,
  UrlElicitationResult,
} from "@noesis/protocol";
import { validateFormValues } from "@noesis/protocol";

/** How many settled requests a late answer is still told about. */
const RETAINED_SETTLED = 200;
/** How long a client that stopped following may take to come back before it counts as gone. */
const RECONNECT_GRACE_MS = 5_000;

/** The client-facing half, in the form the port exposes it. */
export type ClientRequestPort = Pick<NoesisClientPort, "listRequests" | "followRequests" | "answerRequest">;

/**
 * Questions the runtime is waiting on a person to answer.
 *
 * They live in memory because the turn or tool call that asked dies with the process, and because
 * answers can hold secrets that must not reach SQLite or a file.
 */
export interface ClientRequestStore extends ClientRequestPort {
  /**
   * Each settles as cancelled when its signal aborts or the store shuts down. `origin` is the session
   * that raised it, where there is one.
   */
  readonly ask: {
    /** Resolves to `unavailable` when no client that could ever answer is able to show it. */
    readonly elicitForm: (
      request: FormElicitationRequest,
      signal?: AbortSignal,
      origin?: RequestOrigin,
    ) => Promise<FormElicitationOutcome>;
    readonly elicitUrl: (
      request: UrlElicitationRequest,
      signal?: AbortSignal,
      origin?: RequestOrigin,
    ) => Promise<UrlElicitationResult>;
    readonly authenticateProvider: (
      request: ProviderAuthenticationRequest,
      signal?: AbortSignal,
      origin?: RequestOrigin,
    ) => Promise<ProviderAuthenticationResult>;
    readonly signInPrompt: (
      request: SignInPromptRequest,
      signal?: AbortSignal,
    ) => Promise<SignInPromptResult>;
    /** Resolves undefined when no client opened the page before the signal aborted. */
    readonly openUrl: (
      request: OpenUrlRequest,
      signal?: AbortSignal,
      origin?: RequestOrigin,
    ) => Promise<OpenUrlResult | undefined>;
    /**
     * Waits for as long as it takes. Resolves undefined when it was cancelled before anyone decided,
     * and to `unavailable` when no client that could ever decide is able to.
     */
    readonly approveAction: (
      request: ActionApprovalRequest,
      signal: AbortSignal,
      origin: RequestOrigin,
    ) => Promise<ActionApprovalOutcome | undefined>;
  };
  /** How many clients follow the requests, which every terminal does for as long as it is open. */
  readonly clientCount: () => number;
  /** Whether a client that shows requests is attached, or left only a moment ago and may come back. */
  readonly canPresent: () => boolean;
  /** Settles the exact URL request named by a completion notification from its source. */
  readonly completeUrl: (source: string, elicitationId: string) => boolean;
  /**
   * Gives a `provider-sign-in` request to one sign-in. Returns undefined when another sign-in has it
   * or it no longer waits. `cancel` runs if the request is settled some other way first.
   */
  readonly claimSignIn: (claim: SignInClaimRequest) => SignInClaim | undefined;
  /** Permanently closes the store and settles every current or future request as cancelled. */
  readonly shutdown: () => void;
}

export type FormElicitationOutcome =
  | FormElicitationResult
  | { readonly action: "unavailable"; readonly message: string };

export type ActionApprovalOutcome =
  | ActionApprovalResult
  | { readonly action: "unavailable"; readonly message: string };

export interface SignInClaimRequest {
  readonly requestId: string;
  readonly providerId: string;
  readonly signInId: string;
  readonly cancel: () => void;
}

export interface SignInClaim {
  readonly settle: (result: SignInResult) => void;
  /** The client running it left. The request goes back to the other clients. */
  readonly release: () => void;
}

interface PendingRequest {
  request: ClientRequest;
  /** Clients that cannot show it. */
  readonly unable: Set<string>;
  /** Cancels the sign-in running for it. */
  cancelSignIn?: () => void;
  /** Settles the request when the answer is of its kind and fits what it asks. */
  readonly accept: (answer: RequestAnswer, clientId?: string) => RequestAnswerResult;
  readonly finishSignIn: (result: SignInResult) => void;
  readonly giveUp: (message: string) => void;
  readonly cancel: () => void;
}

/** How one kind of question turns what happened into what its asker gets. */
interface Outcomes<Result> {
  readonly answered: (answer: RequestAnswer) => Result | undefined;
  readonly cancelled: Result;
  /** When no client can show it. Defaults to `cancelled`. */
  readonly unpresentable?: (message: string) => Result;
  readonly signedIn?: (result: SignInResult) => Result;
}

/** Says what is wrong with an answer, so a bad one never uses up the request. */
function invalidAnswer(request: ClientRequest, answer: RequestAnswer): string | undefined {
  if (request.kind === "form" && answer.kind === "form" && answer.result.action === "accept")
    return validateFormValues(request.form.fields, answer.result.values);
  if (
    request.kind === "sign-in-prompt" &&
    answer.kind === "sign-in-prompt" &&
    answer.result.action === "accept"
  ) {
    const { prompt } = request.signInPrompt;
    const { value } = answer.result;
    if (typeof value !== "string") return "The answer must be text.";
    if (prompt.type === "select" && !prompt.options.some((option) => option.id === value))
      return "The answer must be one of the offered choices.";
  }
  return undefined;
}

export function createClientRequestStore(
  options: { readonly createId?: () => string; readonly now?: () => string } = {},
): ClientRequestStore {
  const createId = options.createId ?? (() => `request_${crypto.randomUUID()}`);
  const now = options.now ?? (() => new Date().toISOString());
  const pending = new Map<string, PendingRequest>();
  const settled = new Map<
    string,
    { readonly status: "already-answered" | "cancelled"; readonly clientId?: string | undefined }
  >();
  /** Each with the id of the client that shows requests through it, if it does. */
  const followers = new Map<(pending: readonly ClientRequest[]) => void, string | undefined>();
  /** Clients that showed requests and stopped following just now, perhaps because a connection broke. */
  const away = new Map<string, NodeJS.Timeout>();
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
    for (const follower of Array.from(followers.keys())) send(follower);
  };

  const ask = <Result>(
    question: ClientRequestQuestion,
    outcomes: Outcomes<Result>,
    signal?: AbortSignal,
    origin?: RequestOrigin,
  ): Promise<Result> => {
    if (closed || signal?.aborted) return Promise.resolve(outcomes.cancelled);
    return new Promise<Result>((resolve) => {
      const requestId = createId();
      const settle = (result: Result, status: "already-answered" | "cancelled", clientId?: string): void => {
        if (settled.has(requestId)) return;
        pending.delete(requestId);
        settled.set(requestId, { status, clientId });
        for (const oldest of settled.keys()) {
          if (settled.size <= RETAINED_SETTLED) break;
          settled.delete(oldest);
        }
        signal?.removeEventListener("abort", cancel);
        resolve(result);
        changed();
        entry.cancelSignIn?.();
      };
      const cancel = (): void => settle(outcomes.cancelled, "cancelled");
      const entry: PendingRequest = {
        request: Object.freeze({ requestId, createdAt: now(), ...origin, ...question }),
        unable: new Set(),
        accept(answer, clientId) {
          const result = outcomes.answered(answer);
          if (result === undefined) return { status: "wrong-kind" };
          const message = invalidAnswer(entry.request, answer);
          if (message !== undefined) return { status: "invalid", message };
          settle(result, "already-answered", clientId);
          return { status: "accepted" };
        },
        finishSignIn: (result) =>
          settle(outcomes.signedIn?.(result) ?? outcomes.cancelled, "already-answered"),
        giveUp: (message) => settle(outcomes.unpresentable?.(message) ?? outcomes.cancelled, "cancelled"),
        cancel,
      };
      pending.set(requestId, entry);
      signal?.addEventListener("abort", cancel, { once: true });
      changed();
    });
  };

  /** A client that only watches does not count. */
  const presentingClients = (): readonly string[] =>
    [...followers.values(), ...away.keys()].filter((clientId) => clientId !== undefined);
  /** With nobody left to show a request, it waits for a client. */
  const giveUpIfNobodyCanShow = (entry: PendingRequest, message: string): void => {
    if (presentingClients().every((clientId) => entry.unable.has(clientId))) entry.giveUp(message);
  };
  const returned = (clientId: string): void => {
    clearTimeout(away.get(clientId));
    away.delete(clientId);
  };
  const left = (clientId: string): void => {
    returned(clientId);
    if (closed) return;
    const timer = setTimeout(() => {
      away.delete(clientId);
      // With no client left to show them, requests wait for the next one to attach.
      if (![...followers.values()].some((id) => id !== undefined)) return;
      for (const entry of Array.from(pending.values()))
        if (entry.unable.size > 0) giveUpIfNobodyCanShow(entry, "No attached client can show this request.");
    }, RECONNECT_GRACE_MS);
    timer.unref();
    away.set(clientId, timer);
  };

  const answer = (requestId: string, response: RequestAnswer, clientId?: string): RequestAnswerResult => {
    const entry = pending.get(requestId);
    if (!entry) {
      const past = settled.get(requestId);
      if (past && clientId !== undefined && past.clientId === clientId) return { status: "accepted" };
      return { status: past?.status ?? "not-found" };
    }
    if (response.kind !== "unpresentable") return entry.accept(response, clientId);
    if (clientId === undefined) return { status: "invalid", message: "This needs the client's id." };
    entry.unable.add(clientId);
    giveUpIfNobodyCanShow(entry, response.message);
    return { status: "accepted" };
  };

  const claimSignIn = (claim: SignInClaimRequest): SignInClaim | undefined => {
    const entry = pending.get(claim.requestId);
    const { signInId, cancel } = claim;
    if (
      entry?.request.kind !== "provider-sign-in" ||
      entry.request.signInId !== undefined ||
      entry.request.signIn.providerId !== claim.providerId
    )
      return undefined;
    const { request } = entry;
    entry.request = Object.freeze({ ...request, signInId });
    entry.cancelSignIn = cancel;
    changed();
    return {
      settle(result) {
        delete entry.cancelSignIn;
        entry.finishSignIn(result);
      },
      release() {
        delete entry.cancelSignIn;
        entry.request = request;
        if (pending.has(claim.requestId)) changed();
      },
    };
  };

  return Object.freeze({
    ask: Object.freeze({
      elicitForm: (form: FormElicitationRequest, signal?: AbortSignal, origin?: RequestOrigin) =>
        ask<FormElicitationOutcome>(
          { kind: "form", form },
          {
            answered: (response) => (response.kind === "form" ? response.result : undefined),
            cancelled: { action: "cancel" },
            unpresentable: (message) => ({ action: "unavailable", message }),
          },
          signal,
          origin,
        ),
      elicitUrl: (url: UrlElicitationRequest, signal?: AbortSignal, origin?: RequestOrigin) =>
        ask<UrlElicitationResult>(
          { kind: "url", url },
          {
            answered: (response) => (response.kind === "url" ? response.result : undefined),
            cancelled: { action: "cancel" },
          },
          signal,
          origin,
        ),
      authenticateProvider: (
        signIn: ProviderAuthenticationRequest,
        signal?: AbortSignal,
        origin?: RequestOrigin,
      ) =>
        ask<ProviderAuthenticationResult>(
          { kind: "provider-sign-in", signIn },
          {
            answered: (response) => (response.kind === "provider-sign-in" ? response.result : undefined),
            cancelled: { action: "cancel" },
            unpresentable: (message) => ({ action: "error", message }),
            signedIn: (result) =>
              result.status === "completed"
                ? { action: "accept" }
                : result.status === "failed"
                  ? {
                      action: "error",
                      message: `${signIn.providerName} authentication failed: ${result.error}`,
                    }
                  : { action: "cancel" },
          },
          signal,
          origin,
        ),
      signInPrompt: (signInPrompt: SignInPromptRequest, signal?: AbortSignal) =>
        ask<SignInPromptResult>(
          { kind: "sign-in-prompt", signInPrompt },
          {
            answered: (response) => (response.kind === "sign-in-prompt" ? response.result : undefined),
            cancelled: { action: "cancel" },
          },
          signal,
        ),
      openUrl: (openUrl: OpenUrlRequest, signal?: AbortSignal, origin?: RequestOrigin) =>
        ask<OpenUrlResult | undefined>(
          { kind: "open-url", openUrl },
          {
            answered: (response) => (response.kind === "open-url" ? response.result : undefined),
            cancelled: undefined,
          },
          signal,
          origin,
        ),
      approveAction: (action: ActionApprovalRequest, signal: AbortSignal, origin: RequestOrigin) =>
        ask<ActionApprovalOutcome | undefined>(
          { kind: "action", action },
          {
            answered: (response) => (response.kind === "action" ? response.result : undefined),
            cancelled: undefined,
            unpresentable: (message) => ({ action: "unavailable", message }),
          },
          signal,
          origin,
        ),
    }),
    listRequests: async () => list(),
    followRequests(listener: (pending: readonly ClientRequest[]) => void, clientId?: string) {
      const follower = (current: readonly ClientRequest[]): void => listener(current);
      if (clientId !== undefined) returned(clientId);
      followers.set(follower, clientId);
      send(follower);
      return () => {
        if (followers.delete(follower) && clientId !== undefined) left(clientId);
      };
    },
    answerRequest: async (requestId: string, response: RequestAnswer, clientId?: string) =>
      Object.freeze(answer(requestId, response, clientId)),
    claimSignIn,
    clientCount: () => followers.size,
    canPresent: () => presentingClients().length > 0,
    completeUrl(source: string, elicitationId: string) {
      const match = list().find(
        (request) =>
          request.kind === "url" &&
          request.url.source === source &&
          request.url.elicitationId === elicitationId,
      );
      return (
        match !== undefined &&
        answer(match.requestId, { kind: "url", result: { action: "accept" } }).status === "accepted"
      );
    },
    shutdown() {
      closed = true;
      for (const clientId of Array.from(away.keys())) returned(clientId);
      const abandoned = [...pending.values()];
      // Emptied first so a follower never presents a later request while an earlier one settles.
      pending.clear();
      for (const request of abandoned) request.cancel();
    },
  });
}
