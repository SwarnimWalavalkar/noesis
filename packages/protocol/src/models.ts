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
