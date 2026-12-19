import { createConditionalObject } from "@noesis/domain";
import type { TUI } from "@earendil-works/pi-tui";
import type { NoesisClientPort } from "@noesis/protocol";
import {
  createTuiInteractionPresenter,
  presentClientRequests,
  type TuiInteractionPresenter,
} from "./interaction.ts";

export interface TuiInteractionOrchestration {
  readonly ownsKeyboardFocus: () => boolean;
  readonly dispose: () => void;
}

/** Presents the runtime's waiting requests in the mounted TUI. */
export function createTuiInteractionOrchestration(options: {
  readonly runtime: Pick<NoesisClientPort, "followRequests" | "answerRequest">;
  readonly tui: TUI;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  readonly currentSessionId: () => string | undefined;
  readonly openUrl?: (url: string) => Promise<void>;
  readonly authenticateProvider: TuiInteractionPresenter["presentProviderAuthentication"];
}): TuiInteractionOrchestration {
  let active = false;
  // SAFETY: The surrounding typed boundary establishes this representation before it is consumed.
  const stop = presentClientRequests(
    options.runtime,
    createTuiInteractionPresenter(
      createConditionalObject({
        tui: options.tui,
        colorEnabled: options.colorEnabled,
        height: options.height,
        currentSessionId: options.currentSessionId,
        authenticateProvider: options.authenticateProvider,
      } as const)
        .addOptional(options.openUrl ? { openUrl: options.openUrl } : undefined)
        .add({
          onActiveChange: (next: boolean) => {
            active = next;
          },
        } as const)
        .finish(),
    ),
  );
  return Object.freeze({
    ownsKeyboardFocus: () => active,
    dispose: stop,
  });
}
