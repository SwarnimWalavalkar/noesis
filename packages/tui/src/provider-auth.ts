import type {
  ClientRequest,
  NoesisClientPort,
  SignInNotice,
  SignInPrompt,
  SignInResult,
} from "@noesis/protocol";
import {
  Input,
  matchesKey,
  SelectList,
  type Component,
  type Focusable,
  type OverlayHandle,
  type SelectListTheme,
  type TUI,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { createConditionalObject } from "@noesis/domain";
import { retryWhile } from "./retry.ts";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";

interface AuthPromptBody extends Component {
  readonly handleInput: (data: string) => void;
  readonly clear: () => void;
}

interface AuthOverlay extends Component, Focusable {
  /** Rejects when the person cancels, or when the signal says the question no longer matters. */
  readonly prompt: (prompt: SignInPrompt, signal: AbortSignal) => Promise<string>;
  readonly notify: (event: SignInNotice) => void;
}

export interface TuiProviderAuthOrchestration {
  /** Signs in only when the provider has no usable credentials. */
  readonly ensure: (providerId: string, providerName: string) => Promise<boolean>;
  /**
   * Always runs the provider sign-in flow, replacing any stored credentials on success. Aborting the
   * signal leaves the sign-in, so a request it was for goes back to the other clients. Only the
   * person's own cancellation ends the request too.
   */
  readonly authenticate: (signIn: {
    readonly providerId: string;
    readonly providerName: string;
    readonly reason: string;
    /** The waiting request this sign-in is for. */
    readonly requestId?: string;
    readonly signal?: AbortSignal;
  }) => Promise<SignInResult>;
  readonly ownsKeyboardFocus: () => boolean;
  readonly dispose: () => void;
}

const SECRET_HINT = "Input hidden · enter continue · esc cancel";
const TEXT_HINT = "enter continue · esc cancel";
const SELECT_HINT = "↑/↓ move · enter select · esc cancel";

const padded = (text: string, width: number): string => {
  const bounded = elideText(text, Math.max(0, width));
  return `${bounded}${" ".repeat(Math.max(0, width - visibleWidth(bounded)))}`;
};

const row = (text: string, width: number, colorEnabled: boolean): string => {
  const boundedWidth = Math.max(12, Math.floor(width));
  const innerWidth = Math.max(0, boundedWidth - 4);
  return `${styled(colorEnabled, ANSI.dim, "│")} ${padded(text, innerWidth)} ${styled(colorEnabled, ANSI.dim, "│")}`;
};

const rule = (width: number, colorEnabled: boolean, top: boolean): string => {
  const boundedWidth = Math.max(12, Math.floor(width));
  return styled(
    colorEnabled,
    ANSI.dim,
    `${top ? "╭" : "╰"}${"─".repeat(Math.max(0, boundedWidth - 2))}${top ? "╮" : "╯"}`,
  );
};

function createMaskedInput(input: Input, colorEnabled: boolean): Component {
  return {
    invalidate: () => input.invalidate(),
    render(width) {
      const mask = "•".repeat([...input.getValue()].length);
      return [elideText(`${styled(colorEnabled, ANSI.dim, "> ")}${mask}`, Math.max(0, width))];
    },
  };
}

function createAuthOverlay(options: {
  readonly providerName: string;
  readonly reason: string;
  readonly theme: SelectListTheme;
  readonly colorEnabled: boolean;
  readonly requestRender: () => void;
  readonly openUrl?: (url: string) => Promise<void>;
  readonly abort: () => void;
}): AuthOverlay {
  const notes: string[] = [options.reason];
  let focused = false;
  let question: string | undefined;
  let hint = "Preparing authentication · esc cancel";
  let body: AuthPromptBody | undefined;
  let rejectPrompt: ((cause: Error) => void) | undefined;

  const clearBody = (): void => {
    body?.clear();
    body = undefined;
    rejectPrompt = undefined;
    question = undefined;
    hint = "Finishing authentication · esc cancel";
    options.requestRender();
  };

  const cancel = (): void => {
    const reject = rejectPrompt;
    clearBody();
    reject?.(new Error("Provider authentication was cancelled."));
    options.abort();
  };

  const prompt = (next: SignInPrompt, signal: AbortSignal): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      clearBody();
      const placeholder = "placeholder" in next ? next.placeholder : undefined;
      question = `${next.message}${placeholder ? ` (${placeholder})` : ""}`;
      rejectPrompt = reject;
      let settled = false;
      const settle = (value: string): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", abort);
        clearBody();
        resolve(value);
      };
      const abort = (): void => {
        if (settled) return;
        settled = true;
        clearBody();
        reject(new Error("Provider authentication was cancelled."));
      };
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
      if (next.type === "select") {
        const list = new SelectList(
          next.options.map((option) =>
            createConditionalObject({
              value: option.id,
              label: option.label,
            } as const)
              .addOptional(option.description ? { description: option.description } : undefined)
              .finish(),
          ),
          Math.max(1, Math.min(8, next.options.length)),
          options.theme,
          { minPrimaryColumnWidth: 18, maxPrimaryColumnWidth: 48 },
        );
        const preferred = next.options.findIndex((option) =>
          option.label.toLowerCase().includes("(default)"),
        );
        if (preferred >= 0) list.setSelectedIndex(preferred);
        list.onSelect = (selected) => settle(selected.value);
        hint = SELECT_HINT;
        body = {
          render: (width) => list.render(width),
          invalidate: () => list.invalidate(),
          handleInput: (data) => list.handleInput(data),
          clear: () => undefined,
        };
      } else {
        const input = new Input();
        input.onSubmit = settle;
        const masked = next.type === "secret";
        hint = masked ? SECRET_HINT : TEXT_HINT;
        body = {
          render: (width) =>
            masked ? createMaskedInput(input, options.colorEnabled).render(width) : input.render(width),
          invalidate: () => input.invalidate(),
          handleInput: (data) => input.handleInput(data),
          clear: () => input.setValue(""),
        };
        input.focused = focused;
      }
      options.requestRender();
    });

  const notify = (event: SignInNotice): void => {
    if (event.type === "auth_url") {
      notes.push(
        options.openUrl ? "Opening your browser to finish sign-in." : "Finish sign-in in your browser.",
      );
      notes.push(`Sign-in URL: ${event.url}`);
      if (event.instructions) notes.push(event.instructions);
      if (options.openUrl) void options.openUrl(event.url).catch(() => undefined);
    } else if (event.type === "device_code") {
      notes.push(`Verification URL: ${event.verificationUri}`);
      notes.push(`Device code: ${event.userCode}`);
    } else {
      notes.push(event.message);
      if (event.type === "info")
        for (const link of event.links ?? []) notes.push(`${link.label ?? "More information"}: ${link.url}`);
    }
    options.requestRender();
  };

  return {
    get focused() {
      return focused;
    },
    set focused(value: boolean) {
      focused = value;
    },
    prompt,
    notify,
    handleInput(data) {
      if (matchesKey(data, "escape")) {
        cancel();
        return;
      }
      body?.handleInput(data);
    },
    invalidate: () => body?.invalidate(),
    render(width) {
      const boundedWidth = Math.max(12, Math.floor(width));
      const innerWidth = Math.max(1, boundedWidth - 4);
      const lines = [
        rule(boundedWidth, options.colorEnabled, true),
        row(
          styled(
            options.colorEnabled,
            `${ANSI.bold}${ANSI.cyan}`,
            `AUTHENTICATE · ${safeTerminalText(options.providerName)}`,
          ),
          boundedWidth,
          options.colorEnabled,
        ),
        row("", boundedWidth, options.colorEnabled),
      ];
      for (const note of notes.slice(-5))
        for (const line of wrapTextWithAnsi(safeTerminalText(note), innerWidth))
          lines.push(row(styled(options.colorEnabled, ANSI.dim, line), boundedWidth, options.colorEnabled));
      if (question) {
        lines.push(row("", boundedWidth, options.colorEnabled));
        for (const [index, line] of wrapTextWithAnsi(safeTerminalText(question), innerWidth).entries())
          lines.push(
            row(
              styled(options.colorEnabled, ANSI.bold, `${index === 0 ? "› " : "  "}${line}`),
              boundedWidth,
              options.colorEnabled,
            ),
          );
      }
      if (body)
        for (const line of body.render(innerWidth)) lines.push(row(line, boundedWidth, options.colorEnabled));
      lines.push(row("", boundedWidth, options.colorEnabled));
      lines.push(row(styled(options.colorEnabled, ANSI.dim, hint), boundedWidth, options.colorEnabled));
      lines.push(rule(boundedWidth, options.colorEnabled, false));
      return lines;
    },
  };
}

