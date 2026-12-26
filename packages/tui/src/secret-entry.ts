import { Input, type Component, type Focusable } from "@earendil-works/pi-tui";
import { drawModal } from "./overlay-frame.ts";
import { ANSI, elideText, safeTerminalText, styled } from "./theme.ts";

/** The keys every secret entry starts with. Each caller adds how to leave it. */
export const SECRET_KEYS = "Input hidden · enter accept";

/** What one secret entry says. Every text is plain: it is made safe for the terminal here. */
export interface SecretEntryText {
  readonly title: string;
  /** What the asker explains, such as what the secret is for and where it is kept. */
  readonly message?: readonly string[];
  /** One line in the agent's own words, shown apart and marked as the agent's. */
  readonly agentReason?: string | undefined;
  /** What exactly is entered, when the title does not say it. */
  readonly label?: string | undefined;
  readonly problem?: string | undefined;
  /** How to leave it, such as `esc cancel`. */
  readonly keys: readonly string[];
}

export interface SecretEntry extends Component, Focusable {
  readonly handleInput: (data: string) => void;
  readonly clear: () => void;
}

const oneLine = (text: string): string =>
  safeTerminalText(text).replaceAll("\t", " ").replaceAll("\n", " ").trim();

/** The agent's line, set apart so that it cannot pass for the words of Noesis around it. */
export function agentReasonLines(colorEnabled: boolean, reason: string | undefined): readonly string[] {
  if (reason === undefined || !oneLine(reason)) return [];
  return [
    styled(colorEnabled, ANSI.dim, "The agent says why it asks, in its own words:"),
    styled(colorEnabled, ANSI.italic, `“${oneLine(reason)}”`),
  ];
}

/**
 * The one way Noesis asks for a secret: an API key, a credential, or a named secret all look and
 * behave the same. What is typed or pasted is never drawn, only one dot for each character, and it
 * goes only to `onSubmit`.
 */
export function createSecretEntry(options: {
  readonly colorEnabled: boolean;
  readonly text: () => SecretEntryText;
  readonly onSubmit: (value: string) => void;
  /** The most rows it may take. */
  readonly rows?: () => number;
}): SecretEntry {
  const { colorEnabled } = options;
  const input = new Input();
  input.onSubmit = (value) => options.onSubmit(value);
  return {
    get focused() {
      return input.focused;
    },
    set focused(focused: boolean) {
      input.focused = focused;
    },
    clear: () => input.setValue(""),
    handleInput: (data) => input.handleInput(data),
    invalidate: () => input.invalidate(),
    render: (width) =>
      drawModal(
        width,
        colorEnabled,
        (inner) => {
          const { title, message = [], agentReason, label, problem, keys } = options.text();
          const masked = elideText(
            `${styled(colorEnabled, ANSI.dim, "> ")}${"•".repeat([...input.getValue()].length)}`,
            inner,
          );
          return {
            title: safeTerminalText(title),
            sections: [
              message.map(safeTerminalText),
              agentReasonLines(colorEnabled, agentReason),
              [
                ...(label ? [styled(colorEnabled, ANSI.bold, safeTerminalText(label))] : []),
                masked,
                ...(problem ? [styled(colorEnabled, ANSI.red, safeTerminalText(problem))] : []),
              ],
            ],
            keys: [SECRET_KEYS, ...keys].join(" · "),
          };
        },
        options.rows?.(),
      ),
  };
}
