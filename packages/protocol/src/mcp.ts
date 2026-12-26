export type McpScope = "global" | "project";
export type McpServerStatus =
  | "disabled"
  | "connecting"
  | "connected"
  | "auth_required"
  | "failed"
  | "overridden";

export interface McpCapabilityCounts {
  readonly tools: number;
  readonly prompts: number;
  readonly resources: number;
  readonly resourceTemplates: number;
}

export interface McpServerSummary {
  readonly name: string;
  readonly scope: McpScope;
  readonly sourcePath: string;
  readonly enabled: boolean;
  readonly type: "local" | "remote";
  readonly status: McpServerStatus;
  readonly capabilityCounts: McpCapabilityCounts;
  /** True when this row is hidden by a project entry with the same name. */
  readonly shadowed?: boolean;
  readonly lastError?: string;
}

export interface McpToolDetail {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: unknown;
  readonly outputSchema?: unknown;
}

export interface McpPromptDetail {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly {
    readonly name: string;
    readonly description?: string;
    readonly required?: boolean;
  }[];
}

export interface McpResourceDetail {
  readonly uri: string;
  readonly name?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpResourceTemplateDetail {
  readonly uriTemplate: string;
  readonly name?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpRecentError {
  readonly message: string;
  readonly occurredAt?: string;
  readonly operation?: string;
}

export type McpServerConfig =
  | {
      readonly type: "local";
      readonly command: readonly string[];
      readonly cwd?: string;
      readonly environmentReferences?: Readonly<Record<string, string>>;
    }
  | {
      readonly type: "remote";
      readonly url: string;
      readonly oauth: boolean;
      readonly headers?: Readonly<Record<string, string>>;
    };

export interface McpServerDetail extends McpServerSummary {
  readonly config: McpServerConfig;
  readonly instructions?: string;
  readonly negotiatedCapabilities: readonly string[];
  readonly tools: readonly McpToolDetail[];
  readonly prompts: readonly McpPromptDetail[];
  readonly resources: readonly McpResourceDetail[];
  readonly resourceTemplates: readonly McpResourceTemplateDetail[];
  readonly recentErrors: readonly McpRecentError[];
}

export type McpMutationIntent =
  | {
      readonly type: "add-local";
      readonly scope: McpScope;
      readonly name: string;
      readonly command: readonly string[];
    }
  | {
      readonly type: "add-remote";
      readonly scope: McpScope;
      readonly name: string;
      readonly url: string;
      readonly oauth: boolean;
    }
  | {
      readonly type: "edit-local";
      readonly scope: McpScope;
      readonly name: string;
      readonly command: readonly string[];
    }
  | {
      readonly type: "edit-remote";
      readonly scope: McpScope;
      readonly name: string;
      readonly url: string;
      readonly oauth: boolean;
    }
  | {
      readonly type: "authenticate" | "logout" | "reconnect" | "remove";
      readonly scope: McpScope;
      readonly name: string;
    }
  | {
      readonly type: "set-enabled";
      readonly scope: McpScope;
      readonly name: string;
      readonly enabled: boolean;
    }
  | { readonly type: "reload" };

export interface McpMutationResult {
  readonly message: string;
  /** The runtime may already open this URL; the TUI still renders it as a copyable fallback. */
  readonly browserUrl?: string;
}
