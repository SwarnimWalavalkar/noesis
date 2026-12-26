import type { NoesisClientPort, TurnInteractionEvent } from "@noesis/protocol";

/** The exit code a shell gives a program that Ctrl+C ended. */
const INTERRUPTED_EXIT_CODE = 130;

export interface PromptOutput {
  readonly write: (text: string) => void;
  readonly writeError: (line: string) => void;
}

/**
 * Sends one prompt to a session, writes what the assistant says as it says it, and resolves to the
 * exit code once the turn ended. Aborting `interrupt` stops the turn.
 *
 * Nobody is here to answer a question. One that comes up is left to another client when there is
 * one, and is otherwise answered as unavailable, so the turn goes on without it.
 */
export async function runPrompt(
  port: NoesisClientPort,
  trailId: string,
  prompt: string,
  output: PromptOutput,
  interrupt: AbortSignal,
): Promise<number> {
  const { promise: exitCode, resolve: finish } = Promise.withResolvers<number>();
  let intentId: string | undefined;
  let turnId: string | undefined;
  /** Events that came before the reply that says which intent is ours. */
  let early: TurnInteractionEvent[] | undefined = [];
  let written = "";
  let separator = "";
  const write = (text: string): void => {
    if (!text) return;
    output.write(`${separator}${text}`);
    separator = "";
    written += text;
  };

  const stopTurn = async (): Promise<void> => {
    if (turnId !== undefined) {
      await port.interact(trailId, { type: "interrupt", turnId });
      return;
    }
    // It may still wait behind another turn. Once it started, this runs again with its turn.
    const { pending } = await port.inspectInteraction(trailId);
    if (intentId === undefined || pending.at(-1)?.intentId !== intentId) return;
    await port.interact(trailId, { type: "restore-newest" });
    finish(INTERRUPTED_EXIT_CODE);
  };
  const stop = (): void =>
    void stopTurn().catch((cause: unknown) => {
      output.writeError(cause instanceof Error ? cause.message : String(cause));
      finish(INTERRUPTED_EXIT_CODE);
    });

  const receive = (event: TurnInteractionEvent): void => {
    if (event.type === "turn-started" && event.intentId === intentId) {
      turnId = event.turnId;
      if (interrupt.aborted) stop();
    } else if (event.type === "agent" && event.turnId === turnId) {
      if (event.event.type === "delta") write(event.event.text);
      else if (event.event.type === "assistant-message") {
        const { text } = event.event;
        // The whole message makes up for streamed text that was lost with a connection.
        if (text.startsWith(written)) write(text.slice(written.length));
        else {
          separator = "\n\n";
          write(text);
        }
        if (text) separator = "\n\n";
        written = "";
      }
    } else if (event.type === "turn-settled" && event.intentId === intentId) {
      if (event.outcome === "failed") output.writeError(event.error ?? "The turn failed.");
      if (event.outcome === "aborted") output.writeError("The turn was interrupted.");
      finish(event.outcome === "completed" ? 0 : interrupt.aborted ? INTERRUPTED_EXIT_CODE : 1);
    } else if (event.type === "interaction-failed") {
      output.writeError(event.error);
      finish(1);
    }
  };

  const { sequence } = await port.readSession(trailId);
  const stopFollowing = port.followSession(
    trailId,
    (frame) => {
      if (frame.type !== "event") {
        output.writeError(
          frame.type === "reset"
            ? `Lost the Noesis server. \`noesis --resume ${trailId}\` shows how far the turn came.`
            : "The session was closed before the turn ended.",
        );
        finish(1);
      } else if (early) early.push(frame.event);
      else receive(frame.event);
    },
    sequence,
  );
  const clientId = `run_${crypto.randomUUID()}`;
  /** What already waited belongs to another session. */
  let earlier: ReadonlySet<string> | undefined;
  const stopAnswering = port.followRequests((pending) => {
    earlier ??= new Set(pending.map(({ requestId }) => requestId));
    for (const { requestId } of pending)
      if (!earlier.has(requestId))
        void port
          .answerRequest(
            requestId,
            { kind: "unpresentable", message: "Nobody is here to answer: this is a headless run." },
            clientId,
          )
          .catch(() => undefined);
  }, clientId);
  interrupt.addEventListener("abort", stop, { once: true });
  try {
    const submitted = await port.interact(trailId, { type: "submit", text: prompt });
    intentId = submitted.intentId;
    const held = early;
    early = undefined;
    for (const event of held) receive(event);
    return await exitCode;
  } finally {
    interrupt.removeEventListener("abort", stop);
    stopFollowing();
    stopAnswering();
  }
}