export function createTuiProviderAuthOrchestration(options: {
  readonly runtime: NoesisClientPort;
  readonly tui: TUI;
  readonly theme: SelectListTheme;
  readonly colorEnabled: boolean;
  readonly openUrl?: ((url: string) => Promise<void>) | undefined;
}): TuiProviderAuthOrchestration {
  let handle: OverlayHandle | undefined;
  let active:
    | {
        readonly providerId: string;
        readonly promise: Promise<SignInResult>;
        readonly leave: () => void;
      }
    | undefined;

  const authenticate: TuiProviderAuthOrchestration["authenticate"] = async ({
    providerId,
    providerName,
    reason,
    requestId,
    signal,
  }) => {
    while (active && !signal?.aborted) await active.promise;
    if (signal?.aborted) return { status: "cancelled" };
    const { runtime } = options;
    const outcome = Promise.withResolvers<SignInResult>();
    let signInId: string | undefined;
    let stopFollowing = (): void => undefined;
    let settled = false;
    const settle = (result: SignInResult): void => {
      if (settled) return;
      settled = true;
      stopFollowing();
      signal?.removeEventListener("abort", leave);
      handle?.hide();
      handle = undefined;
      active = undefined;
      options.tui.requestRender();
      outcome.resolve(result);
    };
    const leave = (): void => settle({ status: "cancelled" });
    const followSignIn = (shownOverlay: AuthOverlay): (() => void) => {
      const answered = new Set<string>();
      let waiting: readonly Extract<ClientRequest, { readonly kind: "sign-in-prompt" }>[] = [];
      let asking: { readonly requestId: string; readonly controller: AbortController } | undefined;
      const askNext = (): void => {
        const mine = waiting.filter((request) => request.signInPrompt.signInId === signInId);
        if (asking && !mine.some(({ requestId: id }) => id === asking?.requestId)) {
          const { controller } = asking;
          asking = undefined;
          controller.abort();
        }
        const next = mine.find(({ requestId: id }) => !answered.has(id));
        if (settled || asking || !next) return;
        const promptId = next.requestId;
        const current = { requestId: promptId, controller: new AbortController() };
        asking = current;
        void shownOverlay.prompt(next.signInPrompt.prompt, current.controller.signal).then(
          async (value) => {
            if (asking === current) asking = undefined;
            answered.add(promptId);
            askNext();
            const heard = await retryWhile(
              () => !settled && waiting.some((request) => request.requestId === promptId),
              async () =>
                await runtime.answerRequest(promptId, {
                  kind: "sign-in-prompt",
                  result: { action: "accept", value },
                }),
            );
            if (heard?.status === "invalid") {
              shownOverlay.notify({ type: "info", message: heard.message });
              answered.delete(promptId);
            }
            askNext();
          },
          // Cancelled by the person, which ends the sign-in, or settled by the runtime.
          () => undefined,
        );
      };
      const stopSignIn = runtime.signIn(
        createConditionalObject({ kind: "provider", providerId } as const)
          .addOptional(requestId === undefined ? undefined : { requestId })
          .finish(),
        (frame) => {
          if (frame.type === "started") {
            signInId = frame.signInId;
            askNext();
          } else if (frame.type === "notice") shownOverlay.notify(frame.notice);
          else settle(frame.result);
        },
      );
      const stopRequests = runtime.followRequests((pending) => {
        waiting = pending.filter((request) => request.kind === "sign-in-prompt");
        askNext();
      });
      return () => {
        stopRequests();
        asking?.controller.abort();
        stopSignIn();
      };
    };
    const overlay = createAuthOverlay(
      createConditionalObject({
        providerName,
        reason,
        theme: options.theme,
        colorEnabled: options.colorEnabled,
        requestRender: () => options.tui.requestRender(),
        abort: () => {
          if (signInId === undefined) return leave();
          // Closing the stream first would look like this client left, not like the person cancelled.
          const stop = stopFollowing;
          stopFollowing = () => undefined;
          void runtime
            .cancelSignIn(signInId)
            .catch(() => undefined)
            .finally(stop);
          leave();
        },
      } as const)
        .addOptional(options.openUrl ? { openUrl: options.openUrl } : undefined)
        .finish(),
    );
    handle = options.tui.showOverlay(overlay, {
      anchor: "center",
      width: "88%",
      maxHeight: "90%",
      margin: 1,
    });
    handle.focus();
    active = { providerId, promise: outcome.promise, leave };
    signal?.addEventListener("abort", leave, { once: true });
    stopFollowing = followSignIn(overlay);
    if (settled) stopFollowing();
    return await outcome.promise;
  };

  async function ensure(providerId: string, providerName: string): Promise<boolean> {
    const status = await options.runtime.providerAuthStatus(providerId);
    if (status.configured) return true;
    if (active && active.providerId !== providerId) {
      // Another provider is signing in; wait for it, then recheck this one before prompting.
      await active.promise;
      return await ensure(providerId, providerName);
    }
    if (active) handle?.focus();
    const result = await (active?.promise ??
      authenticate({
        providerId,
        providerName,
        reason: `${providerName} needs authentication before the new session starts.`,
      }));
    if (result.status === "failed")
      throw new Error(`${providerName} authentication failed: ${safeTerminalText(result.error)}`);
    return result.status === "completed";
  }

  return Object.freeze({
    ensure,
    authenticate,
    ownsKeyboardFocus: () => Boolean(handle?.isFocused()),
    dispose: () => active?.leave(),
  });
}
