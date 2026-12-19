import type {
  ClientRequest,
  ElicitationValue,
  FormElicitationRequest,
  FormElicitationResult,
  FormField,
  NoesisClientPort,
  ProviderAuthenticationRequest,
  ProviderAuthenticationResult,
  RequestAnswer,
  UrlElicitationRequest,
  UrlElicitationResult,
} from "@noesis/protocol";
import {
  Input,
  matchesKey,
  type Component,
  type OverlayHandle,
  type TUI,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
  validateMultiselectField,
  validateNumberField,
  validateTextField,
} from "./elicitation-validation.ts";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";

const safeInteractionScalar = (text: string): string =>
  safeTerminalText(text).replaceAll("\t", " ").replaceAll("\n", " ");

const urlDomain = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "unknown";
  }
};

export interface PresentedInteraction<T> {
  readonly result: Promise<T>;
  readonly cancel: () => void;
}

export interface TuiInteractionPresenter {
  readonly presentForm: (request: FormElicitationRequest) => PresentedInteraction<FormElicitationResult>;
  readonly presentUrl: (request: UrlElicitationRequest) => PresentedInteraction<UrlElicitationResult>;
  readonly presentProviderAuthentication: (
    request: ProviderAuthenticationRequest,
  ) => PresentedInteraction<ProviderAuthenticationResult>;
}

function presentRequest(
  presenter: TuiInteractionPresenter,
  request: ClientRequest,
): PresentedInteraction<RequestAnswer> {
  if (request.kind === "form") {
    const shown = presenter.presentForm(request.form);
    return {
      result: shown.result.then(
        (result) => ({ kind: "form", result }),
        () => ({ kind: "form", result: { action: "cancel" } }),
      ),
      cancel: shown.cancel,
    };
  }
  if (request.kind === "url") {
    const shown = presenter.presentUrl(request.url);
    return {
      result: shown.result.then(
        (result) => ({ kind: "url", result }),
        () => ({ kind: "url", result: { action: "cancel" } }),
      ),
      cancel: shown.cancel,
    };
  }
  const shown = presenter.presentProviderAuthentication(request.signIn);
  return {
    result: shown.result.then(
      (result) => ({ kind: "provider-sign-in", result }),
      () => ({ kind: "provider-sign-in", result: { action: "cancel" } }),
    ),
    cancel: shown.cancel,
  };
}

/**
 * Shows the runtime's waiting requests one at a time, oldest first, and sends back the answers.
 * A request settled elsewhere closes here. Stopping closes the open one but leaves it waiting,
 * because another client may still answer it.
 */
export function presentClientRequests(
  port: Pick<NoesisClientPort, "followRequests" | "answerRequest">,
  presenter: TuiInteractionPresenter,
): () => void {
  let waiting: readonly ClientRequest[] = [];
  let shown: { readonly requestId: string; readonly close: () => void; answered: boolean } | undefined;
  let stopped = false;

  const showNext = (): void => {
    const request = waiting[0];
    if (stopped || shown || !request) return;
    const presented = presentRequest(presenter, request);
    const current = { requestId: request.requestId, close: presented.cancel, answered: false };
    shown = current;
    void presented.result
      .then(async (answer) => {
        if (shown !== current) return;
        current.answered = true;
        await port.answerRequest(request.requestId, answer);
      })
      .catch(() => undefined)
      .then(() => {
        // Still shown means the answer never settled the request, so ask again.
        if (shown !== current) return;
        shown = undefined;
        showNext();
      });
  };

  const unfollow = port.followRequests((pending) => {
    waiting = pending;
    const current = shown;
    if (current && !pending.some(({ requestId }) => requestId === current.requestId)) {
      shown = undefined;
      if (!current.answered) current.close();
    }
    showNext();
  });

  return () => {
    if (stopped) return;
    stopped = true;
    unfollow();
    const current = shown;
    shown = undefined;
    current?.close();
  };
}

interface ElicitationOverlay extends Component {
  readonly cancel: () => void;
}

