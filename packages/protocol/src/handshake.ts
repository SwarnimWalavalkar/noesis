/** Raised whenever a change to this package would break a client built against the previous one. */
export const PROTOCOL_VERSION = 1;

/** The first thing a server tells a client. A client refuses a version it was not built for. */
export interface ProtocolHandshake {
  readonly protocolVersion: number;
}

export const PROTOCOL_HANDSHAKE: ProtocolHandshake = Object.freeze({ protocolVersion: PROTOCOL_VERSION });
