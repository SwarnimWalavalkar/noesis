import type { McpScope } from "./mcp.ts";

/** What to sign in to. */
export type SignInTarget =
  | {
      readonly kind: "provider";
      readonly providerId: string;
      /** The `provider-sign-in` request this is for. The runtime settles it with the outcome. */
      readonly requestId?: string;
    }
  | {
      readonly kind: "mcp";
      /** A server is one of those this session's project has. */
      readonly sessionId: string;
      readonly scope: McpScope;
      readonly name: string;
    };

/** One question of a sign-in. It arrives as a `sign-in-prompt` request and is answered like any other. */
export type SignInPrompt =
  | {
      readonly type: "text" | "secret" | "manual_code";
      readonly message: string;
      readonly placeholder?: string;
    }
  | {
      readonly type: "select";
      readonly message: string;
      readonly options: readonly {
        readonly id: string;
        readonly label: string;
        readonly description?: string;
      }[];
    };

export type SignInNotice =
  | {
      readonly type: "info";
      readonly message: string;
      readonly links?: readonly {
        readonly url: string;
        readonly label?: string;
      }[];
    }
  /** The client that started the sign-in opens this page on its own machine. */
  | {
      readonly type: "auth_url";
      readonly url: string;
      readonly instructions?: string;
    }
  | {
      readonly type: "device_code";
      readonly userCode: string;
      readonly verificationUri: string;
      readonly intervalSeconds?: number;
      readonly expiresInSeconds?: number;
    }
  | {
      readonly type: "progress";
      readonly message: string;
    };

export type SignInResult =
  | { readonly status: "completed" | "cancelled" }
  /** Nothing was started: another client is running this request's sign-in, or it was settled. */
  | { readonly status: "elsewhere" }
  | { readonly status: "failed"; readonly error: string };

export type SignInFrame =
  /** The first frame. The id names this sign-in in its prompts and in `cancelSignIn`. */
  | { readonly type: "started"; readonly signInId: string }
  | { readonly type: "notice"; readonly notice: SignInNotice }
  /** This is the last frame. */
  | { readonly type: "settled"; readonly result: SignInResult };