function createFormOverlay(
  request: FormElicitationRequest,
  options: {
    readonly colorEnabled: boolean;
    readonly height: () => number;
    readonly requestRender: () => void;
    readonly settle: (result: FormElicitationResult) => void;
  },
): ElicitationOverlay {
  const values: Record<string, ElicitationValue> = {};
  let fieldIndex = 0;
  let choiceIndex = 0;
  let multiSelected = new Set<string>();
  let input: Input | undefined;
  let error: string | undefined;
  let settled = false;

  const field = (): FormField | undefined => request.fields[fieldIndex];
  const resetFieldSelection = (): void => {
    const current = field();
    choiceIndex =
      current?.type === "boolean"
        ? current.defaultValue === false
          ? 1
          : 0
        : current?.type === "select" && current.defaultValue !== undefined
          ? current.choices.findIndex((choice) => choice.value === current.defaultValue)
          : current?.type === "select" && !current.required
            ? -1
            : 0;
    const choices = new Set(current?.type === "multiselect" ? current.choices.map(({ value }) => value) : []);
    multiSelected = new Set(
      current?.type === "multiselect" ? current.defaultValue?.filter((value) => choices.has(value)) : [],
    );
  };
  const createInput = (): void => {
    const current = field();
    if (
      !current ||
      current.type === "boolean" ||
      current.type === "select" ||
      current.type === "multiselect"
    ) {
      input = undefined;
      return;
    }
    const next = new Input();
    next.focused = true;
    const initial = current.defaultValue === undefined ? "" : String(current.defaultValue);
    next.setValue(safeInteractionScalar(initial));
    if (initial) next.handleInput("\u0005");
    next.onSubmit = (value) => acceptValue(value);
    input = next;
  };

  const finish = (result: FormElicitationResult): void => {
    if (settled) return;
    settled = true;
    options.settle(result);
  };

  const advance = (): void => {
    fieldIndex += 1;
    resetFieldSelection();
    error = undefined;
    if (fieldIndex >= request.fields.length) {
      finish({ action: "accept", values: Object.freeze({ ...values }) });
      return;
    }
    createInput();
    options.requestRender();
  };

  const acceptValue = (raw?: string): void => {
    const current = field();
    if (!current) {
      finish({ action: "accept", values: Object.freeze({ ...values }) });
      return;
    }
    if (current.type === "boolean") {
      values[current.name] = choiceIndex === 0;
      advance();
      return;
    }
    if (current.type === "select") {
      if (choiceIndex < 0 && !current.required) {
        advance();
        return;
      }
      const selected = current.choices[choiceIndex];
      if (!selected) {
        if (!current.required) {
          advance();
          return;
        }
        error = "This field has no available choices.";
        options.requestRender();
        return;
      }
      values[current.name] = selected.value;
      advance();
      return;
    }
    if (current.type === "multiselect") {
      const validationError = validateMultiselectField(current, multiSelected.size);
      if (validationError) {
        error = validationError;
        options.requestRender();
        return;
      }
      values[current.name] = Object.freeze(
        current.choices.filter((choice) => multiSelected.has(choice.value)).map((choice) => choice.value),
      );
      advance();
      return;
    }
    const value = (raw ?? input?.getValue() ?? "").trim();
    if (current.required && !value) {
      error = `${current.label} is required.`;
      options.requestRender();
      return;
    }
    if (current.type === "number") {
      const number = Number(value);
      if (!value || !Number.isFinite(number)) {
        if (!value && !current.required) {
          advance();
          return;
        }
        error = `${current.label} must be a number.`;
        options.requestRender();
        return;
      }
      const validationError = validateNumberField(current, number);
      if (validationError) {
        error = validationError;
        options.requestRender();
        return;
      }
      values[current.name] = number;
    } else if (value || current.required) {
      const validationError = validateTextField(current, value);
      if (validationError) {
        error = validationError;
        options.requestRender();
        return;
      }
      values[current.name] = value;
    }
    advance();
  };

  resetFieldSelection();
  createInput();

  return {
    cancel: () => finish({ action: "cancel" }),
    invalidate() {},
    handleInput(data) {
      if (matchesKey(data, "escape")) return finish({ action: "cancel" });
      if (matchesKey(data, "ctrl+d")) return finish({ action: "decline" });
      const current = field();
      if (!current) return acceptValue();
      if (current.type === "boolean" || current.type === "select" || current.type === "multiselect") {
        const first = current.type === "select" && !current.required ? -1 : 0;
        const last = current.type === "boolean" ? 1 : Math.max(first, current.choices.length - 1);
        if (matchesKey(data, "up")) choiceIndex = Math.max(first, choiceIndex - 1);
        else if (matchesKey(data, "down")) choiceIndex = Math.min(last, choiceIndex + 1);
        else if (current.type === "multiselect" && matchesKey(data, "space")) {
          const selected = current.choices[choiceIndex];
          if (!selected) return;
          if (multiSelected.has(selected.value)) multiSelected.delete(selected.value);
          else multiSelected.add(selected.value);
          error = undefined;
        } else if (matchesKey(data, "enter")) return acceptValue();
        else return;
        options.requestRender();
        return;
      }
      input?.handleInput(data);
    },
    render(outerWidth) {
      const width = Math.max(16, outerWidth - 4);
      const current = field();
      const title = `${safeInteractionScalar(request.source)} · ${safeInteractionScalar(request.title)}`;
      const message = wrapTextWithAnsi(safeTerminalText(request.message), width);
      const description = current?.description
        ? wrapTextWithAnsi(safeTerminalText(current.description), width)
        : [];
      const choices =
        current?.type === "boolean"
          ? ["Yes", "No"]
          : current?.type === "select"
            ? [
                ...(!current.required ? ["Skip"] : []),
                ...current.choices.map((choice) => safeInteractionScalar(choice.label)),
              ]
            : current?.type === "multiselect"
              ? current.choices.map((choice) => safeInteractionScalar(choice.label))
              : [];
      const control =
        choices.length > 0
          ? choices.map(
              (choice, index) =>
                `${styled(options.colorEnabled, index === choiceIndex + (current?.type === "select" && !current.required ? 1 : 0) ? `${ANSI.bold}${ANSI.cyan}` : ANSI.dim, index === choiceIndex + (current?.type === "select" && !current.required ? 1 : 0) ? "›" : " ")} ${
                  current?.type === "multiselect"
                    ? `${multiSelected.has(current.choices[index]?.value ?? "") ? "[x]" : "[ ]"} ${choice}`
                    : choice
                }`,
            )
          : input
            ? current?.type === "secret"
              ? [`> ${"•".repeat([...input.getValue()].length)}`]
              : input.render(width)
            : [];
      const body = [
        ...message,
        "",
        ...(current
          ? [
              `${String(fieldIndex + 1)}/${String(request.fields.length)} · ${safeInteractionScalar(current.label)}${"required" in current && current.required ? " *" : ""}`,
              ...description,
              "",
              ...control,
            ]
          : ["No information requested."]),
        ...(error ? ["", styled(options.colorEnabled, ANSI.red, safeTerminalText(error))] : []),
      ];
      const maxBody = Math.max(1, options.height() - 7);
      return [
        styled(options.colorEnabled, ANSI.dim, `╭─ ${"─".repeat(Math.max(0, outerWidth - 4))}╮`),
        elideText(`│ ${styled(options.colorEnabled, `${ANSI.bold}${ANSI.cyan}`, title)}`, outerWidth),
        ...body.slice(-maxBody).map((line) => elideText(`│ ${line}`, outerWidth)),
        elideText(
          `│ ${styled(
            options.colorEnabled,
            ANSI.dim,
            current?.type === "multiselect"
              ? "↑/↓ move · space toggle · enter continue · ctrl+d decline · esc cancel"
              : choices.length > 0
                ? "↑/↓ move · enter continue · ctrl+d decline · esc cancel"
                : "enter continue · ctrl+d decline · esc cancel",
          )}`,
          outerWidth,
        ),
        styled(options.colorEnabled, ANSI.dim, `╰─ ${"─".repeat(Math.max(0, outerWidth - 4))}╯`),
      ];
    },
  };
}

