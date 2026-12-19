import type { AgentThinkingLevel } from "@noesis/agent-types";

export interface ModelRoute {
  readonly provider: string;
  readonly providerName?: string;
  readonly model: string;
  readonly name: string;
  readonly thinkingLevels: readonly AgentThinkingLevel[];
  readonly default: boolean;
  readonly allowsCustomModelIds: boolean;
}

export interface ProviderAuthStatus {
  readonly provider: string;
  readonly configured: boolean;
  readonly source: "oauth" | "stored-api-key" | "environment" | "none";
  readonly expired?: boolean;
}

export type ProviderAuthPrompt = {
  readonly signal?: AbortSignal;
} & (
  | {
      readonly type: "text";
      readonly message: string;
      readonly placeholder?: string;
    }
  | {
      readonly type: "secret";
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
    }
  | {
      readonly type: "manual_code";
      readonly message: string;
      readonly placeholder?: string;
    }
);

export type ProviderAuthEvent =
  | {
      readonly type: "info";
      readonly message: string;
      readonly links?: readonly {
        readonly url: string;
        readonly label?: string;
      }[];
    }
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

export interface ProviderAuthCallbacks {
  readonly signal?: AbortSignal;
  readonly prompt: (prompt: ProviderAuthPrompt) => Promise<string>;
  readonly notify: (event: ProviderAuthEvent) => void;
}
