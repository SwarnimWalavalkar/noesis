import {
  type ActionApprovalResult,
  type ClientRequest,
  type ElicitationValue,
  type FormElicitationRequest,
  type FormElicitationResult,
  type FormField,
  type NoesisClientPort,
  type ProviderAuthenticationRequest,
  type RequestAnswer,
  type ReviewRuleProposal,
  type UrlElicitationRequest,
  type UrlElicitationResult,
  validateMultiselectField,
  validateNumberField,
  validateTextField,
} from "@noesis/protocol";
import { ignoreFinalFailure, retryWhile } from "./retry.ts";
import { Input, matchesKey, type Component, type OverlayHandle, type TUI } from "@earendil-works/pi-tui";
import { createConditionalObject } from "@noesis/domain";
import { createActionApprovalOverlay } from "./action-approval.ts";
import { drawModal } from "./overlay-frame.ts";
import { agentReasonLines, createSecretEntry, type SecretEntry } from "./secret-entry.ts";
import { ANSI, safeTerminalText, styled } from "./theme.ts";
import { requestSession } from "./triggers.ts";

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
  /** `problem` says why the answer this form got before was turned down. */
  readonly presentForm: (
    request: FormElicitationRequest,
    problem?: string,
  ) => PresentedInteraction<FormElicitationResult>;
  readonly presentUrl: (request: UrlElicitationRequest) => PresentedInteraction<UrlElicitationResult>;
  /**
   * Runs the sign-in for this request. The runtime settles the request with how the sign-in ended,
   * so this gives an answer only when the person cancels.
   */
  readonly presentProviderAuthentication: (
    request: ProviderAuthenticationRequest,
    requestId: string,
  ) => PresentedInteraction<{ readonly action: "cancel" } | undefined>;
  /**
   * Asks whether an action may run. Closing it without a decision leaves the action waiting. Without
   * this, actions are left for another client.
   */
  readonly presentAction?: (
    request: WaitingAction,
    /** Set when a rule can let the trigger behind the action do this again without asking. */
    proposeRule: (() => Promise<ReviewRuleProposal>) | undefined,
  ) => PresentedInteraction<ActionApprovalResult | undefined>;
  /**
   * The actions that wait, oldest first. `review` opens the oldest one when the person asks for it.
   */
  readonly onWaitingActions?: (actions: readonly WaitingAction[], review: () => void) => void;
  /**
   * Whether an action opens once without being asked for, because the person is looking at the turn
   * that waits for it. Every other action is only announced, so that work elsewhere never takes the
   * keyboard. No key of ordinary typing decides an action.
   */
  readonly opensByItself?: (request: WaitingAction) => boolean;
  /** Opens a page on this machine. Without it, page requests are left for another client. */
  readonly openUrl?: (url: string) => Promise<void>;
}

export type WaitingAction = Extract<ClientRequest, { readonly kind: "action" }>;

type PresentableRequest = Extract<
  ClientRequest,
  { readonly kind: "form" | "url" | "provider-sign-in" | "action" }
>;

/** A provider sign-in that a client is already running is left to that client. */
const isPresentable = (
  presenter: TuiInteractionPresenter,
  request: ClientRequest,
): request is PresentableRequest =>
  request.kind === "form" ||
  request.kind === "url" ||
  (request.kind === "provider-sign-in" && request.signInId === undefined);

/**
 * Shows one request. A presenter that fails answers nothing on the person's behalf: the runtime
 * hears only that this client cannot show the request, so another client still can.
 */
