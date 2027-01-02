import { connectToServer } from "@noesis/client";
import { SURFACE_ENVIRONMENT, SURFACE_UNUSABLE_EXIT_CODE, hasErrorCode } from "@noesis/protocol";
import { isJsonObject, readJson, type JsonObject } from "./json.ts";
import { hasFailure, surfaceError, type SurfacePlatform } from "./platform.ts";
import { serveSurface } from "./serve.ts";

/** What a surface's program is started with. */
export interface SurfaceStart {
  /** The name of the surface, which is the name of its integration. */
  readonly name: string;
  /** The settings of its integration. */
  readonly settings: JsonObject;
}

const EXIT_FAILED = 1;

function readStart(): SurfaceStart & { readonly socket: string } {
  const need = (variable: string): string => {
    const value = process.env[variable];
    if (value === undefined || value === "")
      throw surfaceError(
        `${variable} is not set. The Noesis server starts this program and sets it. Do not start it by hand.`,
        "unusable",
      );
    return value;
  };
  const socket = need(SURFACE_ENVIRONMENT.socket);
  const name = need(SURFACE_ENVIRONMENT.name);
  const settings = readJson(process.env[SURFACE_ENVIRONMENT.settings] ?? "{}");
  if (!isJsonObject(settings))
    throw surfaceError(`${SURFACE_ENVIRONMENT.settings} is not a JSON object.`, "unusable");
  return { socket, name, settings };
}

/**
 * Runs a chat surface as the program that the Noesis server starts, until it is told to end.
 * `create` makes the platform from the settings, and throws an `unusable` `surfaceError` when it lacks something.
 * The process ends with the code 78 when it cannot work as it is installed, so the server leaves it.
 */
export async function runSurface(create: (start: SurfaceStart) => Promise<SurfacePlatform>): Promise<never> {
  const ending = new AbortController();
  for (const signal of ["SIGTERM", "SIGINT"] as const) process.once(signal, () => ending.abort());
  try {
    const start = readStart();
    const connection = await connectToServer(start.socket);
    if (!connection) throw new Error(`No Noesis server listens on ${start.socket}.`);
    try {
      const platform = await create(start);
      await serveSurface({ name: start.name, port: connection.port, platform, signal: ending.signal });
    } finally {
      connection.close();
    }
  } catch (cause) {
    const unusable = hasFailure(cause, "unusable") || hasErrorCode(cause, "version-mismatch");
    console.error(cause instanceof Error ? cause.message : String(cause));
    process.exit(unusable ? SURFACE_UNUSABLE_EXIT_CODE : EXIT_FAILED);
  }
  process.exit(0);
}