function createUrlOverlay(
  request: UrlElicitationRequest,
  options: {
    readonly colorEnabled: boolean;
    readonly height: () => number;
    readonly settle: (result: UrlElicitationResult) => void;
  },
): ElicitationOverlay {
  let settled = false;
  const finish = (result: UrlElicitationResult): void => {
    if (settled) return;
    settled = true;
    options.settle(result);
  };
  return {
    cancel: () => finish({ action: "cancel" }),
    invalidate() {},
    handleInput(data) {
      if (matchesKey(data, "escape")) finish({ action: "cancel" });
      else if (matchesKey(data, "ctrl+d")) finish({ action: "decline" });
      else if (matchesKey(data, "enter")) finish({ action: "accept" });
    },
    render(outerWidth) {
      const width = Math.max(16, outerWidth - 4);
      const body = [
        ...wrapTextWithAnsi(safeTerminalText(request.message), width),
        "",
        ...wrapTextWithAnsi(`Domain · ${safeInteractionScalar(urlDomain(request.url))}`, width),
        ...wrapTextWithAnsi(`URL · ${safeTerminalText(request.url)}`, width),
        "",
        "Press enter to open it in your browser.",
      ];
      return [
        styled(options.colorEnabled, ANSI.dim, `╭─ ${"─".repeat(Math.max(0, outerWidth - 4))}╮`),
        elideText(
          `│ ${styled(options.colorEnabled, `${ANSI.bold}${ANSI.cyan}`, `${safeInteractionScalar(request.source)} · ${safeInteractionScalar(request.title)}`)}`,
          outerWidth,
        ),
        ...body.slice(0, Math.max(1, options.height() - 6)).map((line) => elideText(`│ ${line}`, outerWidth)),
        elideText(
          `│ ${styled(options.colorEnabled, ANSI.dim, "enter accept · ctrl+d decline · esc cancel")}`,
          outerWidth,
        ),
        styled(options.colorEnabled, ANSI.dim, `╰─ ${"─".repeat(Math.max(0, outerWidth - 4))}╯`),
      ];
    },
  };
}