function presentRequest(
  presenter: TuiInteractionPresenter,
  request: PresentableRequest,
  problem: string | undefined,
  proposeRule: ((requestId: string) => Promise<ReviewRuleProposal>) | undefined,
): PresentedInteraction<RequestAnswer | undefined> {
  const failed = (cause: unknown): RequestAnswer => ({
    kind: "unpresentable",
    message: cause instanceof Error ? cause.message : String(cause),
  });
  try {
    if (request.kind === "form") {
      const { result, cancel } = presenter.presentForm(request.form, problem);
      return { result: result.then((value) => ({ kind: "form", result: value }), failed), cancel };
    }
    if (request.kind === "url") {
      const { result, cancel } = presenter.presentUrl(request.url);
      return { result: result.then((value) => ({ kind: "url", result: value }), failed), cancel };
    }
    if (request.kind === "action") {
      if (!presenter.presentAction) throw new Error("Actions can't be approved here.");
      const { result, cancel } = presenter.presentAction(
        request,
        proposeRule && request.trigger !== undefined
          ? async () => await proposeRule(request.requestId)
          : undefined,
      );
      return { result: result.then((value) => value && { kind: "action", result: value }, failed), cancel };
    }
    const { result, cancel } = presenter.presentProviderAuthentication(request.signIn, request.requestId);
    return {
      result: result.then((value) => value && { kind: "provider-sign-in", result: value }, failed),
      cancel,
    };
  } catch (cause) {
    return { result: Promise.resolve(failed(cause)), cancel: () => undefined };
  }
}

/** Enough to outlast any list that was sent before the runtime heard an answer. */
const REMEMBERED_REQUESTS = 500;

/** Long enough to hear that another client took a sign-in, or how this client's own one ended. */
const SIGN_IN_RECHECK_MS = 1_000;

export type ClientRequestPort = Pick<NoesisClientPort, "followRequests" | "answerRequest"> &
  Partial<Pick<NoesisClientPort, "proposeReviewRule">>;

/**
 * Shows the runtime's waiting requests one at a time, oldest first, and sends back the answers.
 * An action that waits for approval is announced, and opens when the person asks for it. One of the
 * session the person is looking at also opens by itself, once.
 * A request settled elsewhere closes here. Stopping closes the open one but leaves it waiting,
 * because another client may still answer it.
 *
 * A request this client answered or saw settled is never shown again, even if a list sent earlier
 * still holds it. Only an answer the runtime turned down brings it back.
 */
