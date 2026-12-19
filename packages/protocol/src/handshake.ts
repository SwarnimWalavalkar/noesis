import type { RuntimeAgentDefaults } from "./sessions.ts";

/** Raised whenever a change to this package would break a client built against the previous one. */
export const PROTOCOL_VERSION = 1;

/**
 * The first thing a server tells a client: its version and the facts that never change while it
 * runs. A client refuses a version it was not built for.
 */
export interface ProtocolHandshake {
  readonly protocolVersion: number;
  /** New each time a runtime starts, so a client can tell a restart from a lost connection. */
  readonly instanceId: string;
  readonly home: string;
  readonly agentName: string;
  readonly agentDefaults: RuntimeAgentDefaults;
}
