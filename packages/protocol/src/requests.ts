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

/**
 * A question a person has to answer. Every kind shares the identity and time; `kind` names the rest,
 * so a new kind adds a member here and to `RequestAnswer` and changes nothing else.
 */
export type ClientRequest = {
  readonly requestId: string;
  readonly createdAt: string;
} & ClientRequestQuestion;

export type ClientRequestQuestion =
  | { readonly kind: "form"; readonly form: FormElicitationRequest }
  | { readonly kind: "url"; readonly url: UrlElicitationRequest }
  | { readonly kind: "provider-sign-in"; readonly signIn: ProviderAuthenticationRequest };

export type RequestAnswer =
  | { readonly kind: "form"; readonly result: FormElicitationResult }
  | { readonly kind: "url"; readonly result: UrlElicitationResult }
  | { readonly kind: "provider-sign-in"; readonly result: ProviderAuthenticationResult };

export interface RequestAnswerResult {
  readonly status:
    | "accepted"
    | "already-answered"
    /** The runtime stopped waiting, for example because the turn ended. */
    | "cancelled"
    /** The answer is for a different kind of request. The request keeps waiting. */
    | "wrong-kind"
    | "not-found";
}