export function presentClientRequests(
  port: ClientRequestPort,
  presenter: TuiInteractionPresenter,
): () => void {
  const { openUrl } = presenter;
  const clientId = `tui_${crypto.randomUUID()}`;
  const finished = new Set<string>();
  /** Sign-ins that ended here without an answer. They are shown again if they turn out to wait still. */
  const setAside = new Set<string>();
  const problems = new Map<string, string>();
  /** Actions that opened by themselves. Closed without a decision, they wait for the person to ask. */
  const offered = new Set<string>();
  let waiting: readonly ClientRequest[] = [];
  let shown: { readonly requestId: string; readonly close: () => void } | undefined;
  let stopped = false;

  const finish = (requestId: string): void => {
    finished.add(requestId);
    problems.delete(requestId);
    for (const oldest of finished) {
      if (finished.size <= REMEMBERED_REQUESTS) return;
      finished.delete(oldest);
    }
  };
  const isWaiting = (requestId: string): boolean =>
    !stopped && waiting.some((request) => request.requestId === requestId);

  const waitingActions = (): readonly WaitingAction[] =>
    waiting.filter(
      (request): request is WaitingAction => request.kind === "action" && !finished.has(request.requestId),
    );
  const announceActions = (): void => presenter.onWaitingActions?.(waitingActions(), reviewAction);
  const reviewAction = (): void => {
    const [oldest] = waitingActions();
    if (oldest && !stopped && !shown) show(oldest);
  };
  const showNext = (): void => {
    if (stopped || shown) return;
    const request = waiting
      .filter((candidate) => isPresentable(presenter, candidate))
      .find(({ requestId }) => !finished.has(requestId) && !setAside.has(requestId));
    if (request) return show(request);
    const action = waitingActions().find(
      (candidate) => !offered.has(candidate.requestId) && presenter.opensByItself?.(candidate) === true,
    );
    if (!action) return;
    offered.add(action.requestId);
    show(action);
  };
  const show = (request: PresentableRequest): void => {
    const { requestId } = request;
    const presented = presentRequest(presenter, request, problems.get(requestId), port.proposeReviewRule);
    const current = { requestId, close: presented.cancel };
    shown = current;
    void presented.result
      .then(async (response) => {
        if (shown !== current) return;
        shown = undefined;
        if (!response && request.kind === "action") {
          showNext();
          return;
        }
        if (!response) {
          setAside.add(requestId);
          setTimeout(() => {
            setAside.delete(requestId);
            showNext();
          }, SIGN_IN_RECHECK_MS).unref();
          showNext();
          return;
        }
        finish(requestId);
        announceActions();
        showNext();
        const outcome = await retryWhile(
          () => isWaiting(requestId),
          async () => await port.answerRequest(requestId, response, clientId),
        );
        if (outcome?.status !== "invalid") return;
        finished.delete(requestId);
        problems.set(requestId, outcome.message);
        announceActions();
        showNext();
      })
      .catch(ignoreFinalFailure);
  };

  const openPages = (open: NonNullable<TuiInteractionPresenter["openUrl"]>): void => {
    for (const request of waiting) {
      if (request.kind !== "open-url" || finished.has(request.requestId)) continue;
      const { requestId } = request;
      finish(requestId);
      const claim: RequestAnswer = { kind: "open-url", result: { action: "accept" } };
      // The claim may have won although its reply was lost, and then the request no longer waits. So
      // this asks until it knows: the runtime tells the client that won the same thing again.
      void retryWhile(
        () => !stopped,
        async () => await port.answerRequest(requestId, claim, clientId),
      ).then(async (outcome) => {
        if (outcome?.status === "accepted") await open(request.openUrl.url).catch(() => undefined);
      }, ignoreFinalFailure);
    }
  };

  const unfollow = port.followRequests((pending) => {
    const present = new Set(pending.map(({ requestId }) => requestId));
    for (const { requestId } of waiting) {
      if (present.has(requestId)) continue;
      finish(requestId);
      offered.delete(requestId);
    }
    waiting = pending;
    const current = shown;
    if (current && !present.has(current.requestId)) {
      shown = undefined;
      current.close();
    }
    if (openUrl) openPages(openUrl);
    announceActions();
    showNext();
  }, clientId);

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
    readonly problem: string | undefined;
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
  let secret: SecretEntry | undefined;
  let error = options.problem;
  const title = `${safeInteractionScalar(request.source)} · ${safeInteractionScalar(request.title)}`;
  const fieldLabel = (current: FormField): string =>
    `${String(fieldIndex + 1)}/${String(request.fields.length)} · ${safeInteractionScalar(current.label)}${"required" in current && current.required ? " *" : ""}`;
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
    secret = undefined;
    if (current?.type === "secret") {
      input = undefined;
      secret = createSecretEntry({
        colorEnabled: options.colorEnabled,
        text: () => ({
          title,
          message: [request.message, ...(current.description ? [current.description] : [])],
          agentReason: request.agentReason,
          label: fieldLabel(current),
          problem: error,
          keys: ["ctrl+d decline", "esc cancel"],
        }),
        onSubmit: (value) => acceptValue(value),
        rows: options.height,
      });
      secret.focused = true;
      return;
    }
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
      if (secret) {
        secret.handleInput(data);
        options.requestRender();
        return;
      }
      input?.handleInput(data);
    },
    render(outerWidth) {
      if (secret) return secret.render(outerWidth);
      const current = field();
      const description = current?.description ? [safeTerminalText(current.description)] : [];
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
      return drawModal(
        outerWidth,
        options.colorEnabled,
        (width) => {
          const selected = choiceIndex + (current?.type === "select" && !current.required ? 1 : 0);
          const control =
            choices.length > 0
              ? choices.map(
                  (choice, index) =>
                    `${styled(options.colorEnabled, index === selected ? `${ANSI.bold}${ANSI.cyan}` : ANSI.dim, index === selected ? "›" : " ")} ${
                      current?.type === "multiselect"
                        ? `${multiSelected.has(current.choices[index]?.value ?? "") ? "[x]" : "[ ]"} ${choice}`
                        : choice
                    }`,
                )
              : (input?.render(width) ?? []);
          return {
            title,
            sections: [
              [safeTerminalText(request.message)],
              agentReasonLines(options.colorEnabled, request.agentReason),
              current ? [fieldLabel(current), ...description, "", ...control] : ["No information requested."],
              error ? [styled(options.colorEnabled, ANSI.red, safeTerminalText(error))] : [],
            ],
            keys:
              current?.type === "multiselect"
                ? "↑/↓ move · space toggle · enter continue · ctrl+d decline · esc cancel"
                : choices.length > 0
                  ? "↑/↓ move · enter continue · ctrl+d decline · esc cancel"
                  : "enter continue · ctrl+d decline · esc cancel",
          };
        },
        options.height(),
      );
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
    render: (outerWidth) =>
      drawModal(
        outerWidth,
        options.colorEnabled,
        () => ({
          title: `${safeInteractionScalar(request.source)} · ${safeInteractionScalar(request.title)}`,
          sections: [
            [safeTerminalText(request.message)],
            [
              `Domain · ${safeInteractionScalar(urlDomain(request.url))}`,
              `URL · ${safeTerminalText(request.url)}`,
            ],
            ["Press enter to open it in your browser."],
          ],
          keys: "enter accept · ctrl+d decline · esc cancel",
        }),
        options.height(),
      ),
  };
}

