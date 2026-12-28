import type { McpScope, McpServerStatus } from "./mcp.ts";

export type IntegrationSettingType = "string" | "number" | "boolean" | "string[]";
export type IntegrationSettingValue = string | number | boolean | readonly string[];

/** One setting that an integration offers, with the value that counts now. */
export interface IntegrationSetting {
  readonly key: string;
  readonly type: IntegrationSettingType;
  readonly description: string;
  /** Null when neither the user nor the integration gives one. */
  readonly value: IntegrationSettingValue | null;
  /** False when the value is the default of the integration. */
  readonly isSet: boolean;
}

/** Reads what a person typed for a setting. A list is separated by commas. */
export function parseIntegrationSetting(type: IntegrationSettingType, text: string): IntegrationSettingValue {
  const value = text.trim();
  if (type === "string") return value;
  if (type === "string[]")
    return value
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0);
  if (type === "number") {
    const number = Number(value);
    if (value.length === 0 || !Number.isFinite(number)) throw new Error(`${value} is not a number.`);
    return number;
  }
  if (value !== "true" && value !== "false") throw new Error(`Write true or false, not ${value}.`);
  return value === "true";
}

export interface IntegrationServer {
  readonly name: string;
  /** The address, or the command with its arguments. */
  readonly runs: string;
  /**
   * `overridden` means that another server of the same name is used in its place, and `waiting` that
   * its folder came since the last turn, so that the next one takes it up.
   */
  readonly status: McpServerStatus | "waiting";
  readonly tools: number;
  readonly lastError: string | null;
}

/** A folder that groups skills, MCP servers, Programs, and a surface. */
export interface IntegrationSummary {
  readonly name: string;
  readonly description: string;
  readonly scope: McpScope;
  /** Names it in a change. */
  readonly directory: string;
  readonly enabled: boolean;
  readonly skills: readonly string[];
  readonly programs: readonly string[];
  readonly servers: readonly IntegrationServer[];
  /** The program that the server runs for it to reach the user somewhere else, if it brings one. */
  readonly surface?: { readonly runs: string; readonly description: string };
  readonly settings: readonly IntegrationSetting[];
  readonly problem: string | null;
}

export interface IntegrationList {
  readonly installed: readonly IntegrationSummary[];
  /** Those that come with Noesis and are not installed. */
  readonly available: readonly { readonly name: string; readonly description: string }[];
  readonly project: {
    readonly directory: string;
    /** Until it is trusted, nothing in the project's own integrations is used. */
    readonly trusted: boolean;
  };
}

export type IntegrationChange =
  /** Only one that comes with Noesis. */
  | { readonly type: "install"; readonly name: string }
  | {
      readonly type: "configure";
      readonly directory: string;
      readonly enabled?: boolean;
      /** Null goes back to the default. */
      readonly settings?: Readonly<Record<string, IntegrationSettingValue | null>>;
    }
  /** Only a global one. A project's own belongs to its files. */
  | { readonly type: "remove"; readonly directory: string };
