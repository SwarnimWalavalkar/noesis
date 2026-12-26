import type { ModelRoute, NoesisClientPort } from "@noesis/protocol";
import type { SelectListTheme, TUI } from "@earendil-works/pi-tui";
import type { TuiInteractionPresenter } from "./interaction.ts";
import { createTuiProviderAuthOrchestration } from "./provider-auth.ts";
import { createTuiProviderPickerOrchestration } from "./provider-picker.ts";
import { createTuiRoutePickerOrchestration } from "./route-picker.ts";
import { createTuiSessionPickerOrchestration } from "./session-picker.ts";
import { createTuiTriggersOrchestration } from "./triggers-view.ts";

export function createTuiSelectionOrchestration(options: {
  readonly runtime: NoesisClientPort;
  readonly tui: TUI;
  readonly theme: SelectListTheme;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  readonly currentTrailId: () => string | undefined;
  readonly directory?: string | undefined;
  readonly openUrl?: ((url: string) => Promise<void>) | undefined;
  readonly editFile?: ((path: string) => Promise<string | undefined>) | undefined;
}) {
  let disposed = false;
  let routes: readonly ModelRoute[] = [];
  /** Opens a picker over the current routes, unless the TUI closed while they were loading. */
  const withRoutes =
    <Intent, Selection>(select: (intent: Intent) => Promise<Selection | undefined>) =>
    async (intent: Intent): Promise<Selection | undefined> => {
      routes = await options.runtime.listModelRoutes();
      return disposed ? undefined : await select(intent);
    };
  const route = createTuiRoutePickerOrchestration({
    routes: () => routes,
    refreshRoutes: options.runtime.refreshModelRoutes,
    tui: options.tui,
    colorEnabled: options.colorEnabled,
    height: options.height,
  });
  const auth = createTuiProviderAuthOrchestration({
    runtime: options.runtime,
    tui: options.tui,
    theme: options.theme,
    colorEnabled: options.colorEnabled,
    openUrl: options.openUrl,
  });
  const provider = createTuiProviderPickerOrchestration({
    runtime: options.runtime,
    routes: () => routes,
    tui: options.tui,
    theme: options.theme,
    colorEnabled: options.colorEnabled,
    height: options.height,
  });
  const session = createTuiSessionPickerOrchestration({
    runtime: options.runtime,
    tui: options.tui,
    theme: options.theme,
    colorEnabled: options.colorEnabled,
    height: options.height,
    currentTrailId: options.currentTrailId,
    directory: options.directory,
  });
  const triggers = createTuiTriggersOrchestration(options);
  return Object.freeze({
    selectRoute: withRoutes(route.select),
    selectProvider: withRoutes(provider.select),
    ensureProviderAuthenticated: auth.ensure,
    presentProviderAuthentication: ((request, requestId) => {
      const controller = new AbortController();
      return {
        result: auth
          .authenticate({ ...request, requestId, signal: controller.signal })
          .then(({ status }) => (status === "cancelled" ? { action: "cancel" } : undefined)),
        cancel: () => controller.abort(),
      };
    }) satisfies TuiInteractionPresenter["presentProviderAuthentication"],
    selectSession: session.select,
    openTriggers: triggers.open,
    ownsKeyboardFocus: () =>
      route.ownsKeyboardFocus() ||
      provider.ownsKeyboardFocus() ||
      auth.ownsKeyboardFocus() ||
      session.ownsKeyboardFocus() ||
      triggers.ownsKeyboardFocus(),
    dispose() {
      disposed = true;
      route.dispose();
      provider.dispose();
      auth.dispose();
      session.dispose();
      triggers.dispose();
    },
  });
}