export function createTuiInteractionPresenter(options: {
  readonly tui: TUI;
  readonly colorEnabled: boolean;
  readonly height: () => number;
  readonly currentSessionId?: () => string | undefined;
  readonly openUrl?: (url: string) => Promise<void>;
  readonly onActiveChange?: (active: boolean) => void;
  readonly onWaitingActions?: TuiInteractionPresenter["onWaitingActions"];
  /** Presents provider sign-in through the `/provider` authentication overlay. */
  readonly authenticateProvider?: TuiInteractionPresenter["presentProviderAuthentication"];
}): TuiInteractionPresenter {
  const present = <T>(
    create: (settle: (result: T) => void) => ElicitationOverlay,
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
    handle = options.tui.showOverlay(overlay, {
      anchor: "center",
      width: "88%",
      maxHeight: "88%",
      margin: 1,
    });
    options.onActiveChange?.(true);
    return {
      result,
      cancel: () => overlay?.cancel(),
    };
  };

  const presenter = createConditionalObject({
    presentForm: (request: FormElicitationRequest, problem?: string) =>
      present<FormElicitationResult>((settle) =>
        createFormOverlay(request, {
          problem,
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
    presentAction: (request: WaitingAction, proposeRule: (() => Promise<ReviewRuleProposal>) | undefined) =>
      present<ActionApprovalResult | undefined>((settle) =>
        createActionApprovalOverlay(
          request.action,
          createConditionalObject({
            session: requestSession(request, options.currentSessionId?.()),
            colorEnabled: options.colorEnabled,
            height: options.height,
            requestRender: () => options.tui.requestRender(),
            settle,
          })
            .addOptional(
              proposeRule && request.trigger !== undefined
                ? { trigger: { name: request.trigger, proposeRule } }
                : undefined,
            )
            .finish(),
        ),
      ),
    presentProviderAuthentication: (request: ProviderAuthenticationRequest, requestId: string) => {
      if (!options.authenticateProvider) throw new Error("Provider sign-in isn't available here.");
      return options.authenticateProvider(request, requestId);
    },
  })
    .addOptional(options.openUrl ? { openUrl: options.openUrl } : undefined)
    .addOptional(options.onWaitingActions ? { onWaitingActions: options.onWaitingActions } : undefined)
    .add({
      opensByItself: (request: WaitingAction) =>
        request.trigger === undefined &&
        request.sessionId !== undefined &&
        request.sessionId === options.currentSessionId?.(),
    } as const)
    .finish();
  return Object.freeze(presenter);
}
