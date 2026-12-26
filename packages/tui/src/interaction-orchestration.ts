import { createConditionalObject } from "@noesis/domain";
import type { TUI } from "@earendil-works/pi-tui";
import type { NoesisClientPort } from "@noesis/protocol";
import {
  createTuiInteractionPresenter,
  presentClientRequests,
  type TuiInteractionPresenter,
  type WaitingAction,
} from "./interaction.ts";

export interface TuiInteractionOrchestration {
  readonly ownsKeyboardFocus: () => boolean;
  /** Actions that wait for approval, oldest first. */
  readonly waitingActions: () => readonly WaitingAction[];
  /** Opens the oldest waiting action. False when none waits. */
  readonly reviewAction: () => boolean;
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
  let waiting: readonly WaitingAction[] = [];
  let review = (): void => undefined;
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
          onWaitingActions: (actions: readonly WaitingAction[], open: () => void) => {
            waiting = actions;
            review = open;
            options.tui.requestRender();
          },
        } as const)
        .finish(),
    ),
  );
  return Object.freeze({
    ownsKeyboardFocus: () => active,
    waitingActions: () => waiting,
    reviewAction() {
      review();
      return waiting.length > 0;
    },
    dispose: stop,
  });
}
