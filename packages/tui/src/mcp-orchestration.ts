import { createConditionalObject } from "@noesis/domain";
import type { NoesisClientPort } from "@noesis/protocol";
import type { OverlayHandle, TUI } from "@earendil-works/pi-tui";
import { createMcpManagerOverlay, type McpManagerOverlay } from "./mcp-manager.ts";
export interface TuiMcpOrchestration {
  /** Shows the servers of the project the session works in. */
  readonly openManager: (sessionId: string) => void;
  readonly ownsKeyboardFocus: () => boolean;
  readonly dispose: () => Promise<void>;
}
export function createTuiMcpOrchestration(options: {
  readonly runtime: NoesisClientPort;
  readonly tui: TUI;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  readonly mutationsEnabled: () => boolean;
  readonly openUrl?: ((url: string) => Promise<void>) | undefined;
}): TuiMcpOrchestration {
  let managerHandle: OverlayHandle | undefined;
  let managerOverlay: McpManagerOverlay | undefined;
  let disposePromise: Promise<void> | undefined;
  const closeManager = async (): Promise<void> => {
    const overlay = managerOverlay;
    managerOverlay = undefined;
    managerHandle?.hide();
    managerHandle = undefined;
    options.tui.requestRender();
    await overlay?.dispose();
  };
  return Object.freeze({
    openManager(sessionId: string) {
      if (managerHandle) {
        managerHandle.focus();
        return;
      }
      managerOverlay = createMcpManagerOverlay(
        createConditionalObject({
          runtime: options.runtime,
          sessionId,
          colorEnabled: options.colorEnabled,
          height: options.height,
          mutationsEnabled: options.mutationsEnabled,
          requestRender: () => options.tui.requestRender(),
          close: () => void closeManager(),
        })
          .addOptional(options.openUrl ? { openUrl: options.openUrl } : undefined)
          .finish(),
      );
      managerHandle = options.tui.showOverlay(managerOverlay, {
        anchor: "center",
        width: "92%",
        maxHeight: "90%",
        margin: 1,
      });
    },
    ownsKeyboardFocus: () => Boolean(managerHandle?.isFocused()),
    dispose() {
      disposePromise ??= closeManager();
      return disposePromise;
    },
  });
}
