import { createConditionalObject } from "@noesis/domain";
import type { InteractionSnapshot, NoesisClientPort, TurnInteractionEvent } from "@noesis/protocol";

/** The exit code a shell gives a program that Ctrl+C ended. */
const INTERRUPTED_EXIT_CODE = 130;

export interface PromptOutput {
  readonly write: (text: string) => void;
  readonly writeError: (line: string) => void;
}

export interface Prompt {
  /** The person's own words. The action reviewer takes only these as what the person asked for. */
  readonly text: string;
  /** What was piped in next to them. It goes along as an attached file, because others may have written it. */
  readonly pipedInput?: string;
}

/**
 * Sends one prompt to a session, writes what the assistant says as it says it, and resolves to the
 * exit code once the turn ended. Aborting `interrupt` stops the turn.
 *
 * Nobody is here to answer a question. One this session raises is left to another client when there
 * is one, and is otherwise answered as unavailable, so the turn goes on without it. An action that
 * waits for approval waits until some client decides, unless no other client can ever attach.
 */
export async function runPrompt(
  port: NoesisClientPort,
  trailId: string,
  prompt: Prompt,
  output: PromptOutput,
  interrupt: AbortSignal,
  options: { readonly othersCanAttach: boolean },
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

  /** A prompt that could not start would stay first in the queue and hold up everything after it. */
  const takeBack = async (): Promise<void> => {
    if (intentId === undefined || turnId !== undefined) return;
    const { pending } = await port.inspectInteraction(trailId);
    if (pending.at(-1)?.intentId === intentId) await port.interact(trailId, { type: "restore-newest" });
  };
  let ended = false;
  const end = (code: number): void => {
    ended = true;
    void takeBack()
      .catch(() => undefined)
      .finally(() => finish(code));
  };

  /** The queue held the prompt at some point, so from then on it can also be lost. */
  let queued = false;
  /** Ends when the prompt will not run: it was taken out of the queue, or the queue stopped. */
  const checkQueue = async (seen: InteractionSnapshot): Promise<void> => {
    const isMine = (entry: { readonly intentId: string } | undefined) => entry?.intentId === intentId;
    if (ended || intentId === undefined || turnId !== undefined || interrupt.aborted) return;
    if (isMine(seen.active)) return;
    if (seen.pending.some(isMine)) {
      queued = true;
      if (!seen.queuePaused || seen.queueHeld) return;
      const newest = isMine(seen.pending.at(-1));
      if (newest) await port.interact(trailId, { type: "restore-newest" }).catch(() => undefined);
      output.writeError(
        `The queue of this session was paused before your prompt ran, for example because its running turn was interrupted. ${
          newest ? "The prompt was taken back." : "The prompt is still in the queue."
        }`,
      );
      finish(1);
      return;
    }
    if (!queued) return;
    // A prompt that just left the queue may be starting, so this asks again before it gives up.
    const now = await port.inspectInteraction(trailId);
    if (turnId !== undefined || isMine(now.active) || now.pending.some(isMine)) return;
    output.writeError("Another client took your prompt out of the queue before it ran.");
    finish(1);
  };

  const receive = (event: TurnInteractionEvent): void => {
    if (event.type === "state") void checkQueue(event.snapshot).catch(() => undefined);
    else if (event.type === "turn-started" && event.intentId === intentId) {
      turnId = event.turnId;
      if (interrupt.aborted) stop();
    } else if (event.type === "steer-delivered" && event.intentId === intentId) {
      // Another client sent the waiting prompt into the running turn, which answers it now.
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
    } else if (
      event.type === "turn-settled" &&
      (event.intentId === intentId || (turnId !== undefined && event.turnId === turnId))
    ) {
      if (event.outcome === "failed") output.writeError(event.error ?? "The turn failed.");
      if (event.outcome === "aborted") output.writeError("The turn was interrupted.");
      end(event.outcome === "completed" ? 0 : interrupt.aborted ? INTERRUPTED_EXIT_CODE : 1);
    } else if (event.type === "interaction-failed") {
      output.writeError(event.error);
      end(1);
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
  const announced = new Set<string>();
  const stopAnswering = port.followRequests((pending) => {
    for (const request of pending) {
      const { requestId, sessionId } = request;
      if (sessionId !== trailId || announced.has(requestId)) continue;
      announced.add(requestId);
      const isAction = request.kind === "action";
      if (isAction && options.othersCanAttach) {
        output.writeError(
          `Waiting for approval to run ${request.action.tool}. Open \`noesis --resume ${trailId}\` in another terminal to approve or deny it.`,
        );
        continue;
      }
      if (isAction)
        output.writeError(
          `Did not run ${request.action.tool}, which needs your approval: ${request.action.reason} No other terminal can open a standalone run to approve it.`,
        );
      const message = isAction
        ? "This is a standalone run, so nobody can approve it."
        : "Nobody is here to answer: this is a headless run.";
      void port.answerRequest(requestId, { kind: "unpresentable", message }, clientId).catch(() => undefined);
    }
  }, clientId);
  interrupt.addEventListener("abort", stop, { once: true });
  try {
    const { text, pipedInput } = prompt;
    const submitted = await port.interact(
      trailId,
      createConditionalObject({ type: "submit" as const, text })
        .addOptional(
          pipedInput === undefined
            ? undefined
            : {
                attachments: [
                  {
                    name: "piped-input.txt",
                    mimeType: "text/plain",
                    data: Buffer.from(pipedInput).toString("base64"),
                  },
                ],
              },
        )
        .finish(),
    );
    intentId = submitted.intentId;
    // Ctrl+C came while the prompt was on its way, when there was nothing to stop yet.
    if (interrupt.aborted) stop();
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