export function createTuiInteractionPresenter(options: {
  readonly tui: TUI;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  readonly openUrl?: (url: string) => Promise<void>;
  readonly onActiveChange?: (active: boolean) => void;
  /** Presents provider sign-in through the `/provider` authentication overlay. */
  readonly authenticateProvider?: TuiInteractionPresenter["presentProviderAuthentication"];
}): TuiInteractionPresenter {
  const present = <T>(
    create: (settle: (result: T) => void) => ElicitationOverlay,
    beforeShow?: () => void,
  ): PresentedInteraction<T> => {
    let overlay: ElicitationOverlay | undefined;
    let handle: OverlayHandle | undefined;
    let resolveResult: ((result: T) => void) | undefined;
    let settled = false;
    const result = new Promise<T>((resolve) => {
      resolveResult = resolve;
    });
    const settle = (value: T): void => {
      if (settled) return;
      settled = true;
      handle?.hide();
      handle = undefined;
      options.onActiveChange?.(false);
      resolveResult?.(value);
    };
    overlay = create(settle);
    beforeShow?.();
    options.onActiveChange?.(true);
    handle = options.tui.showOverlay(overlay, {
      anchor: "center",
      width: "88%",
      maxHeight: "88%",
      margin: 1,
    });
    return {
      result,
      cancel: () => overlay?.cancel(),
    };
  };

  return Object.freeze({
    presentForm: (request: FormElicitationRequest) =>
      present<FormElicitationResult>((settle) =>
        createFormOverlay(request, {
          colorEnabled: options.colorEnabled,
          height: options.height,
          requestRender: () => options.tui.requestRender(),
          settle,
        }),
      ),
    presentUrl: (request: UrlElicitationRequest) =>
      present<UrlElicitationResult>((settle) =>
        createUrlOverlay(request, {
          colorEnabled: options.colorEnabled,
          height: options.height,
          settle: (result) => {
            if (result.action === "accept" && options.openUrl)
              void options.openUrl(request.url).catch(() => undefined);
            settle(result);
          },
        }),
      ),
    presentProviderAuthentication: (request: ProviderAuthenticationRequest) =>
      options.authenticateProvider?.(request) ?? {
        result: Promise.resolve({ action: "error", message: "Provider sign-in isn't available here." }),
        cancel: () => undefined,
      },
  });
}
