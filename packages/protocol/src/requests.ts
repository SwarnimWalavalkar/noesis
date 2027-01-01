import type { JsonValue } from "@noesis/domain";
import type { SignInPrompt } from "./sign-in.ts";

export type ElicitationValue = string | number | boolean | readonly string[];

export type FormField =
  | {
      readonly type: "text" | "secret";
      readonly name: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly defaultValue?: string;
      readonly minLength?: number;
      readonly maxLength?: number;
      readonly format?: "date" | "uri" | "email" | "date-time";
    }
  | {
      readonly type: "number";
      readonly name: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly defaultValue?: number;
      readonly integer?: boolean;
      readonly minimum?: number;
      readonly maximum?: number;
    }
  | {
      readonly type: "boolean";
      readonly name: string;
      readonly label: string;
      readonly description?: string;
      readonly defaultValue?: boolean;
    }
  | {
      readonly type: "select";
      readonly name: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly choices: readonly { readonly value: string; readonly label: string }[];
      readonly defaultValue?: string;
    }
  | {
      readonly type: "multiselect";
      readonly name: string;
      readonly label: string;
      readonly description?: string;
      readonly required?: boolean;
      readonly choices: readonly { readonly value: string; readonly label: string }[];
      readonly defaultValue?: readonly string[];
      readonly minItems?: number;
      readonly maxItems?: number;
    };

/** `source` names who is asking, such as an MCP server or Noesis itself. */
export interface FormElicitationRequest {
  readonly source: string;
  readonly title: string;
  readonly message: string;
  /**
   * One line the agent wrote about why it asks. A client shows it apart from everything else and
   * marked as the agent's words, so it cannot pass for what Noesis says.
   */
  readonly agentReason?: string;
  /**
   * Only a client on the computer that runs Noesis shows and answers it, because what it decides is
   * not for a device that only holds the token.
   */
  readonly onThisComputer?: true;
  readonly fields: readonly FormField[];
}

export interface UrlElicitationRequest {
  readonly source: string;
  readonly elicitationId: string;
  readonly title: string;
  readonly message: string;
  readonly url: string;
}

/** Runs the same provider sign-in flow as `/provider`. Entered values stay inside that flow. */
export interface ProviderAuthenticationRequest {
  readonly providerId: string;
  readonly providerName: string;
  readonly reason: string;
}

/** One question of the running sign-in named by `signInId`. The client that started it answers. */
export interface SignInPromptRequest {
  readonly signInId: string;
  readonly prompt: SignInPrompt;
}

/**
 * A page a person needs to see, on the machine they are using. The first client to accept opens it,
 * so it opens once however many clients are attached.
 */
export interface OpenUrlRequest {
  readonly source: string;
  readonly url: string;
}

/**
 * An action of the agent that waits for a person. A client draws it from these fields only. Nothing
 * here is a description the agent wrote: `arguments` and `program` are what will run, exactly and in
 * full.
 */
export interface ActionApprovalRequest {
  readonly tool: string;
  readonly arguments: JsonValue;
  /** The stored code that runs, when the arguments only name it. */
  readonly program?: { readonly revisionId: string; readonly source: string };
  readonly workingDirectory: string;
  readonly project: string;
  /** The subagent that wants it, when it is not the session's own agent. */
  readonly subAgentId?: string;
  /** `reviewer` is a model's opinion. `noesis` is a fixed rule, or a review that failed. */
  readonly flaggedBy: "reviewer" | "noesis";
  readonly reason: string;
}

export type FormElicitationResult =
  | {
      readonly action: "accept";
      readonly values: Readonly<Record<string, ElicitationValue>>;
    }
  | { readonly action: "decline" | "cancel" };

export type UrlElicitationResult = {
  readonly action: "accept" | "decline" | "cancel";
};

export type ProviderAuthenticationResult =
  | { readonly action: "accept" | "cancel" }
  | { readonly action: "error"; readonly message: string };

/** Cancelling a prompt cancels the sign-in that asked it. */
export type SignInPromptResult =
  | { readonly action: "accept"; readonly value: string }
  | { readonly action: "cancel" };

/**
 * Claims the page. Only the client told `accepted` opens it, and repeating the claim after a lost
 * reply gets the same answer when it carries the same client id.
 */
export type OpenUrlResult = { readonly action: "accept" };

/**
 * The agent is told the reason of a denial. `keepRule` also adds the sentence that
 * `proposeReviewRule` gave for this request to the user's review rules.
 */
export type ActionApprovalResult =
  | { readonly action: "approve"; readonly keepRule?: true }
  | { readonly action: "deny"; readonly reason?: string };

/** The session a request came up in, and its turn. A subagent's request has those of its user. */
export interface RequestOrigin {
  readonly sessionId: string;
  readonly turnId?: string;
}

/**
 * One sentence that lets a trigger do this kind of action without asking. The reviewer's model wrote it
 * for a person to read, and nothing is kept until they approve with `keepRule`.
 */
export type ReviewRuleProposal =
  | { readonly status: "proposed"; readonly rule: string }
  | { readonly status: "unavailable"; readonly message: string };

/**
 * A question a person has to answer. Every kind shares the identity, the time, and the origin, which
 * is missing when no one session raised it; `kind` names the rest, so a new kind adds a member here
 * and to `RequestAnswer` and changes nothing else.
 */
export type ClientRequest = {
  readonly requestId: string;
  readonly createdAt: string;
  /** What to call its session, and the trigger whose work it is, if it is one's. */
  readonly sessionTitle?: string;
  readonly trigger?: string;
} & Partial<RequestOrigin> &
  ClientRequestQuestion;

export type ClientRequestQuestion =
  | { readonly kind: "form"; readonly form: FormElicitationRequest }
  | { readonly kind: "url"; readonly url: UrlElicitationRequest }
  | {
      readonly kind: "provider-sign-in";
      readonly signIn: ProviderAuthenticationRequest;
      /** The sign-in a client is running for this request. The other clients leave it alone. */
      readonly signInId?: string;
    }
  | { readonly kind: "sign-in-prompt"; readonly signInPrompt: SignInPromptRequest }
  | { readonly kind: "open-url"; readonly openUrl: OpenUrlRequest }
  | { readonly kind: "action"; readonly action: ActionApprovalRequest };

export type RequestAnswer =
  | { readonly kind: "form"; readonly result: FormElicitationResult }
  | { readonly kind: "url"; readonly result: UrlElicitationResult }
  /** A client does this one by calling `signIn` with the request's id, which also settles it. */
  | { readonly kind: "provider-sign-in"; readonly result: { readonly action: "cancel" } }
  | { readonly kind: "sign-in-prompt"; readonly result: SignInPromptResult }
  | { readonly kind: "open-url"; readonly result: OpenUrlResult }
  | { readonly kind: "action"; readonly result: ActionApprovalResult }
  /**
   * This client has no way to show the request. It keeps waiting for the other clients, and is given
   * up only when every client that follows requests with a client id has said this.
   */
  | { readonly kind: "unpresentable"; readonly message: string };

export type RequestAnswerResult =
  | {
      readonly status:
        | "accepted"
        | "already-answered"
        /** The runtime stopped waiting, for example because the turn ended. */
        | "cancelled"
        /** The answer is for a different kind of request. The request keeps waiting. */
        | "wrong-kind"
        /** Never asked here, or settled too long ago to remember. */
        | "not-found";
    }
  /** The answer does not fit what was asked. The request keeps waiting. */
  | { readonly status: "invalid"; readonly message: string };
